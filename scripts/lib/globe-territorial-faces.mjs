import {decodeFaceTopology} from './globe-face-topology.mjs';
import {createFaceOutlines} from './globe-face-outlines.mjs';
import {facePeriods,startDay,exactDisplayChain} from './globe-face-periods.mjs';
import {createHash} from 'node:crypto';
import {validDay,nextDay} from './globe-analytic-date.mjs';
import {triangulateFace} from './globe-face-triangulation.mjs';
import {refineReviewedFaceMesh} from './globe-face-refined-review.mjs';
import {combineGlobeCountryMeshes} from './globe-packet-geometry.mjs';
import {GLOBE_LODS,GLOBE_FINE_LOD} from '../../src/rendering/globe-lod.js';
import {decodeGlobeMesh,globeTerritoryKey} from '../../src/rendering/globe-mesh.js';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const worldFaceRoot='assets/data/builtin-world/generated/v1/faces/world/';

function coordinate(value){
  if(typeof value==='number')return value;
  const [n,d='1']=value.split('/');
  // Round a rational intersection once. Dividing two already rounded
  // Numbers can put a shared junction on the opposite side of a line.
  const x=BigInt(n),y=BigInt(d);
  if(!x)return 0;
  const a=x<0n?-x:x;
  const shift=BigInt(53+y.toString(2).length-a.toString(2).length);
  const scale=(a<<shift)>=y*(1n<<53n)?shift-1n:shift;
  const scaled=a<<scale;
  let q=scaled/y;
  const rest=(scaled%y)*2n;
  if(rest>y||(rest===y&&q%2n))q++;
  return Number(x<0n?-q:q)*2**-Number(scale);
}

function makePoint(pair){
  if(!Array.isArray(pair)||pair.length!==2)throw Error('Invalid face point');
  const point=pair.map(coordinate);
  if(!(Math.abs(point[0])<=180&&Math.abs(point[1])<=90))throw Error('Invalid face coordinate');
  return {raw:pair,xy:point};
}
function collapsedFaces(packet,faces){
  const {positions,residuals,indices,slots}=decodeGlobeMesh(packet);
  const distinct=new Uint8Array(faces.length);
  function differs(a,b){
    for(let k=0;k<3;k++){
      const i=3*a+k,j=3*b+k;
      if(positions[i]!==positions[j]||residuals[i]!==residuals[j])return true;
    }
    return false;
  }
  for(let i=0;i<indices.length;i+=3){
    const a=indices[i],b=indices[i+1],c=indices[i+2],slot=slots[a];
    if(!distinct[slot]&&differs(a,b)&&differs(b,c)&&differs(c,a))distinct[slot]=1;
  }
  return faces.filter((_,slot)=>!distinct[slot]);
}

export function readGlobeFaces(read,root=worldFaceRoot,{mapOwner=null,onRadialFoldHold}={}){
  const manifest=JSON.parse(read(root+'manifest.json'));
  const unified=manifest.schemaVersion===2&&manifest.parent==='world';
  if(!unified)throw Error('Unsupported territorial face edition');
  function file(name,hash){
    const bytes=read(root+name);
    if(sha(bytes)!==hash)throw Error('Face content mismatch: '+name);
    return JSON.parse(bytes);
  }
  function* rows(type){
    for(const [i,spec] of manifest.chunks[type].entries()){
      if(spec.file!==type+'/'+String(i).padStart(5,'0')+'.json')throw Error('Unexpected face chunk');
      const records=file(spec.file,spec.sha256);
      if(records.length!==spec.count)throw Error('Incomplete face chunk');
      yield*records;
    }
  }
  const owners=new Map(),arcs=new Map(),sides=new Map(),alternates=new Map();
  const topology=decodeFaceTopology(rows,makePoint);
  const decoded=new Map(),features=new Map();
  function content(raw,id){
    const {hash,result}=topology.path(raw,id);
    decoded.set(hash,result);
    return hash;
  }
  const periods=manifest.periods?file('periods.json',manifest.periods):manifest.chunks.period?[...rows('period')]:[];
  for(const [face,from,to,ids] of rows('owner')){
    if(!owners.has(face))owners.set(face,[]);
    owners.get(face).push({from,to,ids});
  }
  for(const [id,left,right,data] of rows('arc')){
    if(arcs.has(id))throw Error('Duplicate territorial arc '+id);
    arcs.set(id,{left,right,data:content(data,id)});
    for(const face of [left,right]){
      if(!owners.has(face))continue;
      if(!sides.has(face))sides.set(face,[]);
      sides.get(face).push(id);
    }
  }
  if(manifest.variants)for(const [id,from,to,data] of file('variants.json',manifest.variants)){
    if(!arcs.has(id)||from>to||alternates.get(id)?.some(v=>v.from<=to&&from<=v.to))
      throw Error('Invalid territorial arc variant '+id);
    if(!alternates.has(id))alternates.set(id,[]);
    alternates.get(id).push({from,to,data:content(data)});
  }
  for(const [face,history] of owners){
    if(!sides.has(face))throw Error('Missing territorial face '+face);
    history.sort((a,b)=>a.from.localeCompare(b.from));
    if(history.some((row,i)=>row.from>row.to||i&&history[i-1].to>=row.from))
      throw Error('Ambiguous ownership for territorial face '+face);
  }
  function resolveFaceOwners(day){
    const result=new Map();
    for(const [face,history] of owners){
      const row=history.find(r=>r.from<=day&&day<=r.to);
      if(row?.ids.length)result.set(face,row.ids);
    }
    return result;
  }
  function resolveEntityFaces(id,day,mode='inclusive'){
    const result=[];
    for(const [face,ids] of resolveFaceOwners(day)){
      if(mode==='direct'?ids.at(-1)===id:ids.includes(id))result.push(face);
    }
    return result;
  }
  const arcBytes=(id,day)=>alternates.get(id)?.find(v=>v.from<=day&&day<=v.to)?.data??arcs.get(id).data;
  function arcPath(id,day){
    const bytes=arcBytes(id,day);
    return decoded.get(bytes);
  }
  // Reviewed mesh-only normalization for a physically zero-width retrace.
  // Canonical arc bytes, references, source faces and ownership are retained.
  const meshRepairs=new Map(),meshDatedSources=new Map(),meshArcs=new Map(),meshClosedArcs=new Set();
  const meshVariantArcs=new Map(),reviewedVariantChecks=new Map(),reviewedVariantApprovals=new Map();
  const variantKey=(id,v)=>JSON.stringify([id,v.from,v.to,v.data]);
  const equalPoint=(a,b)=>a?.length===2&&b?.length===2&&a[0]===b[0]&&a[1]===b[1];
  for(const review of manifest.displayMeshRepairs??[]){
    const {datedSources,...baseReview}=review;
    const {face,sourceSha256,ownerHistorySha256,arcs:edits,collapsed,reason,closedRings=[]}=baseReview;
    if(meshRepairs.has(face)||!owners.has(face)||!reason||typeof collapsed!=='boolean'||!Array.isArray(edits)||!edits.length||!Array.isArray(closedRings)||new Set(closedRings).size!==closedRings.length||
       sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256)throw Error('Stale reviewed display mesh face '+face);
    const faceSides=sides.get(face),history=owners.get(face);
    // A directly reviewed arc variant needs explicit dated authorization
    // from an active incident face and unchanged exact reviewed triplets
    // on BOTH incident reviews. Validate the shared normalization below.
    const reviewedIds=new Set(edits.map(({id})=>id));
    if([...reviewedIds].some(id=>!faceSides.includes(id)))throw Error('Invalid reviewed display mesh arc '+face);
    const activeVariants=faceSides.flatMap(id=>(alternates.get(id)??[]).filter(v=>history.some(h=>h.ids.length&&h.from<=v.to&&v.from<=h.to)).map(v=>({id,...v})));
    if(datedSources===undefined){
      if(activeVariants.length)throw Error('Stale reviewed display mesh face '+face);
    }else{
      if(collapsed||closedRings.length||!Array.isArray(datedSources)||!datedSources.length)throw Error('Invalid reviewed mesh dated source period '+face);
      const matched=new Set(),hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
      for(const [i,row] of datedSources.entries()){
        const {from,to,sourceSha256:datedHash,arcVariants}=row;
        if(!validDay(from)||!validDay(to)||from>to||i&&datedSources[i-1].to>=from||!hex(datedHash))throw Error('Invalid reviewed mesh dated source period '+face);
        // Require continuous nonempty ownership over the entire approved
        // interval, including endpoints; an orphan review is not admission.
        let cursor=from,covered=false;
        for(const h of history){
          if(h.to<cursor)continue;
          if(!h.ids.length||h.from>cursor)break;
          if(h.to>=to){covered=true;break;}
          cursor=nextDay(h.to);
        }
        if(!covered)throw Error('Unbound reviewed mesh dated source period '+face);
        if(!Array.isArray(arcVariants)||!arcVariants.length||new Set(arcVariants.map(v=>v.id)).size!==arcVariants.length)throw Error('Invalid reviewed mesh dated arc variant '+face);
        const expected=activeVariants.filter(v=>v.from<=to&&from<=v.to);
        if(expected.length!==arcVariants.length)throw Error('Unlisted reviewed mesh dated arc variant '+face);
        for(const {id,sourceSha256:hash,reviewedTripletsSha256} of arcVariants){
          const v=expected.find(v=>v.id===id&&v.from===from&&v.to===to&&v.data===hash);
          if(!v||matched.has(v)||!hex(hash))throw Error('Stale reviewed mesh dated arc variant '+face);
          if(reviewedIds.has(id)){
            if(!hex(reviewedTripletsSha256))throw Error('Invalid reviewed display mesh arc '+id+' missing dated triplet approval');
            const key=variantKey(id,v),approvals=reviewedVariantApprovals.get(key)??[];
            approvals.push({face,hash:reviewedTripletsSha256});reviewedVariantApprovals.set(key,approvals);
          }else if(reviewedTripletsSha256!==undefined)throw Error('Invalid reviewed mesh dated arc variant '+face);
          matched.add(v);
        }
        const datedActual=sha(JSON.stringify(faceSides.map(id=>[arcs.get(id).left===face,arcBytes(id,from)])));
        if(datedActual!==datedHash)throw Error('Stale reviewed mesh dated source hash '+face);
      }
      if(matched.size!==activeVariants.length)throw Error('Unlisted reviewed mesh dated arc variant '+face);
      meshDatedSources.set(face,datedSources);
    }
    // Every triplet is checked against the immutable original path. Remove
    // the union of reviewed interior indices once, including adjacent tips.
    const edited=new Map();
    for(const {id,previous,tip,next} of edits){
      if(!sides.get(face).includes(id))throw Error('Invalid reviewed display mesh arc '+id);
      const path=arcPath(id),matches=path.map((p,i)=>equalPoint(p.xy,tip)?i:-1).filter(i=>i>=0);
      if(matches.length!==1||!equalPoint(path[matches[0]-1]?.xy,previous)||!equalPoint(path[matches[0]+1]?.xy,next))throw Error('Stale reviewed display mesh arc '+id);
      if(!edited.has(id))edited.set(id,new Set());
      const indices=edited.get(id);
      if(indices.has(matches[0]))throw Error('Duplicate reviewed display mesh tip '+id);
      indices.add(matches[0]);
    }
    for(const [id,indices] of edited){
      const path=arcPath(id),normalized=path.filter((_,i)=>!indices.has(i));
      if(meshArcs.has(id)&&JSON.stringify(meshArcs.get(id))!==JSON.stringify(normalized))throw Error('Conflicting reviewed display mesh arc '+id);
      meshArcs.set(id,normalized);
      const variants=alternates.get(id)??[];
      if(variants.length){
        if(collapsed||closedRings.length)throw Error('Invalid reviewed display mesh arc '+id+' dated closed or collapsed repair');
        // Hash the exact original raw triplets in geometric path order,
        // independently of the review rows' ordering. Float equality is
        // used only to find a unique candidate tip; raw equality is strict.
        const ordered=[...indices].sort((a,b)=>a-b),triplets=ordered.map(i=>path.slice(i-1,i+2).map(p=>p.raw)),tripletHash=sha(JSON.stringify(triplets));
        for(const v of variants){
          const arc=arcs.get(id);
          if(![arc.left,arc.right].some(f=>owners.get(f)?.some(h=>h.ids.length&&h.from<=v.to&&v.from<=h.to)))
            throw Error('Invalid reviewed display mesh arc '+id+' missing active dated triplet approval');
          const selected=decoded.get(v.data),sameRaw=(a,b)=>JSON.stringify(a?.raw)===JSON.stringify(b?.raw);
          if(!sameRaw(path[0],selected[0])||!sameRaw(path.at(-1),selected.at(-1)))throw Error('Invalid reviewed dated endpoint '+id);
          const selectedIndices=[];
          for(const [j,i] of ordered.entries()){
            const matches=selected.map((p,k)=>equalPoint(p.xy,path[i].xy)?k:-1).filter(k=>k>=0);
            if(matches.length!==1||matches[0]===0||matches[0]===selected.length-1||
               j&&matches[0]<=selectedIndices[j-1]||JSON.stringify(selected.slice(matches[0]-1,matches[0]+2).map(p=>p.raw))!==JSON.stringify(triplets[j]))
              throw Error('Stale reviewed dated triplet '+id);
            selectedIndices.push(matches[0]);
          }
          const remove=new Set(selectedIndices),variantNormalized=selected.filter((_,i)=>!remove.has(i)),versions=meshVariantArcs.get(id)??new Map();
          if(versions.has(v.data)&&JSON.stringify(versions.get(v.data))!==JSON.stringify(variantNormalized))throw Error('Conflicting reviewed dated triplet '+id);
          versions.set(v.data,variantNormalized);meshVariantArcs.set(id,versions);
          const key=variantKey(id,v),prior=reviewedVariantChecks.get(key);
          if(prior&&prior.hash!==tripletHash)throw Error('Conflicting reviewed dated triplet '+id);
          reviewedVariantChecks.set(key,{id,hash:tripletHash});
        }
      }
      // A reviewed closed arc may represent a zero-width microface or hole.
      // The normalized ring must be exactly A,A or A,B,A, never a real polygon.
      if(closedRings.includes(id)){
        const closed=q=>q.length>=2&&JSON.stringify(q[0].raw)===JSON.stringify(q.at(-1).raw);
        if(!closed(path)||!closed(normalized)||normalized.length>3)throw Error('Nonempty reviewed closed mesh ring '+id);
        meshClosedArcs.add(id);
      }
    }
    if(closedRings.some(id=>!edited.has(id)))throw Error('Unreviewed closed mesh ring '+face);
    const actual=sha(JSON.stringify(sides.get(face).map(id=>{const arc=arcs.get(id);return [arc.left===face,arc.data];})));
    if(actual!==sourceSha256)throw Error('Stale reviewed display mesh face hash '+face);
    meshRepairs.set(face,baseReview);
  }
  for(const [id] of meshArcs){const arc=arcs.get(id);for(const face of [arc.left,arc.right])if(face){
    const review=meshRepairs.get(face);
    if(!review?.arcs.some(edit=>edit.id===id))throw Error('Unreviewed adjacent display mesh face '+face);
    if(meshClosedArcs.has(id)!==Boolean(review.closedRings?.includes(id)))throw Error('Conflicting reviewed closed mesh ring '+id);
  }}
  for(const [key,check] of reviewedVariantChecks){
    const approvals=reviewedVariantApprovals.get(key);
    if(!approvals?.length)throw Error('Invalid reviewed display mesh arc '+check.id+' missing active dated triplet approval');
    if(approvals.some(q=>q.hash!==check.hash))throw Error('Stale reviewed dated triplet hash '+check.id);
  }
  for(const key of reviewedVariantApprovals.keys())if(!reviewedVariantChecks.has(key))throw Error('Unverified reviewed dated triplet approval');
  const refinedDiagonalReviews=new Map();
  let scopedRefinedReady=false;
  for(const review of manifest.displayRefinedDiagonalRepairs??[]){
    const {face,ownerHistorySha256,sourceSha256,meshSourceSha256,reason,levels,periods:reviewPeriods}=review;
    if(refinedDiagonalReviews.has(face)||!owners.has(face)||!reason||
      sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||
      sides.get(face).some(id=>alternates.has(id))||!Array.isArray(levels)||levels.length!==GLOBE_LODS.length||
      GLOBE_LODS.some(lod=>levels.filter(r=>r.lod===lod.id&&r.maxEdgeDegrees===lod.maxEdgeDegrees).length!==1)||
      levels.some(r=>!Array.isArray(r.edits)||!r.edits.length||![r.preimage,r.postimage].every(h=>/^[0-9a-f]{64}$/.test(h))))
      throw Error('Stale reviewed refined diagonal face '+face);
    if(sha(JSON.stringify(sides.get(face).map(id=>{const arc=arcs.get(id);return [arc.left===face,arc.data];})))!==sourceSha256||
      typeof meshSourceSha256!=='string')throw Error('Stale reviewed refined diagonal source '+face);
        if(reviewPeriods!==undefined){
      const validDate=d=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d)&&!Number.isNaN(Date.parse(d))&&new Date(Date.parse(d)).toISOString().slice(0,10)===d;
      if(!Array.isArray(reviewPeriods)||!reviewPeriods.length||reviewPeriods.some((p,i)=>!validDate(p.from)||!validDate(p.to)||p.from>p.to||(i&&reviewPeriods[i-1].to>=p.from)))
        throw Error('Invalid reviewed refined diagonal periods '+face);
      for(const {from,to} of reviewPeriods){
        const spans=owners.get(face).filter(h=>h.from<=to&&h.to>=from);
        if(!spans.length||spans[0].from!==from||spans.at(-1).to!==to||spans.some((h,i)=>!h.ids.length||(i&&new Date(Date.parse(spans[i-1].to)+86400000).toISOString().slice(0,10)!==h.from)))
          throw Error('Unbound reviewed refined diagonal period '+face+' '+from);
      }
    }
    refinedDiagonalReviews.set(face,review);
  }
  const reviewedLoopFills=new Map(),boundaryTriangleReviews=new Map();
  function feature(face,day){
    const ids=sides.get(face);
    if(!ids)throw Error('Missing territorial face '+face);
    const versions=ids.map(id=>alternates.get(id)?.find(v=>v.from<=day&&day<=v.to));
    const fills=(reviewedLoopFills.get(face)??[]).filter(r=>r.periods.some(p=>p.from<=day&&p.to>=day));
        const candidateRefinement=refinedDiagonalReviews.get(face),refinedDiagonalReview=candidateRefinement?.periods
      ?(scopedRefinedReady&&candidateRefinement.periods.some(p=>p.from<=day&&day<=p.to)?candidateRefinement:undefined):candidateRefinement;
    const boundaryReview=boundaryTriangleReviews.get(face)?.find(r=>r.from<=day&&day<=r.to);
    const key=face+':'+versions.map(v=>v?.from??'').join(',')+(fills.length?':loop:'+fills.map(r=>r.key).join(','):'')+
      (refinedDiagonalReview?.periods?':refined:'+refinedDiagonalReview.meshSourceSha256:'')+(boundaryReview?':boundary:'+boundaryReview.key:'');
    if(features.has(key))return features.get(key);
    const contentSha256=sha(JSON.stringify(ids.map((id,i)=>{
      const arc=arcs.get(id);
      return [arc.left===face,versions[i]?.data??arc.data];
    }))),id=manifest.parent+'/face/'+face;
    let geometry,canonicalGeometry;
    const review=meshRepairs.get(face),datedReview=meshDatedSources.get(face)?.find(r=>r.from<=day&&day<=r.to);
    // Preserve the old mesh identity outside the explicitly approved
    // source interval; only a selected dated review enters the new key.
    const baseMeshSha256=review?sha(JSON.stringify([contentSha256,review,...datedReview?[datedReview]:[]])):contentSha256,meshSourceSha256=fills.length?sha(JSON.stringify([baseMeshSha256,...fills.map(r=>r.key)])):baseMeshSha256;
    
    if(refinedDiagonalReview&&(refinedDiagonalReview.meshSourceSha256!==meshSourceSha256||refinedDiagonalReview.sourceSha256!==contentSha256))
      throw Error('Stale reviewed refined source mesh '+face+' '+day);
    const meshContentSha256=boundaryReview?sha(JSON.stringify([meshSourceSha256,boundaryReview.key])):refinedDiagonalReview?sha(JSON.stringify([meshSourceSha256,refinedDiagonalReview])):meshSourceSha256;
    const paths=(display=false)=>ids.filter(id=>!display||!meshClosedArcs.has(id)).map(id=>{const path=display?(meshVariantArcs.get(id)?.get(arcBytes(id,day))??meshArcs.get(id)??arcPath(id,day)):arcPath(id,day);return arcs.get(id).left===face?path:path.slice().reverse();});
    const value={id,asset:{id,version:contentSha256,contentSha256},meshContentSha256,...(refinedDiagonalReview?{refinedDiagonalReview}:{}),displayMeshCollapsed:review?.collapsed===true,
      get canonicalGeometry(){return canonicalGeometry??=triangulateFace(paths(),face);},
      get geometry(){
        if(boundaryReview)return boundaryReview.geometry;
        if(fills.length){
          if(review)throw Error('Conflicting reviewed loop fill and mesh repair '+face);
          if(geometry)return geometry;
          const base=this.canonicalGeometry,vertices=new Float64Array(base.vertices.length+fills.length*6),indices=new Uint32Array(base.indices.length+fills.length*3);
          vertices.set(base.vertices);indices.set(base.indices);let v=base.vertices.length,i=base.indices.length;
          for(const {triangle} of fills){vertices.set(triangle.vertices,v);for(const index of triangle.indices)indices[i++]=v/2+index;v+=triangle.vertices.length;}
          return geometry={vertices,indices};
        }
        if(!review)return this.canonicalGeometry;
        if(geometry)return geometry;
        if(contentSha256!==(datedReview?.sourceSha256??review.sourceSha256))throw Error('Stale reviewed mesh variant '+face);
        const rendered=paths(true);
        if(review.collapsed){
          if(!rendered.length){
            if(!review.closedRings?.length||ids.some(id=>!meshClosedArcs.has(id)))throw Error('Unreviewed empty closed mesh face '+face);
            return geometry={vertices:Float64Array.from(meshArcs.get(review.closedRings[0])[0].xy),indices:new Uint32Array()};
          }
          // Only an explicitly reviewed pair of exact opposite segments may collapse.
          if(rendered.length!==2||rendered.some(p=>p.length!==2)||!equalPoint(rendered[0][0].xy,rendered[1][1].xy)||
             !equalPoint(rendered[0][1].xy,rendered[1][0].xy))throw Error('Nonempty reviewed collapsed mesh '+face);
          return geometry={vertices:Float64Array.from(rendered[0][0].xy),indices:new Uint32Array()};
        }
        return geometry=triangulateFace(rendered,face);
      }};
    features.set(key,value);
    return value;
  }
  let previous;
  async function prepare(faces,day){
    const selected=[...new Set(faces)].sort((a,b)=>a-b);
    const rows=selected.map(id=>feature(id,day));
    if(previous?.rows.length===rows.length&&rows.every((row,i)=>row===previous.rows[i])&&
       previous.output.packets.every(packet=>packet.byteLength))return previous.output;
    const packets=GLOBE_LODS.map(lod=>combineGlobeCountryMeshes(
      rows.map(source=>({id:source.id,geometry:source.asset,...refineReviewedFaceMesh(source,lod,{onRadialFoldHold})}))
    ).buffer);
    const histories=selected.map(face=>owners.get(face));
    const output={packets,histories,faces:selected,collapsedByLod:packets.map(packet=>collapsedFaces(packet,selected))};
    previous={rows,output};
    return output;
  }
  const arcRevision=sha(JSON.stringify(manifest.chunks));
  const shared={links:topology.links,revision:arcRevision};
  const decisions=(manifest.decisions?file('decisions.json',manifest.decisions):null);
  if(decisions){
    const reviewed=new Set();
    for(const batch of decisions.batches)for(const d of batch.decisions){
      const key=d.face+':'+d.from;
      const row=owners.get(d.face)?.find(r=>r.from===d.from&&r.to===d.to);
      if(!row||reviewed.has(key)||d.claims.length<2||!d.ids.every(id=>d.claims.includes(id))||
        JSON.stringify(row.ids)!==JSON.stringify(d.ids)||(!d.ids.length)!==['precision-tie','unresolved'].includes(d.reason))
        throw Error('Invalid dated ownership decision '+key);
      reviewed.add(key);
    }
    for(const [face,history] of owners)for(const row of history)
      if(!row.ids.length&&!reviewed.has(face+':'+row.from))throw Error('Unreviewed neutral face '+face);
  }
  // A reviewed numerical microface may be visible in an enclosing parent
  // but create a spurious child-only spur. Exclude only its display owner
  // for exact vetted bindings; canonical owner chains and face references
  // are never altered, and other owners continue to draw/pick the face.
  const ownerMeshExclusions=[];
  const coversReviewedOwnerChain=(history,from,to,owner,rootOnly)=>{
    const rows=history.filter(r=>r.from<=to&&r.to>=from);
    if(!rows.length||rows[0].from>from||rows.at(-1).to<to)return false;
    const ids=JSON.stringify(rows[0].ids),matches=r=>(rootOnly?r.ids.length===1:r.ids.length>1)&&r.ids.at(-1)===owner&&JSON.stringify(r.ids)===ids;
    return rows.every((r,i)=>matches(r)&&(!i||new Date(Date.parse(rows[i-1].to)+86400000).toISOString().slice(0,10)===r.from));
  };
  for(const row of manifest.displayOwnerMeshExclusions??[]){
    const {owner,face,sourceSha256,ownerHistorySha256,periods,reason,rootOnly=false,triangleCount=1}=row;
    if(!owner||!reason||typeof rootOnly!=='boolean'||(rootOnly?![1,3].includes(triangleCount):triangleCount!==1)||!owners.has(face)||!Array.isArray(periods)||!periods.length||
       sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||sides.get(face).some(id=>alternates.has(id))||
       ownerMeshExclusions.some(r=>r.face===face&&r.owner===owner))throw Error('Stale reviewed display owner exclusion '+face);
    const source=feature(face,periods[0].from);
    if(source.asset.contentSha256!==sourceSha256)throw Error('Stale reviewed display owner exclusion source '+face);
    const {vertices:v,indices:t}=source.canonicalGeometry;
    if(t.length!==3*triangleCount||(rootOnly&&(source.geometry.indices.length!==t.length||source.displayMeshCollapsed)))throw Error('Non-microface reviewed display owner exclusion '+face);
    let area=0;
    for(let i=0;i<t.length;i+=3){
      const a=t[i]*2,b=t[i+1]*2,c=t[i+2]*2;
      area+=Math.abs((v[b]-v[a])*(v[c+1]-v[a+1])-(v[b+1]-v[a+1])*(v[c]-v[a]))/2*111195**2;
    }
    if(!Number.isFinite(area)||area>0.01)throw Error('Positive-area reviewed display owner exclusion '+face);
    const ordered=[...periods].sort((a,b)=>a.from.localeCompare(b.from));
    for(const [i,{from,to,ref}] of ordered.entries()){
      if(!from||!to||from>to||!ref?.id||ref.version!==1||i&&ordered[i-1].to>=from||
         !coversReviewedOwnerChain(owners.get(face),from,to,owner,rootOnly))
        throw Error('Invalid reviewed display owner exclusion period '+face+' '+from);
    }
    ownerMeshExclusions.push({...row,owner:mapOwner?mapOwner(owner):owner,periods:ordered});
  }
  // An exact, numerically zero-width enclosed source triangle can leave a
  // projected hole when its enclosing owner is absent only from that face.
  // A review may restore that owner for painting/picking, never for the
  // authoritative ownership timeline. Every incident peer must have the
  // same complete owner chain throughout each specifically approved period.
  const ownerMeshInclusions=[];
  const ownerAt=(face,day)=>owners.get(face)?.find(r=>r.from<=day&&r.to>=day)?.ids??[];
  const followingDay=day=>new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
  for(const row of manifest.displayOwnerMeshInclusions??[]){
    const {owner,face,sourceSha256,ownerHistorySha256,periods,neighbors,reason,triangleCount=1,zeroWidthConnectors=[]}=row;
    if(!owner||!reason||!owners.has(face)||!Array.isArray(periods)||!periods.length||
       !Array.isArray(neighbors)||!neighbors.length||!Array.isArray(zeroWidthConnectors)||![1,2].includes(triangleCount)||zeroWidthConnectors.length!==triangleCount-1||sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||
       sides.get(face).some(id=>alternates.has(id))||ownerMeshInclusions.some(r=>r.face===face)||
       ownerMeshExclusions.some(r=>r.face===face))
      throw Error('Stale reviewed display owner inclusion '+face);
    const connectorIds=new Set(),connectorPeers=new Set();
    // An explicitly reviewed two-triangle numerical source face may have
    // one near-coincident connector to another unowned numerical face.
    // Its true length must be sub-micrometer and its original arc/hash
    // and peer owner history exact; never ignore an ordinary border edge.
    for(const c of zeroWidthConnectors){
      const a=arcs.get(c.id);
      if(!a||!sides.get(face).includes(c.id)||alternates.has(c.id)||sha(JSON.stringify(a.data))!==c.sha256||
         c.peer!==(a.left===face?a.right:a.left)||!owners.has(c.peer)||
         sha(JSON.stringify(owners.get(c.peer)))!==c.ownerHistorySha256)
        throw Error('Stale reviewed display owner inclusion connector '+face);
      const p=arcPath(c.id,periods[0].from);
      if(p.length!==2||Math.hypot(p[0].xy[0]-p[1].xy[0],p[0].xy[1]-p[1].xy[1])*111195>1e-6)
        throw Error('Nonzero reviewed display owner inclusion connector '+face);
      connectorIds.add(c.id);connectorPeers.add(c.peer);
    }
    const peers=new Set(sides.get(face).filter(id=>!connectorIds.has(id)).map(id=>{const a=arcs.get(id);return a.left===face?a.right:a.left;}));
    if(peers.size!==neighbors.length||new Set(neighbors.map(n=>n.face)).size!==peers.size||
       neighbors.some(n=>!peers.has(n.face)||connectorPeers.has(n.face)||!owners.has(n.face)||sha(JSON.stringify(owners.get(n.face)))!==n.ownerHistorySha256))
      throw Error('Stale reviewed display owner inclusion neighbors '+face);
    const source=feature(face,periods[0].from);
    if(source.asset.contentSha256!==sourceSha256)throw Error('Stale reviewed display owner inclusion source '+face);
    const {vertices:v,indices:t}=source.canonicalGeometry;
    if(t.length!==3*triangleCount||source.geometry.indices.length!==3*triangleCount||source.displayMeshCollapsed)
      throw Error('Non-microface reviewed display owner inclusion '+face);
    let area=0;
    for(let i=0;i<t.length;i+=3){
      const a=t[i]*2,b=t[i+1]*2,c=t[i+2]*2;
      area+=Math.abs((v[b]-v[a])*(v[c+1]-v[a+1])-(v[b+1]-v[a+1])*(v[c]-v[a]))/2*111195**2;
    }
    if(!Number.isFinite(area)||area>0.01)throw Error('Positive-area reviewed display owner inclusion '+face);
    const ordered=[...periods].sort((a,b)=>a.from.localeCompare(b.from)),checked=[];
    for(const [i,p] of ordered.entries()){
      const {from,to,ref}=p,invalid=()=>{throw Error('Invalid reviewed display owner inclusion period '+face+' '+from);};
      if(!from||!to||from>to||!ref?.id||ref.version!==1||i&&ordered[i-1].to>=from)invalid();
      const dates=new Set([from,to]);
      for(const f of [face,...peers,...connectorPeers])for(const h of owners.get(f)){
        if(h.from>=from&&h.from<=to)dates.add(h.from);
        if(h.to>=from&&h.to<to)dates.add(followingDay(h.to));
      }
      const chain=ownerAt(neighbors[0].face,from);
      for(const day of dates){
        const old=ownerAt(face,day);
        if(chain.at(-1)!==owner||chain.length!==old.length+1||!old.every((id,i)=>chain[i]===id)||
           neighbors.some(n=>JSON.stringify(ownerAt(n.face,day))!==JSON.stringify(chain))||
           (connectorPeers.size&&(old.length!==0||[...connectorPeers].some(f=>ownerAt(f,day).length!==0)))||
           feature(face,day).asset.contentSha256!==sourceSha256)invalid();
      }
      checked.push({...p,chain:mapOwner?chain.map(mapOwner):chain});
    }
    ownerMeshInclusions.push({...row,owner:mapOwner?mapOwner(owner):owner,periods:checked});
  }
  // Face zero is the topology's exterior/null sentinel, not an entity.
  // Two exact static arcs can enclose a numerical zero-width hole there.
  // Review each complete loop, derive its one triangle using the native
  // triangulator, and append it to one existing adjacent display mesh
  // only while both peers have the identical complete owner chain.
  const seenLoopArcs=new Set(),displayMeshVolatileFaces=new Set();
  for(const row of manifest.displayZeroWidthLoopFills??[]){
    const {face,owner,arcs:reviewArcs,peers,periods,reason}=row;
    if(!owner||!reason||!Array.isArray(reviewArcs)||reviewArcs.length!==2||
       !Array.isArray(peers)||peers.length!==2||!Array.isArray(periods)||!periods.length||
       new Set(reviewArcs.map(a=>a.id)).size!==2||!owners.has(face)||meshRepairs.has(face))
      throw Error('Invalid reviewed zero-width loop fill '+face);
    const actual=reviewArcs.map(({id,sha256})=>{
      const a=arcs.get(id);
      if(!a||Boolean(a.left)===Boolean(a.right)||alternates.has(id)||seenLoopArcs.has(id)||sha(JSON.stringify(a.data))!==sha256)
        throw Error('Stale reviewed zero-width loop arc '+id);
      return a;
    });
    const peerIds=new Set(actual.map(a=>a.left||a.right));
    if(peerIds.size!==2||!peerIds.has(face)||new Set(peers.map(p=>p.face)).size!==2||
       peers.some(p=>!peerIds.has(p.face)||!owners.has(p.face)||sha(JSON.stringify(owners.get(p.face)))!==p.ownerHistorySha256))
      throw Error('Stale reviewed zero-width loop peers '+face);
    const paths=reviewArcs.map(({id},i)=>{const p=arcPath(id,periods[0].from);return actual[i].left===0?p:p.slice().reverse();});
    if(paths.reduce((n,p)=>n+p.length,0)!==5||!paths.some(p=>p.length===2)||!paths.some(p=>p.length===3)||
       !equalPoint(paths[0][0].xy,paths[1].at(-1).xy)||!equalPoint(paths[1][0].xy,paths[0].at(-1).xy))
      throw Error('Incomplete reviewed zero-width loop '+face);
    const triangle=triangulateFace(paths,0),{vertices:v,indices:t}=triangle;
    if(t.length!==3||v.length!==6)throw Error('Nontriangular reviewed zero-width loop '+face);
    const [a,b,c]=Array.from(t,i=>i*2),area=Math.abs((v[b]-v[a])*(v[c+1]-v[a+1])-(v[b+1]-v[a+1])*(v[c]-v[a]))/2*111195**2;
    if(!Number.isFinite(area)||area>0.01)throw Error('Positive-area reviewed zero-width loop '+face);
    const ordered=[...periods].sort((a,b)=>a.from.localeCompare(b.from));
    for(const [i,{from,to,ref}] of ordered.entries()){
      const invalid=()=>{throw Error('Invalid reviewed zero-width loop period '+face+' '+from);};
      if(!from||!to||from>to||!ref?.id||ref.version!==1||i&&ordered[i-1].to>=from)invalid();
      const dates=new Set([from,to]);for(const p of peers)for(const h of owners.get(p.face)){
        if(h.from>=from&&h.from<=to)dates.add(h.from);
        if(h.to>=from&&h.to<to)dates.add(followingDay(h.to));
      }
      const chain=ownerAt(face,from);
      for(const day of dates)if(chain.length!==1||chain.at(-1)!==owner||peers.some(p=>JSON.stringify(ownerAt(p.face,day))!==JSON.stringify(chain)||
        feature(p.face,day).asset.contentSha256!==p.sourceSha256))invalid();
    }
    reviewArcs.forEach(a=>seenLoopArcs.add(a.id));
    const key=sha(JSON.stringify(row)),fills=reviewedLoopFills.get(face)??[];
    fills.push({key,triangle,periods:ordered,owner:mapOwner?mapOwner(owner):owner});reviewedLoopFills.set(face,fills);
    displayMeshVolatileFaces.add(face);
  }
  // A larger, currently unowned source face may contain one exact
  // native numerical triangle that produces an artificial display hole
  // between two faces of the same root. Borrow only the hashed triangle
  // for the approved adjacent display mesh and dates; the source face,
  // its other triangles and every canonical owner remain untouched.
  for(const row of manifest.displayBorrowedNativeTriangleFills??[]){
    const {face,sourceFace,triangleIndex,sourceSha256,sourceOwnerHistorySha256,owner,points,arcs:reviewArcs,peers,periods,reason}=row;
    if(!owner||!reason||face===sourceFace||!owners.has(face)||!owners.has(sourceFace)||
       !Number.isInteger(triangleIndex)||triangleIndex<0||!Array.isArray(points)||points.length!==3||
       points.some(p=>!Array.isArray(p)||p.length!==2||p.some(x=>!Number.isFinite(x)))||
       new Set(points.map(p=>JSON.stringify(p))).size!==3||
       !Array.isArray(reviewArcs)||reviewArcs.length!==2||new Set(reviewArcs.map(a=>a.id)).size!==2||
       !Array.isArray(peers)||peers.length!==2||new Set(peers.map(p=>p.face)).size!==2||
       !peers.some(p=>p.face===face)||!Array.isArray(periods)||!periods.length||
       sha(JSON.stringify(owners.get(sourceFace)))!==sourceOwnerHistorySha256||
       reviewedLoopFills.has(face)||meshRepairs.has(face)||meshRepairs.has(sourceFace)||
       sides.get(sourceFace).some(id=>alternates.has(id))||
       peers.some(p=>!owners.has(p.face)||p.face===sourceFace||sides.get(p.face).some(id=>alternates.has(id))||
         sha(JSON.stringify(owners.get(p.face)))!==p.ownerHistorySha256))
      throw Error('Stale reviewed borrowed native triangle '+face);
    const source=feature(sourceFace,periods[0].from),g=source.canonicalGeometry,at=triangleIndex*3;
    if(source.asset.contentSha256!==sourceSha256||g.indices.length<=3||at+2>=g.indices.length||
       source.geometry.indices.length!==g.indices.length)
      throw Error('Stale reviewed borrowed native triangle index '+face);
    const trianglePoints=[0,1,2].map(i=>{const v=g.indices[at+i]*2;return [g.vertices[v],g.vertices[v+1]];});
    if(new Set(trianglePoints.map(p=>JSON.stringify(p))).size!==3||
       trianglePoints.some(p=>!points.some(q=>equalPoint(p,q))))
      throw Error('Mismatched reviewed borrowed native triangle '+face);
    const [a,b,c]=trianglePoints,area=Math.abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))/2*111195**2;
    if(!Number.isFinite(area)||area>0.01)throw Error('Positive-area reviewed borrowed native triangle '+face);
    const edges=new Set(),matchedPeers=new Set();
    for(const r of reviewArcs){
      const arc=arcs.get(r.id);
      if(!arc||alternates.has(r.id)||sha(JSON.stringify(arc.data))!==r.sha256||
         ![arc.left,arc.right].includes(sourceFace))
        throw Error('Stale reviewed borrowed native triangle arc '+face);
      const peer=arc.left===sourceFace?arc.right:arc.left;
      if(!peers.some(p=>p.face===peer)||matchedPeers.has(peer))
        throw Error('Mismatched reviewed borrowed native triangle peer '+face);
      matchedPeers.add(peer);
      const path=arcPath(r.id,periods[0].from),tip=points[1],matched=[0,2].filter(i=>path.slice(1).some((q,j)=>equalPoint(q.xy,tip)&&equalPoint(path[j].xy,points[i])||equalPoint(q.xy,points[i])&&equalPoint(path[j].xy,tip)));
      if(matched.length!==1||edges.has(matched[0]))throw Error('Mismatched reviewed borrowed native triangle segment '+face);
      edges.add(matched[0]);
    }
    const ordered=[...periods].sort((a,b)=>a.from.localeCompare(b.from));
    for(const [i,{from,to,ref}] of ordered.entries()){
      const invalid=()=>{throw Error('Invalid reviewed borrowed native triangle period '+face+' '+from);};
      if(!from||!to||from>to||!ref?.id||ref.version!==1||i&&ordered[i-1].to>=from)invalid();
      const dates=new Set([from,to]);
      for(const f of [sourceFace,...peers.map(p=>p.face)])for(const h of owners.get(f)){
        if(h.from>=from&&h.from<=to)dates.add(h.from);
        if(h.to>=from&&h.to<to)dates.add(followingDay(h.to));
      }
      for(const day of dates)if(ownerAt(sourceFace,day).length||feature(sourceFace,day).asset.contentSha256!==sourceSha256||
        peers.some(p=>{const full=ownerAt(p.face,day);return full.length!==1||full[0]!==owner||feature(p.face,day).asset.contentSha256!==p.sourceSha256;}))invalid();
    }
    const triangle={vertices:Float64Array.from(trianglePoints.flat()),indices:Uint32Array.from([0,1,2])},key=sha(JSON.stringify(row));
    reviewedLoopFills.set(face,[{key,triangle,periods:ordered,owner:mapOwner?mapOwner(owner):owner}]);
    displayMeshVolatileFaces.add(face);
  }
  // An inactive source-edition numerical triangle may be exactly the
  // missing display wedge between two later, explicitly matched source
  // boundary segments. No new point, face, or canonical owner is created.
  // Its display owner chain may omit a parent already covering the wedge.
  const equivalentOwnerMeshInclusions=[],sharedTriangleTransfers=new Map(),sharedFeatureCache=new Map();
  function mergedRanges(rows){
    const out=[];
    for(const {from,to} of [...rows].sort((a,b)=>a.from.localeCompare(b.from))){
      if(!from||!to||from>to)throw Error('Invalid reviewed equivalent microface range');
      const last=out.at(-1);
      if(last&&from<=last.to)throw Error('Overlapping reviewed equivalent microface range');
      if(last&&followingDay(last.to)===from)last.to=to;else out.push({from,to});
    }
    return out;
  }
  const rangeEqual=(a,b)=>JSON.stringify(mergedRanges(a))===JSON.stringify(mergedRanges(b));
  for(const row of manifest.displayEquivalentMicrofaceInclusions??[]){
    const {face,sourceSha256,ownerHistorySha256,points,editions,periods,bindings,reason,transfers=[]}=row;
    if(!reason||!owners.has(face)||!Array.isArray(points)||points.length!==3||
       points.some(p=>!Array.isArray(p)||p.length!==2||p.some(x=>!Number.isFinite(x)))||
       new Set(points.map(p=>JSON.stringify(p))).size!==3||
       !Array.isArray(editions)||!editions.length||!Array.isArray(periods)||!periods.length||
       !Array.isArray(bindings)||!bindings.length||!Array.isArray(transfers)||transfers.length>1||sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||
       sides.get(face).some(id=>alternates.has(id))||meshRepairs.has(face)||reviewedLoopFills.has(face)||
       ownerMeshExclusions.some(r=>r.face===face)||ownerMeshInclusions.some(r=>r.face===face)||
       equivalentOwnerMeshInclusions.some(r=>r.face===face))
      throw Error('Stale reviewed equivalent microface '+face);
    const source=feature(face,periods[0].from),{vertices:v,indices:t}=source.canonicalGeometry;
    if(source.asset.contentSha256!==sourceSha256||t.length!==3||v.length!==6||source.geometry.indices.length!==3||
       points.some(p=>![0,2,4].some(i=>v[i]===p[0]&&v[i+1]===p[1])))
      throw Error('Stale reviewed equivalent microface triangle '+face);
    const [a,b,c]=Array.from(t,i=>i*2),area=Math.abs((v[b]-v[a])*(v[c+1]-v[a+1])-(v[b+1]-v[a+1])*(v[c]-v[a]))/2*111195**2;
    if(!Number.isFinite(area)||area>0.01)throw Error('Positive-area reviewed equivalent microface '+face);
    const sortedEditions=[...editions].sort((a,b)=>a.from.localeCompare(b.from)),sortedPeriods=[...periods].sort((a,b)=>a.from.localeCompare(b.from));
    if(!rangeEqual(sortedEditions,sortedPeriods))throw Error('Incomplete reviewed equivalent microface editions '+face);
    for(const e of sortedEditions){
      if(!Array.isArray(e.arcs)||e.arcs.length!==2||new Set(e.arcs.map(a=>a.id)).size!==2||
         !Array.isArray(e.positivePeers)||e.positivePeers.length!==2||new Set(e.positivePeers.map(p=>p.face)).size!==2||
         !e.voidPeer||!owners.has(e.voidPeer.face)||e.voidPeer.face===face||
         sha(JSON.stringify(owners.get(e.voidPeer.face)))!==e.voidPeer.ownerHistorySha256||
         e.positivePeers.some(p=>!owners.has(p.face)||p.face===face||p.face===e.voidPeer.face||sha(JSON.stringify(owners.get(p.face)))!==p.ownerHistorySha256))
        throw Error('Stale reviewed equivalent microface peers '+face);
      for(const [i,r] of e.arcs.entries()){
        const a=arcs.get(r.id);
        if(!a||alternates.has(r.id)||sha(JSON.stringify(a.data))!==r.sha256||
           ![a.left,a.right].includes(e.voidPeer.face)||
           (a.left===e.voidPeer.face?a.right:a.left)!==e.positivePeers[i].face)
          throw Error('Stale reviewed equivalent microface arc '+face);
        const p=arcPath(r.id,e.from),x=points[1],y=points[i===0?0:2];
        if(!p.slice(1).some((q,j)=>equalPoint(q.xy,x)&&equalPoint(p[j].xy,y)||equalPoint(q.xy,y)&&equalPoint(p[j].xy,x)))
          throw Error('Mismatched reviewed equivalent microface segment '+face);
      }
    }
    const transferPeriods=sortedPeriods.filter(p=>JSON.stringify(p.sharedChain??p.chain)!==JSON.stringify(p.chain));
    if(!rangeEqual(transfers,transferPeriods))throw Error('Incomplete reviewed shared equivalent triangle transfer '+face);
    const checkedTransfers=transfers.map(tr=>{
      if(!owners.has(tr.face)||tr.face===face||!Number.isInteger(tr.triangleIndex)||tr.triangleIndex<0||
         meshRepairs.has(tr.face)||reviewedLoopFills.has(tr.face)||sharedTriangleTransfers.has(tr.face)||
         sides.get(tr.face).some(id=>alternates.has(id))||sha(JSON.stringify(owners.get(tr.face)))!==tr.ownerHistorySha256)
        throw Error('Stale reviewed shared equivalent triangle source '+face);
      const ft=feature(tr.face,tr.from),g=ft.canonicalGeometry,at=3*tr.triangleIndex;
      if(ft.asset.contentSha256!==tr.sourceSha256||ft.geometry.indices.length!==g.indices.length||g.indices.length<=3||at+2>=g.indices.length)
        throw Error('Stale reviewed shared equivalent triangle index '+face);
      const pts=[0,1,2].map(i=>{const v=g.indices[at+i]*2;return [g.vertices[v],g.vertices[v+1]];});
      if(new Set(pts.map(p=>JSON.stringify(p))).size!==3||pts.some(p=>!points.some(q=>equalPoint(p,q))))
        throw Error('Mismatched reviewed shared equivalent triangle '+face);
      return {...tr,key:sha(JSON.stringify(tr))};
    });
    const checked=[];
    for(const p of sortedPeriods){
      if(!Array.isArray(p.chain)||!p.chain.length||new Set(p.chain).size!==p.chain.length||p.sharedChain!==undefined&&(!Array.isArray(p.sharedChain)||!p.sharedChain.length||new Set(p.sharedChain).size!==p.sharedChain.length))
        throw Error('Invalid reviewed equivalent microface chain '+face);
      const dates=new Set([p.from,p.to]);
      for(const h of owners.get(face)){if(h.from>=p.from&&h.from<=p.to)dates.add(h.from);if(h.to>=p.from&&h.to<p.to)dates.add(followingDay(h.to));}
      for(const e of sortedEditions){
        if(e.from>=p.from&&e.from<=p.to)dates.add(e.from);
        for(const f of [...e.positivePeers,e.voidPeer])for(const h of owners.get(f.face)){
          if(h.from>=p.from&&h.from<=p.to)dates.add(h.from);
          if(h.to>=p.from&&h.to<p.to)dates.add(followingDay(h.to));
        }
      }
      for(const tr of checkedTransfers){if(tr.from>=p.from&&tr.from<=p.to)dates.add(tr.from);if(tr.to>=p.from&&tr.to<p.to)dates.add(followingDay(tr.to));for(const h of owners.get(tr.face)){if(h.from>=p.from&&h.from<=p.to)dates.add(h.from);if(h.to>=p.from&&h.to<p.to)dates.add(followingDay(h.to));}}
      let fullChain,voidChain;
      for(const day of dates){
        const e=sortedEditions.find(e=>e.from<=day&&e.to>=day);
        if(!e)throw Error('Missing reviewed equivalent microface edition '+face);
        const full=ownerAt(e.positivePeers[0].face,day),voidIds=ownerAt(e.voidPeer.face,day);
        if(ownerAt(face,day).length||!full.length||voidIds.length>=full.length||
           !voidIds.every((id,i)=>full[i]===id)||
           JSON.stringify(full.slice(voidIds.length))!==JSON.stringify(p.chain)||
           e.positivePeers.some(f=>JSON.stringify(ownerAt(f.face,day))!==JSON.stringify(full))||
           fullChain&&JSON.stringify(fullChain)!==JSON.stringify(full)||voidChain&&JSON.stringify(voidChain)!==JSON.stringify(voidIds))
          throw Error('Invalid reviewed equivalent microface ownership '+face+' '+day);
        const tr=checkedTransfers.find(tr=>tr.from<=day&&tr.to>=day),sharedChain=p.sharedChain??p.chain;
        if(tr){
          if(tr.face!==e.voidPeer.face||voidIds.length!==1||feature(tr.face,day).asset.contentSha256!==tr.sourceSha256||
             JSON.stringify(sharedChain)!==JSON.stringify(full))
            throw Error('Invalid reviewed shared equivalent triangle transfer date '+face+' '+day);
        }else if(JSON.stringify(sharedChain)!==JSON.stringify(p.chain))throw Error('Unreviewed shared equivalent triangle transfer '+face+' '+day);
        fullChain=full;voidChain=voidIds;
      }
      checked.push({...p,chain:mapOwner?p.chain.map(mapOwner):p.chain,sharedChain:mapOwner?(p.sharedChain??p.chain).map(mapOwner):(p.sharedChain??p.chain),fullChain:mapOwner?fullChain.map(mapOwner):fullChain,voidChain:mapOwner?voidChain.map(mapOwner):voidChain});
    }
    const includedOwners=new Set(sortedPeriods.flatMap(p=>p.chain));
    if(bindings.some(b=>!includedOwners.has(b.owner)||!b.ref?.id||b.ref.version!==1)||
       [...includedOwners].some(id=>!rangeEqual(bindings.filter(b=>b.owner===id),sortedPeriods.filter(p=>p.chain.includes(id)))))
      throw Error('Incomplete reviewed equivalent microface bindings '+face);
    equivalentOwnerMeshInclusions.push({...row,editions:sortedEditions,periods:checked,bindings:bindings.map(b=>mapOwner?{...b,owner:mapOwner(b.owner)}:b)});
    for(const tr of checkedTransfers){sharedTriangleTransfers.set(tr.face,tr);displayMeshVolatileFaces.add(tr.face);}
  }
  // The exact late parent triangle is moved only in shared rendering.
  // Ordinary country packets preserve their established parent shape
  // and logic, including bindings extending beyond the transfer dates.
  function sharedFeature(face,day,base=feature(face,day)){
    const tr=sharedTriangleTransfers.get(face);
    if(!tr||day<tr.from||day>tr.to)return base;
    const key=sha(JSON.stringify([base.meshContentSha256,tr.key]));
    if(sharedFeatureCache.has(key))return sharedFeatureCache.get(key);
    const g=base.geometry,at=3*tr.triangleIndex,indices=new Uint32Array(g.indices.length-3);
    indices.set(g.indices.subarray(0,at));indices.set(g.indices.subarray(at+3),at);
    const value={...base,meshContentSha256:key,geometry:{vertices:g.vertices,indices}};
    sharedFeatureCache.set(key,value);return value;
  }
  function resolveDisplayFaceOwners(day,result=resolveFaceOwners(day)){

    for(const row of ownerMeshExclusions)if(row.periods.some(p=>p.from<=day&&p.to>=day)){
      const ids=result.get(row.face);
      if(!ids)continue; // The caller may intentionally restrict its owner map.
      if(ids.at(-1)!==row.owner||(row.rootOnly?ids.length!==1:ids.length<2))throw Error('Stale reviewed display owner exclusion at '+day);
      if(row.rootOnly)result.delete(row.face);else result.set(row.face,ids.slice(0,-1));
    }
    for(const row of ownerMeshInclusions){
      const period=row.periods.find(p=>p.from<=day&&p.to>=day);
      if(!period)continue;
      // A restricted caller can omit the peer faces entirely. Do not add
      // an unrelated reviewed face to a deliberately restricted subset.
      if(!row.neighbors.every(n=>result.has(n.face)))continue;
      const old=result.get(row.face)??[];
      if(old.length!==period.chain.length-1||!old.every((id,i)=>period.chain[i]===id)||
         row.neighbors.some(n=>JSON.stringify(result.get(n.face))!==JSON.stringify(period.chain)))
        throw Error('Stale reviewed display owner inclusion at '+day);
      result.set(row.face,[...period.chain]);
    }
    for(const row of equivalentOwnerMeshInclusions){
      const p=row.periods.find(p=>p.from<=day&&p.to>=day);
      if(!p)continue;
      const e=row.editions.find(e=>e.from<=day&&e.to>=day);
      if(!e.positivePeers.every(n=>result.has(n.face))||p.voidChain.length&&!result.has(e.voidPeer.face))continue;
      if(result.has(row.face)||e.positivePeers.some(n=>JSON.stringify(result.get(n.face))!==JSON.stringify(p.fullChain))||
         JSON.stringify(result.get(e.voidPeer.face)??[])!==JSON.stringify(p.voidChain))
        throw Error('Stale reviewed equivalent microface display ownership '+day);
      result.set(row.face,[...p.sharedChain]);
    }
    return result;
  }
  // Dated refinements may depend on existing reviewed fills. Validate
  // against the final mesh source only after those reviews are installed.
  scopedRefinedReady=true;
  if([...refinedDiagonalReviews.values()].some(r=>r.periods)){
    features.clear();sharedFeatureCache.clear();
    for(const [face,review] of refinedDiagonalReviews)if(review.periods){
      displayMeshVolatileFaces.add(face);
      for(const {from,to}of review.periods){
        const dates=new Set([from,to]);
        for(const h of owners.get(face)){if(h.from>=from&&h.from<=to)dates.add(h.from);if(h.to>=from&&h.to<to)dates.add(followingDay(h.to));}
        for(const r of reviewedLoopFills.get(face)??[])for(const p of r.periods){if(p.from>=from&&p.from<=to)dates.add(p.from);if(p.to>=from&&p.to<to)dates.add(followingDay(p.to));}
        for(const day of dates)if(feature(face,day).refinedDiagonalReview!==review)throw Error('Missing reviewed refined diagonal period '+face+' '+day);
      }
    }
  }
  // Reviewed exact local boundary triangles only. A source boundary point from
  // an adjacent face may split one existing triangle; an exact paired numerical
  // retrace triangle may be removed. All canonical topology/ownership remains.
  const boundaryMeshDigest=g=>sha(JSON.stringify([Array.from(g.vertices),Array.from(g.indices)]));
  const validReviewDate=d=>typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d)&&!Number.isNaN(Date.parse(d))&&new Date(Date.parse(d)).toISOString().slice(0,10)===d;
  for(const group of manifest.displayBoundaryTriangleRepairs??[]){
    const {from,to,points,operations,witnesses,reason}=group;
    if(!validReviewDate(from)||!validReviewDate(to)||from>to||!reason||!Array.isArray(points)||points.length!==3||
      points.some(p=>!Array.isArray(p)||p.length!==2||p.some(x=>!Number.isFinite(x)))||new Set(points.map(p=>JSON.stringify(p))).size!==3||
      !Array.isArray(operations)||!operations.length||operations.length>2||new Set(operations.map(o=>o.face)).size!==operations.length||
      operations.filter(o=>o.kind==='split').length!==1||operations.filter(o=>o.kind==='remove').length!==operations.length-1||
      !Array.isArray(witnesses)||!witnesses.length||new Set(witnesses.map(w=>w.face)).size!==witnesses.length)throw Error('Invalid reviewed boundary triangle group');
    const [a,b,c]=points,det=(p,q,r)=>(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]),numericArea=Math.abs(det(a,b,c))*111195**2/2;
    // Same existing numerical-triangle guard as borrowed/native reviews; no new threshold.
    if(!Number.isFinite(numericArea)||numericArea>0.01||((c[0]-a[0])*(c[0]-b[0])+(c[1]-a[1])*(c[1]-b[1]))>=0)throw Error('Positive or noninterior reviewed boundary triangle');
    const dates=new Set([from,to]);
    for(const row of [...operations,...witnesses]){
      const {face,sourceSha256,ownerHistorySha256}=row;
      if(!owners.has(face)||sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||
        operations.includes(row)&&(sides.get(face).some(id=>alternates.has(id))||meshRepairs.has(face)||reviewedLoopFills.has(face)||refinedDiagonalReviews.has(face)||sharedTriangleTransfers.has(face)||
        ownerMeshExclusions.some(r=>r.face===face)||ownerMeshInclusions.some(r=>r.face===face)||equivalentOwnerMeshInclusions.some(r=>r.face===face)||
        boundaryTriangleReviews.has(face)))throw Error('Stale reviewed boundary triangle source '+face);
      for(const h of owners.get(face)){if(h.from>=from&&h.from<=to)dates.add(h.from);if(h.to>=from&&h.to<to)dates.add(followingDay(h.to));}
      for(const id of sides.get(face))for(const v of alternates.get(id)??[]){if(v.from>=from&&v.from<=to)dates.add(v.from);if(v.to>=from&&v.to<to)dates.add(followingDay(v.to));}
      for(const day of dates)if(day>=from&&day<=to&&(feature(face,day).asset.contentSha256!==sourceSha256||feature(face,day).meshContentSha256!==row.meshSourceSha256))throw Error('Stale reviewed boundary triangle edition '+face+' '+day);
    }
    for(const row of [...operations,...witnesses])for(const day of dates)if(day>=from&&day<=to&&(feature(row.face,day).asset.contentSha256!==row.sourceSha256||feature(row.face,day).meshContentSha256!==row.meshSourceSha256))throw Error('Stale reviewed boundary triangle complete edition '+row.face+' '+day);
    const hasEdge=(face,p,q,day)=>sides.get(face).some(id=>{const path=arcPath(id,day);return path.slice(1).some((v,i)=>equalPoint(path[i].xy,p)&&equalPoint(v.xy,q)||equalPoint(path[i].xy,q)&&equalPoint(v.xy,p));});
    // The split vertex must already be on the actual registered boundary of
    // another witnessed face; both adjacent segments are checked collectively.
    if(!witnesses.some(w=>hasEdge(w.face,a,c,from))&&!operations.some(o=>o.kind==='remove'&&hasEdge(o.face,b,c,from)))throw Error('Unwitnessed reviewed boundary triangle vertex');
    for(const w of witnesses){if(!Array.isArray(w.owners)||!w.owners.length||w.owners.some((p,i)=>!validReviewDate(p.from)||!validReviewDate(p.to)||p.from>p.to||(i&&followingDay(w.owners[i-1].to)!==p.from))||w.owners[0].from!==from||w.owners.at(-1).to!==to)throw Error('Unscoped reviewed boundary triangle witness '+w.face);for(const day of dates){const p=w.owners.find(x=>x.from<=day&&day<=x.to);if(!p||JSON.stringify(ownerAt(w.face,day))!==JSON.stringify(p.ids))throw Error('Stale reviewed boundary triangle witness owner '+w.face+' '+day);}}
    for(const op of operations){
      const {face,kind,owner,triangleIndex,sourceSha256,meshSourceSha256,ownerHistorySha256,preimage,postimage,triangle,bindings}=op;
      if(!owner||!['remove','split'].includes(kind)||!Number.isInteger(triangleIndex)||triangleIndex<0||!Array.isArray(triangle)||triangle.length!==3||
        !Array.isArray(bindings)||!bindings.length||bindings.some((p,i)=>!validReviewDate(p.from)||!validReviewDate(p.to)||p.from>p.to||!p.ref?.id||p.ref.version!==1||(i&&followingDay(bindings[i-1].to)!==p.from))||bindings[0].from!==from||bindings.at(-1).to!==to)throw Error('Invalid reviewed boundary triangle operation '+face);
      const history=owners.get(face).filter(h=>h.from<=to&&h.to>=from);
      if(!history.length||history[0].from!==from||history.at(-1).to!==to||history.some((h,i)=>h.ids.length!==1||h.ids[0]!==owner||(i&&followingDay(history[i-1].to)!==h.from)))throw Error('Unbound reviewed boundary triangle owner '+face);
      for(const day of dates)if(ownerAt(face,day).length!==1||ownerAt(face,day)[0]!==owner)throw Error('Stale reviewed boundary triangle owner '+face+' '+day);
      const ft=feature(face,from),g=ft.geometry,at=triangleIndex*3,vs=Array.from(g.vertices),is=Array.from(g.indices);
      if(ft.asset.contentSha256!==sourceSha256||ft.meshContentSha256!==meshSourceSha256||boundaryMeshDigest(g)!==preimage||at+2>=is.length||g.indices.length<=3||boundaryMeshDigest(ft.canonicalGeometry)!==preimage)throw Error('Stale reviewed boundary triangle preimage '+face);
      const original=is.slice(at,at+3).map(i=>vs.slice(i*2,i*2+2));
      if(JSON.stringify(original)!==JSON.stringify(triangle)||!original.some(p=>equalPoint(p,a))||!original.some(p=>equalPoint(p,b))||!hasEdge(face,a,b,from))throw Error('Stale reviewed boundary triangle index '+face);
      if(kind==='remove'){
        if(!original.some(p=>equalPoint(p,c))||!hasEdge(face,b,c,from))throw Error('Nonretraced reviewed triangle removal '+face);
        is.splice(at,3);
      }else{
        const d=original.find(p=>!equalPoint(p,a)&&!equalPoint(p,b));if(!d||equalPoint(d,c))throw Error('Invalid reviewed boundary triangle split '+face);
        let ci=-1;for(let i=0;i<vs.length;i+=2)if(equalPoint(vs.slice(i,i+2),c)){ci=i/2;break;}if(ci<0){ci=vs.length/2;vs.push(...c);}
        const ai=is[at+original.findIndex(p=>equalPoint(p,a))],bi=is[at+original.findIndex(p=>equalPoint(p,b))],di=is[at+original.findIndex(p=>equalPoint(p,d))],sign=Math.sign(det(...original));
        const t1=[ai,ci,di],t2=[ci,bi,di];for(const t of [t1,t2]){const q=Math.sign(det(...t.map(i=>vs.slice(i*2,i*2+2))));if(!q||!sign)throw Error('Degenerate reviewed boundary triangle split '+face);if(q!==sign)[t[1],t[2]]=[t[2],t[1]];}is.splice(at,3,...t1,...t2);
      }
      const geometry={vertices:Float64Array.from(vs),indices:Uint32Array.from(is)};if(boundaryMeshDigest(geometry)!==postimage)throw Error('Stale reviewed boundary triangle postimage '+face);
      const key=sha(JSON.stringify([group,op]));boundaryTriangleReviews.set(face,[{from,to,owner:mapOwner?mapOwner(owner):owner,bindings,geometry,key}]);displayMeshVolatileFaces.add(face);
    }
    features.clear();sharedFeatureCache.clear();
  }
  // Bracketed exact-source numerical gap: only the same native triangle
  // attested immediately before AND immediately after a single ownership
  // binding may be borrowed into an unchanged root owner display mesh.
  for(const row of manifest.displayBracketedBoundaryTriangleFills??[]){
    const {from,to,points,prior,following,target,reason}=row;
    if(!reason||!validReviewDate(from)||!validReviewDate(to)||from>to||!Array.isArray(points)||points.length!==3||
      points.some(p=>!Array.isArray(p)||p.length!==2||p.some(x=>!Number.isFinite(x)))||new Set(points.map(p=>JSON.stringify(p))).size!==3||
      !prior||!following||!target||new Set([prior.face,following.face,target.face]).size!==3||!validReviewDate(prior.day)||!validReviewDate(following.day)||
      followingDay(prior.day)!==from||followingDay(to)!==following.day||!target.owner||target.binding?.from!==from||target.binding?.to!==to||!target.binding?.ref?.id||target.binding.ref.version!==1)
      throw Error('Invalid reviewed bracketed boundary triangle fill');
    const [a,b,c]=points,det=(p,q,r)=>(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]),area=Math.abs(det(a,b,c))*111195**2/2;
    if(!Number.isFinite(area)||area>0.01||((a[0]-b[0])*(a[0]-c[0])+(a[1]-b[1])*(a[1]-c[1]))>=0)throw Error('Positive or noninterior reviewed bracketed boundary triangle');
    const exactOwner=(face,day)=>JSON.stringify(ownerAt(face,day))===JSON.stringify([target.owner]),hasEdge=(face,p,q,day)=>sides.get(face).some(id=>{const path=arcPath(id,day);return path.slice(1).some((v,i)=>equalPoint(path[i].xy,p)&&equalPoint(v.xy,q)||equalPoint(path[i].xy,q)&&equalPoint(v.xy,p));});
    for(const source of [prior,following]){
      const {face,day,index,triangle,sourceSha256,meshSourceSha256,ownerHistorySha256,preimage}=source;
      if(!owners.has(face)||!Number.isInteger(index)||index<0||sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||sides.get(face).some(id=>alternates.has(id))||!exactOwner(face,day)||
        owners.get(face).some(h=>h.from<=to&&h.to>=from)||meshRepairs.has(face)||reviewedLoopFills.has(face)||refinedDiagonalReviews.has(face)||boundaryTriangleReviews.has(face))throw Error('Stale reviewed bracketed boundary source '+face);
      const ft=feature(face,day),g=ft.canonicalGeometry,at=index*3;
      if(ft.asset.contentSha256!==sourceSha256||ft.meshContentSha256!==meshSourceSha256||boundaryMeshDigest(g)!==preimage||boundaryMeshDigest(ft.geometry)!==preimage||at+2>=g.indices.length||g.indices.length<=3)throw Error('Stale reviewed bracketed boundary triangle source '+face);
      const original=Array.from(g.indices.slice(at,at+3)).map(i=>[g.vertices[i*2],g.vertices[i*2+1]]);
      if(JSON.stringify(original)!==JSON.stringify(triangle)||original.some(p=>!points.some(q=>equalPoint(p,q))))throw Error('Stale reviewed bracketed boundary source index '+face);
    }
    if(JSON.stringify(prior.triangle)!==JSON.stringify(following.triangle))throw Error('Nonmatching reviewed bracketed triangles');
    const {face,owner,sourceSha256,meshSourceSha256,ownerHistorySha256,preimage,postimage,binding}=target;
    if(!owners.has(face)||sha(JSON.stringify(owners.get(face)))!==ownerHistorySha256||sides.get(face).some(id=>alternates.has(id))||
      meshRepairs.has(face)||reviewedLoopFills.has(face)||refinedDiagonalReviews.has(face)||boundaryTriangleReviews.has(face)||sharedTriangleTransfers.has(face)||
      ownerMeshExclusions.some(r=>r.face===face)||ownerMeshInclusions.some(r=>r.face===face)||equivalentOwnerMeshInclusions.some(r=>r.face===face)||
      !owners.get(face).some(h=>h.from===from&&h.to===to&&JSON.stringify(h.ids)===JSON.stringify([owner]))||!hasEdge(face,a,c,from))throw Error('Unbound reviewed bracketed boundary target '+face);
    const ft=feature(face,from),g=ft.geometry,vs=Array.from(g.vertices),is=Array.from(g.indices);
    if(ft.asset.contentSha256!==sourceSha256||ft.meshContentSha256!==meshSourceSha256||boundaryMeshDigest(g)!==preimage||boundaryMeshDigest(ft.canonicalGeometry)!==preimage)throw Error('Stale reviewed bracketed boundary target preimage '+face);
    const add=[];for(const q of prior.triangle){let i=-1;for(let j=0;j<vs.length;j+=2)if(equalPoint(vs.slice(j,j+2),q)){i=j/2;break;}if(i<0){i=vs.length/2;vs.push(...q);}add.push(i);}
    for(let i=0;i<is.length;i+=3)if(add.every(x=>is.slice(i,i+3).includes(x)))throw Error('Duplicate reviewed bracketed boundary triangle '+face);
    is.push(...add);const geometry={vertices:Float64Array.from(vs),indices:Uint32Array.from(is)};if(boundaryMeshDigest(geometry)!==postimage)throw Error('Stale reviewed bracketed boundary target postimage '+face);
    const key=sha(JSON.stringify(row));boundaryTriangleReviews.set(face,[{from,to,owner:mapOwner?mapOwner(owner):owner,bindings:[binding],geometry,key}]);displayMeshVolatileFaces.add(face);features.clear();sharedFeatureCache.clear();
  }
  if(mapOwner){
    for(const history of owners.values())for(const row of history)row.ids=row.ids.map(mapOwner);
  }
  return {arcRevision,shared,decisions,outlineRepairs:manifest.outlineRepairs,displayCoalescences:(manifest.displayCoalescences??[]).map(row=>mapOwner?{...row,owner:mapOwner(row.owner)}:row),caspian:manifest.caspian,parent:manifest.parent,owners,arcs,feature,prepare,periods,alternates,sides,arcBytes,arcPath,
    topology,resolveFaceOwners,resolveDisplayFaceOwners,ownerMeshExclusions,ownerMeshInclusions,equivalentOwnerMeshInclusions,displayMeshVolatileFaces,reviewedLoopFills,refinedDiagonalReviews,boundaryTriangleReviews,resolveEntityFaces,sharedFeature,releaseMeshSources(){features.clear();sharedFeatureCache.clear();previous=undefined;}};
}

// Historical catalog slots still carry the public geometry reference used
// by selection and labels. Resolve its fill from the dated face memberships.
export function createFaceTiers(data,bindings,reuse,{fineOnly=false,onRadialFoldHold}={}){
  const periods=facePeriods(data),lookup=new Map();
  let cache=new WeakMap();
  const levels=fineOnly?[GLOBE_LODS[GLOBE_FINE_LOD]]:GLOBE_LODS;
  const links=new Map(data.shared.links);
  const {arcs,outline}=createFaceOutlines(data,links);
  for(const {objectRef,validFrom,validTo,geometryRef} of bindings){
    if(objectRef.domain!=='territorial')continue;
    const key=globeTerritoryKey(objectRef.id,geometryRef);
    const from=startDay(validFrom),to=validTo??'9999-12-31';
    const active=periods.get(objectRef.id)?.filter(p=>p.from<=to&&p.to>=from)??[];
    let selected=active[0],day=from;
    if(exactDisplayChain(data,active,objectRef.id,from,to,geometryRef,outline)){
      selected=active.at(-1);day=selected.from;
    }else if(active.length!==1||selected.ref.id!==geometryRef.id||geometryRef.version!==1||
       from<selected.from||to>selected.to){
      const approvals=(data.displayCoalescences??[]).filter(a=>a.owner===objectRef.id&&a.left?.from===from&&a.right?.to===to);
      const approval=approvals[0],stale=()=>{throw Error('Stale face catalog binding '+key+' '+from);};
      if(approvals.length!==1||active.length!==2||!['left','right'].includes(approval.preferred)||!approval.reason)stale();
      const {left,right}=approval;
      const matches=(period,side)=>period.from<=side.from&&period.to>=side.to&&period.ref.id===side.ref.id&&period.ref.version===side.ref.version;
      if(!matches(active[0],left)||!matches(active[1],right)||left.to!==active[0].to||right.from!==active[1].from||
         geometryRef.id!==approval[approval.preferred].ref.id||geometryRef.version!==approval[approval.preferred].ref.version)stale();
      for(const [i,side] of [left,right].entries())if(sha(JSON.stringify(outline({faces:active[i].faces,day:side.from}).geometry))!==side.contentSha256)stale();
      selected=active[approval.preferred==='left'?0:1];day=approval[approval.preferred].from;
    }
    for(const face of selected.faces){
      const review=data.refinedDiagonalReviews?.get(face);
      if(review?.periods){
        const overlap=review.periods.some(p=>p.from<=to&&p.to>=from);
        if(overlap&&!review.periods.some(p=>p.from<=from&&p.to>=to))throw Error('Partial reviewed refined diagonal binding '+key+' '+from);
      }
    }
    for(const face of selected.faces)for(const review of data.boundaryTriangleReviews?.get(face)??[]){
      const overlap=review.from<=to&&review.to>=from;if(overlap&&(review.owner!==objectRef.id||!review.bindings.some(p=>p.from===from&&p.to===to&&p.ref.id===geometryRef.id&&p.ref.version===geometryRef.version)))throw Error('Stale reviewed boundary triangle binding '+key+' '+from);
    }
    for(const face of selected.faces)for(const fill of data.reviewedLoopFills?.get(face)??[]){
      if(fill.owner!==objectRef.id)continue;
      const overlapping=fill.periods.filter(p=>p.from<=to&&p.to>=from);
      if(overlapping.length&&(!overlapping.some(p=>p.from===from&&p.to===to&&p.ref.id===geometryRef.id&&p.ref.version===geometryRef.version)))
        throw Error('Stale reviewed zero-width loop binding '+key+' '+from);
    }
    const excluded=[];
    for(const review of data.ownerMeshExclusions??[]){
      if(review.owner!==objectRef.id)continue;
      const periods=review.periods.filter(p=>p.ref.id===geometryRef.id&&p.ref.version===geometryRef.version);
      if(!periods.length)continue;
      if(!periods.some(p=>p.from===from&&p.to===to)||!selected.faces.includes(review.face))
        throw Error('Stale reviewed display owner mesh binding '+key+' '+from);
      excluded.push(review.face);
    }
    const included=[];
    for(const review of data.ownerMeshInclusions??[]){
      if(review.owner!==objectRef.id)continue;
      const periods=review.periods.filter(p=>p.ref.id===geometryRef.id&&p.ref.version===geometryRef.version);
      if(!periods.length)continue;
      if(!periods.some(p=>p.from===from&&p.to===to)||selected.faces.includes(review.face))
        throw Error('Stale reviewed display owner mesh inclusion binding '+key+' '+from);
      included.push(review.face);
    }
    for(const review of data.equivalentOwnerMeshInclusions??[]){
      const periods=review.bindings.filter(p=>p.owner===objectRef.id&&p.ref.id===geometryRef.id&&p.ref.version===geometryRef.version);
      if(!periods.length)continue;
      if(!periods.some(p=>p.from===from&&p.to===to)||selected.faces.includes(review.face)||included.includes(review.face))
        throw Error('Stale reviewed equivalent microface binding '+key+' '+from);
      included.push(review.face);
    }
    const changed=excluded.length||included.length;
    const displayMeshFaces=included.length?[...selected.faces.filter(face=>!excluded.includes(face)),...included].sort((a,b)=>a-b):excluded.length?selected.faces.filter(face=>!excluded.includes(face)):selected.faces;
    if(!displayMeshFaces.length)throw Error('Empty reviewed display owner mesh '+key);
    const refinedSignature=selected.faces.map(face=>data.refinedDiagonalReviews?.get(face)).filter(r=>r?.periods?.some(p=>p.from<=day&&day<=p.to)).map(r=>r.meshSourceSha256).join(',');
    const boundarySignature=selected.faces.flatMap(face=>(data.boundaryTriangleReviews?.get(face)??[]).filter(r=>r.from<=day&&day<=r.to).map(r=>r.key)).join(',');
    const loopSignature=selected.faces.flatMap(face=>(data.reviewedLoopFills?.get(face)??[]).filter(fill=>fill.periods.some(p=>p.from<=day&&p.to>=day)).map(fill=>fill.key)).join(',');
    const previous=lookup.get(key);
    if(previous&&(JSON.stringify(previous.displayMeshFaces??previous.faces)!==JSON.stringify(displayMeshFaces)||(previous.loopSignature??'')!==loopSignature||(previous.refinedSignature??'')!==refinedSignature||(previous.boundarySignature??'')!==boundarySignature))
      throw Error('Conflicting reviewed display owner mesh binding '+key);
    lookup.set(key,{faces:selected.faces,day,...(changed?{displayMeshFaces}:{}),...(loopSignature?{loopSignature}:{}),...(refinedSignature?{refinedSignature}:{}),...(boundarySignature?{boundarySignature}:{})});
  }
  // Opt-in diagnostics must not silently reuse packets built without the check.
  if(onRadialFoldHold)reuse=null;
  const resolve=(id,asset)=>lookup.get(globeTerritoryKey(id,asset));
  function boundary(id,asset){
    const selected=resolve(id,asset);
    if(!selected)return null;
    return selected.outline??=outline(selected);
  }
  function tiers({id,asset}){
    const selected=lookup.get(globeTerritoryKey(id,asset));
    if(!selected)return null;
    const parts=(selected.displayMeshFaces??selected.faces).map(face=>{
      const source=data.feature(face,selected.day);
      if(!cache.has(source)){
        const key=[source.meshContentSha256??source.asset.contentSha256,levels];
        let meshes=reuse?.get('face-mesh',key);
        if(!meshes&&fineOnly){
          const old=reuse?.get('face-mesh',[source.meshContentSha256??source.asset.contentSha256,GLOBE_LODS]);
          if(old)meshes=[old[GLOBE_FINE_LOD]];
        }
        if(!meshes){
          meshes=levels.map(lod=>refineReviewedFaceMesh(source,lod,{onRadialFoldHold}));
          reuse?.put('face-mesh',key,meshes);
        }
        cache.set(source,meshes);
      }
      return cache.get(source);
    });
    const result=[];
    levels.forEach(({id:level},i)=>{result[level]=parts.length===1
      ?{id,geometry:asset,vertices:parts[0][i].vertices,indices:parts[0][i].indices}
      :{id,geometry:asset,parts:parts.map(part=>part[i])};});
    return result;
  }
  return Object.assign(tiers,{resolve,boundary,arcs,releaseMeshes(){cache=new WeakMap();}});
}

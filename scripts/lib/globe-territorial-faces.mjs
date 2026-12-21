import {decodeFaceTopology} from './globe-face-topology.mjs';
import {createFaceOutlines} from './globe-face-outlines.mjs';
import {sharedArcRuns} from './globe-shared-arcs.mjs';
import {facePeriods,startDay,worldPrefix} from './globe-face-periods.mjs';
import {createHash} from 'node:crypto';
import {refineFaceMesh,triangulateFace} from './globe-face-triangulation.mjs';
import {inflateSync} from 'node:zlib';
import {combineGlobeCountryMeshes} from './globe-packet-geometry.mjs';
import {GLOBE_LODS} from '../../src/rendering/globe-lod.js';
import {decodeGlobeMesh,globeTerritoryKey} from '../../src/rendering/globe-mesh.js';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const sovietFaceRoot='assets/data/builtin-world/generated/v1/faces/soviet-union/';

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
function pathOf(data){
  return JSON.parse(inflateSync(Buffer.from(data,'base64'))).map(makePoint);
}

// Report faces where every triangle has coincident encoded vertices.
// Keep their ownership slots and exact source instead of widening borders.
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

export const worldFaceRoot=sovietFaceRoot.replace('soviet-union/','world/');
export const needsWorldFaces=rows=>rows.some(r=>r.geometryRef.id.startsWith(worldPrefix));
export function readGlobeFaces(read,root=sovietFaceRoot,world=false){
  const worldFaces=new Set();
  const manifest=JSON.parse(read(root+'manifest.json'));
  const unified=manifest.schemaVersion===2&&manifest.parent==='world';
  if(!unified&&manifest.schemaVersion!==1)throw Error('Unsupported territorial face edition');
  function file(name,hash){
    const bytes=read(root+name);
    if(sha(bytes)!==hash)throw Error('Face content mismatch: '+name);
    return JSON.parse(bytes);
  }
  function* localRows(type){
    for(const [i,spec] of manifest.chunks[type].entries()){
      if(spec.file!==type+'/'+String(i).padStart(5,'0')+'.json')throw Error('Unexpected face chunk');
      const records=file(spec.file,spec.sha256);
      if(records.length!==spec.count)throw Error('Incomplete face chunk');
      yield*records;
    }
  }
  function* rows(type){
    yield*localRows(type);
    if(!world)return;
    if(type==='owner'){
      for(const [id,history] of extension.owners){
        if(owners.has(id))throw Error('Face ID collision');
        worldFaces.add(id);
        for(const {from,to,ids} of history)yield [id,from,to,JSON.stringify(ids)];
      }
    }
    if(type==='arc')for(const [id,{left,right,data}] of extension.arcs)yield [id,left,right,data];
  }
  const extension=world?readGlobeFaces(read,worldFaceRoot):null;
  const owners=new Map(),arcs=new Map(),sides=new Map(),alternates=new Map();
  const topology=unified?decodeFaceTopology(localRows,makePoint):null;
  const decoded=new Map(),features=new Map();
  function content(raw,id){
    if(!topology)return raw;
    const {hash,result}=topology.path(raw,id);
    decoded.set(hash,result);
    return hash;
  }
  const periods=manifest.periods?file('periods.json',manifest.periods):manifest.chunks.period?[...rows('period')]:[];
  for(const [face,from,to,ids] of rows('owner')){
    if(!owners.has(face))owners.set(face,[]);
    owners.get(face).push({from,to,ids:unified?ids:JSON.parse(ids)});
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
  if(extension)for(const [id,versions] of extension.alternates)alternates.set(id,versions);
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
    if(!decoded.has(bytes))decoded.set(bytes,pathOf(bytes));
    return decoded.get(bytes);
  }
  function feature(face,day){
    const ids=sides.get(face);
    if(!ids)throw Error('Missing territorial face '+face);
    const versions=ids.map(id=>alternates.get(id)?.find(v=>v.from<=day&&day<=v.to));
    const key=face+':'+versions.map(v=>v?.from??'').join(',');
    if(features.has(key))return features.get(key);
    const contentSha256=sha(JSON.stringify(ids.map((id,i)=>{
      const arc=arcs.get(id);
      return [arc.left===face,versions[i]?.data??arc.data];
    }))),id=manifest.parent+'/face/'+face;
    let geometry;
    const value={id,asset:{id,version:contentSha256,contentSha256},get geometry(){
      return geometry??=triangulateFace(ids.map(id=>{
        const path=arcPath(id,day);
        return arcs.get(id).left===face?path:path.slice().reverse();
      }),face);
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
    const packets=GLOBE_LODS.map(({maxEdgeDegrees})=>combineGlobeCountryMeshes(
      rows.map(({id,asset,geometry})=>({id,geometry:asset,...refineFaceMesh(geometry,maxEdgeDegrees)}))
    ).buffer);
    const histories=selected.map(face=>owners.get(face));
    const output={packets,histories,faces:selected,collapsedByLod:packets.map(packet=>collapsedFaces(packet,selected))};
    previous={rows,output};
    return output;
  }
  const arcRevision=sha(JSON.stringify(unified?manifest.chunks:[manifest.chunks.arc,extension?.arcRevision]));
  const shared=topology?{links:topology.links,revision:arcRevision}:extension?.shared??(manifest.shared?file('shared.json',manifest.shared):null);
  const decisions=extension?.decisions??(manifest.decisions?file('decisions.json',manifest.decisions):null);
  if(decisions&&!extension){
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
  return {arcRevision,shared,decisions,caspian:manifest.caspian,unified,combined:unified||world,worldFaces:unified||root===worldFaceRoot?new Set(owners.keys()):worldFaces,parent:manifest.parent,owners,arcs,feature,prepare,periods,alternates,sides,arcBytes,arcPath,
    topology,resolveFaceOwners,resolveEntityFaces};
}

// Historical catalog slots still carry the public geometry reference used
// by selection and labels. Resolve its fill from the dated face memberships.
export function createFaceTiers(data,bindings,reuse){
  const periods=facePeriods(data),lookup=new Map(),cache=new WeakMap();
  for(const {objectRef,validFrom,validTo,geometryRef} of bindings){
    if(objectRef.domain!=='territorial')continue;
    const key=globeTerritoryKey(objectRef.id,geometryRef);
    const from=startDay(validFrom),to=validTo??'9999-12-31';
    const active=periods.get(objectRef.id)?.filter(p=>p.from<=to&&p.to>=from)??[];
    if(!data.unified&&!active.length&&!geometryRef.id.startsWith('territorial-face:')&&objectRef.id!==data.parent)continue;
    if(active.length!==1||active[0].ref.id!==geometryRef.id||geometryRef.version!==1||
       from<active[0].from||to>active[0].to)throw Error('Stale face catalog binding '+key+' '+from);
    lookup.set(key,{faces:active[0].faces,day:from});
  }
  let links;
  if(data.combined){
    const key=[data.arcRevision];
    let table=data.shared?.revision===data.arcRevision?data.shared:reuse?.get('shared-arc-runs',key);
    if(!table){
      table=sharedArcRuns(data);
      reuse?.put('shared-arc-runs',key,table);
    }
    links=new Map(table.links);
  }
  const {arcs,outline}=createFaceOutlines(data,links);
  const resolve=(id,asset)=>lookup.get(globeTerritoryKey(id,asset));
  function boundary(id,asset){
    const selected=resolve(id,asset);
    if(!selected)return null;
    return selected.outline??=outline(selected);
  }
  function tiers({id,asset}){
    const selected=lookup.get(globeTerritoryKey(id,asset));
    if(!selected)return null;
    const parts=selected.faces.map(face=>{
      const source=data.feature(face,selected.day);
      if(!cache.has(source)){
        const key=[source.asset.contentSha256,GLOBE_LODS];
        let meshes=reuse?.get('face-mesh',key);
        if(!meshes){
          meshes=GLOBE_LODS.map(lod=>refineFaceMesh(source.geometry,lod.maxEdgeDegrees));
          reuse?.put('face-mesh',key,meshes);
        }
        cache.set(source,meshes);
      }
      return cache.get(source);
    });
    return GLOBE_LODS.map(({id:level})=>parts.length===1
      ?{id,geometry:asset,vertices:parts[0][level].vertices,indices:parts[0][level].indices}
      :{id,geometry:asset,parts:parts.map(part=>part[level])});
  }
  return Object.assign(tiers,{resolve,boundary,arcs});
}

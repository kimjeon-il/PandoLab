import {createFaceOutlines} from './globe-face-outlines.mjs';
import {facePeriods,facePrefix} from './globe-face-periods.mjs';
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

function pathOf(data){
  return JSON.parse(inflateSync(Buffer.from(data,'base64'))).map(pair=>{
    const point=pair.map(coordinate);
    if(!(Math.abs(point[0])<=180&&Math.abs(point[1])<=90))throw Error('Invalid face coordinate');
    return {raw:pair,xy:point};
  });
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

export function readGlobeFaces(read,root=sovietFaceRoot){
  const manifest=JSON.parse(read(root+'manifest.json'));
  if(manifest.schemaVersion!==1)throw Error('Unsupported territorial face edition');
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
  const periods=manifest.chunks.period?[...rows('period')]:[];
  for(const [face,from,to,ids] of rows('owner')){
    if(!owners.has(face))owners.set(face,[]);
    owners.get(face).push({from,to,ids:JSON.parse(ids)});
  }
  for(const [id,left,right,data] of rows('arc')){
    if(arcs.has(id))throw Error('Duplicate territorial arc '+id);
    arcs.set(id,{left,right,data});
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
    alternates.get(id).push({from,to,data});
  }
  const decoded=new Map(),features=new Map();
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
      if(row)result.set(face,row.ids);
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
  return {parent:manifest.parent,owners,arcs,feature,prepare,periods,alternates,sides,arcBytes,arcPath,
    resolveFaceOwners,resolveEntityFaces};
}

// Historical catalog slots still carry the public geometry reference used
// by selection and labels. Resolve its fill from the dated face memberships.
export function createFaceTiers(data,bindings,reuse){
  const byOwner=new Map(),lookup=new Map(),cache=new WeakMap();
  const migrated=bindings.some(b=>b.geometryRef?.id.startsWith(facePrefix));
  const periods=migrated?facePeriods(data):null;
  for(const [face,history] of data.owners)for(const row of history)for(const owner of row.ids){
    if(!byOwner.has(owner))byOwner.set(owner,[]);
    byOwner.get(owner).push({face,from:row.from,to:row.to});
  }
  for(const {objectRef,validFrom,validTo,geometryRef} of bindings){
    if(objectRef.domain!=='territorial')continue;
    const key=globeTerritoryKey(objectRef.id,geometryRef);
    const from=validFrom??'',to=validTo??'9999-12-31';
    if(migrated){
      const active=periods.get(objectRef.id)?.filter(p=>p.from<=to&&p.to>=from)??[];
      if(!active.length&&!geometryRef.id.startsWith(facePrefix))continue;
      if(active.length!==1||active[0].ref.id!==geometryRef.id||geometryRef.version!==1||
         from<active[0].from||to>active[0].to)throw Error('Stale face catalog binding '+key+' '+from);
      lookup.set(key,{faces:active[0].faces,day:from});
      continue;
    }
    const rows=byOwner.get(objectRef.id)?.filter(r=>r.from<=to&&r.to>=from);
    if(!rows?.length){
      if(objectRef.id===data.parent)throw Error('Missing territorial membership '+key);
      continue;
    }
    const first=rows.reduce((d,r)=>r.from<d?r.from:d,to);
    const start=first<from?from:first;
    const faces=[...new Set(rows.map(r=>r.face))];
    // A single Viewer geometry slot cannot encode two different footprints.
    // Verify membership at every transition, including the end of a grant.
    const days=new Set([start]);
    for(const row of rows){
      if(row.from>start)days.add(row.from);
      if(row.to<to)days.add(row.to);
    }
    for(const day of days){
      const active=new Set(rows.filter(r=>r.from<=day&&day<=r.to).map(r=>r.face));
      if(active.size!==faces.length)throw Error('Ambiguous territorial face membership '+key+' '+day);
    }
    for(const variants of data.alternates.values())for(const variant of variants){
      if(variant.from>to||variant.to<start)continue;
      const day=variant.from<start?start:variant.from;
      if(faces.some(face=>data.feature(face,day)!==data.feature(face,start)||
        data.feature(face,variant.to<to?to:day)!==data.feature(face,start)))
        throw Error('Ambiguous territorial boundary variant '+key);
    }
    const prior=lookup.get(key);
    if(prior&&(prior.faces.length!==faces.length||faces.some((face,i)=>prior.faces[i]!==face)))
      throw Error('Conflicting territorial face membership '+key);
    lookup.set(key,{faces,day:start});
  }
  const {arcs,outline}=createFaceOutlines(data);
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
    return GLOBE_LODS.map(({id:level})=>{
      const vertices=new Float64Array(parts.reduce((n,p)=>n+p[level].vertices.length,0));
      const indices=new Uint32Array(parts.reduce((n,p)=>n+p[level].indices.length,0));
      let offset=0,index=0;
      for(const part of parts){
        const mesh=part[level];
        vertices.set(mesh.vertices,offset);
        for(const i of mesh.indices)indices[index++]=i+offset/2;
        offset+=mesh.vertices.length;
      }
      return {id,geometry:asset,vertices,indices};
    });
  }
  return Object.assign(tiers,{resolve,boundary,arcs});
}

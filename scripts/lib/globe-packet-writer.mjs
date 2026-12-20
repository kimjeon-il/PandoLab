import {createHash} from 'node:crypto';
import {createGlobeMeshWriter} from './globe-mesh-writer.mjs';
import {GLOBE_LODS,GLOBE_LOD_VERSION,validateGlobeLodChunks} from '../../src/rendering/globe-lod.js';
import {decodeGlobeStrokes,packStrokeGeometry} from '../../src/rendering/globe-mesh.js';
import {globeStrokeChunks} from './globe-packet-geometry.mjs';
import {globeStrokeBinding,packGlobeBorders} from './globe-border-geometry.mjs';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export function createGlobePacketWriter({reuse,output,attachAssets}) {
  const {emit,emitMeshChunks}=createGlobeMeshWriter({reuse,output});
  // Shared path bytes; only fully bound packets can share draw state.
  const strokeGeometry=new Map();
  function emitStroke(part){
    const packet=decodeGlobeStrokes(part),geometry=packStrokeGeometry(packet);
    const digest=sha256(new Uint8Array(geometry));
    if(!strokeGeometry.has(digest))strokeGeometry.set(digest,emit(geometry,'paths/',6));
    return {...strokeGeometry.get(digest),strokeId:sha256(new Uint8Array(part)),...globeStrokeBinding(packet)};
  }
  // A cache entry owns the final bytes as well as their catalog records.
  // Include owner bindings and dash distances in the digest, not just the path.
  function rememberChunks(kind,key,chunks,descriptor) {
    const files=new Map(chunks.map(({spec:{url}})=>[url,output().get(url)]));
    reuse.put(kind,key,{chunks,descriptor,assets:files});
  }
  const emitStrokeChunks=(buffer,lod,preserveOwnerOrder=true)=>{
    const key=reuse&&preserveOwnerOrder&&[sha256(new Uint8Array(buffer)),lod.id,preserveOwnerOrder];
    const hit=key&&reuse.get('stroke-chunks',key);
    if(hit){attachAssets(hit);return hit.chunks;}
    const rows=[];
    for(const {buffer:part,...row} of globeStrokeChunks(buffer,{maxSegments:lod.maxPrimitives,span:lod.span,cellDivisions:lod.cellDivisions,preserveOwnerOrder}))
      rows.push({...row,lod:lod.id,spec:emitStroke(part)});
    if(key)rememberChunks('stroke-chunks',key,rows);
    return rows;
  };
  const lodChunks=build=>validateGlobeLodChunks(GLOBE_LODS.flatMap(build),GLOBE_LOD_VERSION);
  const packBorderLods=groups=>lodChunks(lod=>{
    const {solid,dashed}=packGlobeBorders(groups,lod);
    return [...(solid?emitStrokeChunks(solid,lod,false):[]),
      ...(dashed?emitStrokeChunks(dashed,lod,false).map(row=>({...row,dashed:true})):[])];
  });
  function emitBorderLods(groups){
    if(!groups.length)return [];
    // Bind global indices only in the directory. Geometry bytes and cached
    // phase data are independent of insertion of an earlier historical slot.
    const batches=new Map();
    for(const row of groups){
      const origin=row.pieces[0].cell;
      const cell=Math.floor(origin/96)*6+Math.floor(origin%24/4);
      if(!batches.has(cell))batches.set(cell,[]);
      batches.get(cell).push(row);
    }
    const chunks=[];
    for(const batch of batches.values()){
      const key=[GLOBE_LODS,batch.map(row=>[row.pieces.map(piece=>piece.hash),
        row.dashes?.map(dash=>sha256(new Uint8Array(dash.distances.buffer,dash.distances.byteOffset,dash.distances.byteLength)))])];
      const hit=reuse?.get('border-packets',key);
      let local;
      if(hit){attachAssets(hit);local=hit.chunks;}
      else{
        local=packBorderLods(batch.map((row,index)=>({index,dashes:row.dashes,get segments(){return row.segments;}})));
        if(reuse)rememberChunks('border-packets',key,local);
      }
      const bind=slot=>batch[slot].index;
      for(const {spec,slots,...row} of local){
        const ownerRuns=spec.ownerRuns.map((value,i)=>i%2?bind(value):value);
        const strokeId=sha256(JSON.stringify([spec.strokeId,ownerRuns]));
        chunks.push({...row,slots:slots.map(bind),spec:{...spec,ownerRuns,strokeId}});
      }
    }
    return validateGlobeLodChunks(chunks,GLOBE_LOD_VERSION);
  }
  return {emit,emitMeshChunks,rememberChunks,lodChunks,emitBorderLods};
}

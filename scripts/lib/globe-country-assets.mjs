import {createHash} from 'node:crypto';
import {GLOBE_FINE_LOD} from '../../src/rendering/globe-lod.js';
import {decodeGlobeMesh} from '../../src/rendering/globe-mesh.js';
import {combineGlobeCountryMeshes} from './globe-packet-geometry.mjs';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export function countryLabelMetadata(mesh, slots, labels) {
  const {positions,residuals,indices}=mesh;
  const point=index=>[0,1,2].map(axis=>positions[index*3+axis]+residuals[index*3+axis]);
  const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  return Object.fromEntries(slots.flatMap(({id,first,count},i)=>{
    const {coordinate,groupAreaKm2,groupWidthKm,fitProfile}=labels[i]??{};
    if(!coordinate||!count)return [];
    let area=0;
    for(let i=first;i<first+count;i+=3){
      const a=point(indices[i]),b=point(indices[i+1]),c=point(indices[i+2]);
      const cross=[b[1]*c[2]-b[2]*c[1],b[2]*c[0]-b[0]*c[2],b[0]*c[1]-b[1]*c[0]];
      area+=2*Math.atan2(Math.abs(dot(a,cross)),1+dot(a,b)+dot(b,c)+dot(c,a));
    }
    const fitKey=fitProfile?sha256(JSON.stringify([fitProfile,coordinate,area,groupWidthKm,groupAreaKm2])):null;
    return [[id,{coordinate,area,groupAreaKm2,groupWidthKm,fitProfile,fitKey}]];
  }));
}

export function historicalCountryDescriptor(rows,slot,label,id,lodChunks,emitMeshChunks,{metadataOnly=false}={}) {
  const packets=rows.map(row=>combineGlobeCountryMeshes([row],{slotOffset:slot}));
  const packet=packets[GLOBE_FINE_LOD];
  return {...packet.countrySlots[0],label:countryLabelMetadata(decodeGlobeMesh(packet.buffer),packet.countrySlots,[label])[id]??null,
    countryChunks:metadataOnly?[]:lodChunks(lod=>emitMeshChunks(packets[lod.id].buffer,'historical/countries/',lod,undefined,slot))};
}

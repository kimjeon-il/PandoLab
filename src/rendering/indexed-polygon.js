import {readMeshIndices,writeMeshIndices} from './mesh-index-planes.js';
import {packGridMesh} from './globe-mesh.js';

import {BLOCK_POINTS} from '../data/polygon-coordinate-block.js';
const FILL = 0x32464950;
const invalid = () => {throw Error('Invalid indexed polygon fill');};
const digest = hash => {
  if (!/^[0-9a-f]{64}$/.test(hash)) invalid();
  return Uint8Array.from(hash.match(/../g),pair=>parseInt(pair,16));
};

// A chunk addresses only its own ordered list of blocks. No absolute
// offsets into the world catalog, so unchanged chunks can share bytes.
export function encodeIndexedChunk(hash,lod,refs,indices) {
  const bytes=new Uint8Array(48+refs.byteLength+indices.byteLength);
  new Uint32Array(bytes.buffer,0,4).set([FILL,lod,refs.length,indices.length]);
  bytes.set(digest(hash),16);
  writeMeshIndices(bytes.subarray(48),refs);
  writeMeshIndices(bytes.subarray(48+refs.byteLength),indices);
  return bytes;
}

export function packIndexedChunk(buffer,{hash,lod,blocks}) {
  if (buffer.byteLength<48)invalid();
  const bytes=new Uint8Array(buffer);
  const [magic,tier,n,count]=new Uint32Array(buffer,0,4);
  if(magic!==FILL||lod!==tier||!count||count%3||!n||n>count||48+4*(n+count)!==bytes.length||
    digest(hash).some((b,i)=>bytes[16+i]!==b))invalid();
  const refs=new Uint32Array(n),indices=new Uint32Array(count);
  readMeshIndices(bytes.subarray(48),refs,blocks.length*BLOCK_POINTS);
  readMeshIndices(bytes.subarray(48+4*n),indices,n);
  return packGridMesh(refs,indices,blocks,BLOCK_POINTS);
}

// Decode the original winding, ring starts and closure, including duplicate
// vertices. Callers verify the resulting canonical bytes against contentSha256.
export function readRingRecipe(buffer,blockCount) {
  if(buffer.byteLength%4||buffer.byteLength<16)invalid();
  const [size]=new Uint32Array(buffer,0,1);
  if(size<3||size+1>=buffer.byteLength/4)invalid();
  const sizes=new Uint32Array(buffer,4,size);
  const refs=new Uint32Array(buffer.byteLength/4-1-size);
  readMeshIndices(new Uint8Array(buffer,4*(1+size)),refs,blockCount*BLOCK_POINTS);
  return {refs,sizes,blocks:[...new Set(refs.map(id=>Math.floor(id/BLOCK_POINTS)))]};
}

export function restoreIndexedRings({sizes,refs},type,blocks) {
  let offset=1,cursor=0;
  const polygons=[];
  for(let p=0;p<sizes[0];p++){
    const count=sizes[offset++],polygon=[];
    if(!count)invalid();
    for(let r=0;r<count;r++){
      const length=sizes[offset++],ring=[];
      if(!length||length<4||cursor+length>refs.length)invalid();
      for(let i=0;i<length;i++){
        const id=refs[cursor++],block=blocks.get(Math.floor(id/BLOCK_POINTS)),at=(id%BLOCK_POINTS)*2;
        if(!block||at+2>block.length)invalid();
        ring.push([block[at],block[at+1]]);
      }
      if(ring[0].some((v,i)=>v!==ring.at(-1)[i]))invalid();
      polygon.push(ring);
    }
    polygons.push(polygon);
  }
  if(!polygons.length||offset!==sizes.length||cursor!==refs.length||type==='Polygon'&&polygons.length!==1)invalid();
  return type==='Polygon'?polygons[0]:polygons;
}

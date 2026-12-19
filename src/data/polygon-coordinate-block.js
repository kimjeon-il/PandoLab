import {readWordPlanes,writeWordPlanes} from '../rendering/mesh-index-planes.js';
export const BLOCK_POINTS = 4096;
// Preserve the ordered, independently addressable arcs used by both sides
// of a border. Each span starts at an existing vertex, including reversed runs.
const ARC_MAGIC=0x31435241;
export function encodeArcBlock(arcs) {
  const points=arcs.flat();
  if(!arcs.length||arcs.some(a=>a.length<2||a.length>256))invalid();
  const data=new Uint8Array(12+arcs.length+points.length*24);
  new Uint32Array(data.buffer,0,3).set([ARC_MAGIC,arcs.length,points.length]);
  arcs.forEach((arc,i)=>{data[12+i]=arc.length-1;});
  const start=12+arcs.length;
  for(let i=0;i<points.length;i+=BLOCK_POINTS){
    const {base,exact}=encodePointBlock(points.slice(i,i+BLOCK_POINTS),true);
    data.set(base,start+i*8);
    data.set(exact,start+points.length*8+i*16);
  }
  return data;
}

export function decodeArcBlock(input) {
  const bytes=new Uint8Array(input.buffer??input,input.byteOffset??0,input.byteLength);
  if(bytes.length<12)invalid();
  const header=new DataView(bytes.buffer,bytes.byteOffset,12);
  const count=header.getUint32(4,true),n=header.getUint32(8,true),start=12+count;
  if(header.getUint32(0,true)!==ARC_MAGIC||!count||count*2>n||start+n*24!==bytes.length)invalid();
  const points=new Array(n);
  for(let i=0;i<n;i+=BLOCK_POINTS){
    const end=Math.min(n,i+BLOCK_POINTS);
    const grid=decodePointBlock(bytes.subarray(start+i*8,start+end*8));
    const offset=start+n*8;
    const xy=restorePointPrecision(grid,bytes.subarray(offset+i*16,offset+end*16));
    for(let j=i;j<end;j++){
      const k=2*(j-i),x=xy[k],y=xy[k+1];
      if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(y)>90||Math.abs(x)>540)invalid();
      points[j]=[x,y];
    }
  }
  let at=0;
  const arcs=[];
  for(let i=0;i<count;i++){
    const length=bytes[12+i]+1;
    if(length<2||at+length>n)invalid();
    arcs.push(points.slice(at,at+length));
    at+=length;
  }
  if(at!==n)invalid();
  return arcs;
}

// Ring and polygon starts are kept independently of coordinate blocks.
// The hydro grid uses integer / 1e6, physical GeoJSON uses exact doubles.
export function encodePolygonBlock(geometry,hydro=false) {
  const single=geometry.type==='Polygon';
  if(!single&&geometry.type!=='MultiPolygon')invalid();
  const polygons=single?[geometry.coordinates]:geometry.coordinates;
  const lengths=[polygons.length],points=[];
  for(const polygon of polygons){
    lengths.push(polygon.length);
    for(const ring of polygon){
      lengths.push(ring.length);
      for(const p of ring){
        if(p.length!==2||!p.every(Number.isFinite))invalid();
        if(hydro){
          const xy=p.map(v=>Math.round(v*1e6));
          if(xy.some((v,i)=>v/1e6!==p[i]))invalid();
          points.push(xy);
        }else points.push(p);
      }
    }
  }
  const start=16+lengths.length*4;
  const bytes=new Uint8Array(start+points.length*(hydro?8:24));
  const header=new Uint32Array(bytes.buffer,0,4+lengths.length);
  header.set([0x314c4f50,(single?1:0)|(Object.keys(geometry)[0]==='coordinates'?2:0)|(hydro?4:0),points.length,lengths.length]);
  header.set(lengths,4);
  for(let i=0;i<points.length;i+=BLOCK_POINTS){
    const {base,exact}=encodePointBlock(points.slice(i,i+BLOCK_POINTS),!hydro);
    bytes.set(base,start+i*8);
    if(exact)bytes.set(exact,start+points.length*8+i*16);
  }
  return bytes;
}

export function decodePolygonBlock(input){
  const bytes=new Uint8Array(input.buffer??input,input.byteOffset??0,input.byteLength);
  if(bytes.length<28)invalid();
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
  const word=i=>view.getUint32(4*i,true);
  const flags=word(1),n=word(2),start=16+word(3)*4,hydro=Boolean(flags&4);
  if(word(0)!==0x314c4f50||flags>7||!n||bytes.length!==start+n*(hydro?8:24))invalid();
  let cursor=5,index=0,xy;
  const polygons=[];
  for(let p=0;p<word(4);p++){
    const polygon=[],count=word(cursor++);
    if(!count)invalid();
    for(let r=0;r<count;r++){
      const ring=[],length=word(cursor++);
      if(length<4||length+index>n)invalid();
      for(let j=0;j<length;j++,index++){
        const k=index%BLOCK_POINTS;
        if(k===0){
          const end=Math.min(n,index+BLOCK_POINTS),off=start+n*8;
          const grid=decodePointBlock(bytes.subarray(start+index*8,start+end*8));
          xy=hydro?Float64Array.from(grid,v=>v/1e6):restorePointPrecision(grid,bytes.subarray(off+index*16,off+end*16));
        }
        ring.push([xy[k*2],xy[k*2+1]]);
      }
      if(ring[0].some((v,i)=>v!==ring.at(-1)[i]))invalid();
      polygon.push(ring);
    }
    polygons.push(polygon);
  }
  if(cursor*4!==start||index!==n||((flags&1)&&polygons.length!==1))invalid();
  const type=flags&1?'Polygon':'MultiPolygon',coordinates=flags&1?polygons[0]:polygons;
  return flags&2?{coordinates,type}:{type,coordinates};
}
const invalid=()=>{throw Error('Invalid polygon coordinate block');};
// Coordinates are two signed delta streams. Only authoring tools read the
// independent XOR planes. Reconstruct the exact doubles, not decimal deltas.
export function encodePointBlock(points,editable) {
  const count=points.length;
  const base=new Uint8Array(count*8), exact=editable?new Uint8Array(count*16):null;
  const floats=new Float64Array(2), words=new Uint32Array(floats.buffer);
  for(let axis=0;axis<2;axis++){
    let previous=0;
    for(let i=0;i<count;i++){
      const value=points[i][axis], q=editable?Math.round(value*1e6):value;
      const delta=q-previous;
      writeWordPlanes(base,count*2,axis*count+i,(delta<<1)^(delta>>31));
      previous=q;
      if (!editable)continue;
      floats[0]=q*1e-6; floats[1]=value;
      for(let k=0;k<2;k++)writeWordPlanes(exact,4*count,(axis*2+k)*count+i,words[k]^words[k+2]);
    }
  }
  return {base,exact};
}

export function decodePointBlock(bytes) {
  const n=bytes.length/8;
  if (!Number.isInteger(n)||!n||n>BLOCK_POINTS)invalid();
  const result=new Int32Array(n*2);
  let x=0,y=0;
  for(let i=0;i<n;i++){
    const a=readWordPlanes(bytes,n*2,i),b=readWordPlanes(bytes,n*2,n+i);
    x+=(a>>>1)^-(a&1);y+=(b>>>1)^-(b&1);
    if (Math.abs(y)>90000000||Math.abs(x)>540000000)invalid();
    result[i*2]=x;result[i*2+1]=y;
  }
  return result;
}

export function restorePointPrecision(grid,exact) {
  const n=grid.length/2;
  if(exact.length!==16*n)invalid();
  const result=Float64Array.from(grid,value=>value*1e-6);
  const bits=new Uint32Array(result.buffer);
  for(let i=0;i<n;i++){
    for(let k=0;k<4;k++)bits[i*4+k]^=readWordPlanes(exact,n*4,k*n+i);
  }
  return result;
}

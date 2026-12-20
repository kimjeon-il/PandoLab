import {junctionKey} from '../../scripts/lib/globe-face-triangulation.mjs';

// Extra junctions are legal only if they partition an original edge exactly.
// All source endpoints must survive and every output edge must be used once.
function between(a,b,c){
  const pair=k=>k.split(',').map(v=>v.split('/').map(BigInt));
  const diff=([x,d],[y,e])=>[x*e-y*d,d*e];
  const [ax,ay]=pair(a),[bx,by]=pair(b),[cx,cy]=pair(c);
  const [x,u]=diff(bx,ax),[y,v]=diff(by,ay);
  const [p,s]=diff(cx,ax),[q,t]=diff(cy,ay);
  return x*q*s*v===y*p*t*u&&(p?x*p>0n&&x*x*s*s<=p*p*u*u:y*q>0n&&y*y*t*t<=q*q*v*v);
}

export function exactBoundaryPartition(source,data,faces,day){
  const edges=new Map(),members=new Set(faces);
  function link(a,b){
    if(!edges.has(a))edges.set(a,new Set());
    const links=edges.get(a);
    if(links.has(b))throw Error('Repeated boundary segment');
    links.add(b);
  }
  function unlink(a,b){
    const links=edges.get(a);
    links.delete(b);
    if(!links.size)edges.delete(a);
  }
  for(const face of faces)for(const id of data.sides.get(face)){
    const {left,right}=data.arcs.get(id);
    if(members.has(left)&&members.has(right))continue;
    const path=data.arcPath(id,day);
    let a=junctionKey(path[0]);
    for(const point of path.slice(1)){
      const b=junctionKey(point);
      if(a!==b){link(a,b);link(b,a);}
      a=b;
    }
  }
  const polygons=source.type==='Polygon'?[source.coordinates]:source.coordinates;
  for(const polygon of polygons)for(const ring of polygon){
    let a=junctionKey({raw:ring[0]});
    for(const raw of ring.slice(1)){
      const c=junctionKey({raw});
      while(a!==c){
        const links=edges.get(a);
        if(!links)return false;
        const next=links.has(c)?[c]:[...links].filter(b=>between(a,b,c));
        if(next.length!==1)return false;
        const b=next[0];
        unlink(a,b);unlink(b,a);a=b;
      }
    }
  }
  return !edges.size;
}

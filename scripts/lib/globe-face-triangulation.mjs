import {globeVector} from '../../src/rendering/globe-camera.js';

// Sweep the directed edges of one planar face. Keep the original rational
// junctions until the triangle indices are final, even if two junctions
// round to the same longitude/latitude in the display packet.
const bits=new DataView(new ArrayBuffer(8));
function ratio(value){
  if(typeof value==='string'){
    const [n,d='1']=value.split('/');
    return [BigInt(n),BigInt(d)];
  }
  if(Number.isInteger(value))return [BigInt(value),1n];
  bits.setFloat64(0,Math.abs(value));
  const word=bits.getBigUint64(0),exp=Number(word>>52n);
  const mantissa=word&((1n<<52n)-1n);
  return [(value<0?-1n:1n)*(exp?mantissa+(1n<<52n):mantissa),1n<<BigInt(1075-Math.max(1,exp))];
}
export function junctionKey(point){
  return point.raw.map(value=>{
    const [n,d]=ratio(value);
    let a=n<0n?-n:n,b=d;
    while(b)[a,b]=[b,a%b];
    return String(n/a)+'/'+String(d/a);
  }).join(',');
}
function exact(p){
  if(!p.exact){
    const [x,u]=ratio(p.raw[0]),[y,v]=ratio(p.raw[1]);
    p.exact=[x*v,y*u,u*v];
  }
  return p.exact;
}
function sign(x){return x>0n?1:x<0n?-1:0;}
function compare(a,b){
  if(a===b)return 0;
  for(let i=0;i<2;i++){
    if(a.xy[i]!==b.xy[i])return a.xy[i]-b.xy[i];
    if(a.raw[i]!==b.raw[i]){
      const l=exact(a),r=exact(b),delta=l[i]*r[2]-r[i]*l[2];
      if(delta)return sign(delta);
    }
  }
  return 0;
}
export function ringOrientation(points){
  const n=points.length-1;
  if(n<3)return 0;
  let first=0;
  for(let i=1;i<n;i++)if(compare(points[i],points[first])<0)first=i;
  return turn(points[(first+n-1)%n],points[first],points[(first+1)%n]);
}
// Resolve a hole whose projected vertices all lie on a shell edge.
// The ray crosses the original WGS84 segments, including rational junctions.
export function containsSourcePoint(ring,point){
  const [x,y,w]=exact(point);
  let inside=false;
  for(let i=1;i<ring.length;i++){
    const a=ring[i-1],b=ring[i];
    if(Math.min(a.xy[1],b.xy[1])>point.xy[1]||Math.max(a.xy[1],b.xy[1])<point.xy[1])continue;
    const [u,v,t]=exact(a),[s,r,k]=exact(b);
    const low=v*w-y*t,high=r*w-y*k;
    const side=(s*t-u*k)*(y*t-v*w)-(r*t-v*k)*(x*t-u*w);
    if(side===0n && low*high<=0n && (u*w-x*t)*(s*w-x*k)<=0n)return false;
    if((low>0n)!==(high>0n) && (side>0n)===(high>0n))inside=!inside;
  }
  return inside;
}
export function turn(a,b,c){
  const dx=b.xy[0]-a.xy[0],dy=b.xy[1]-a.xy[1];
  const ex=c.xy[0]-a.xy[0],ey=c.xy[1]-a.xy[1];
  const cross=dx*ey-dy*ex;
  // Bound includes conversion of WGS84 rational coordinates to doubles.
  if(Math.abs(cross)>1e-12*(Math.abs(dx)+Math.abs(dy)+Math.abs(ex)+Math.abs(ey)))return Math.sign(cross);
  const [x,y,w]=exact(a),[u,v,t]=exact(b),[s,r,k]=exact(c);
  return sign((u*w-x*t)*(r*w-y*k)-(v*w-y*t)*(s*w-x*k));
}

// The sweep can leave long fans along detailed coasts. Shorten interior
// diagonals before LOD subdivision without touching a boundary or hole.
function shortenDiagonals(points,triangles){
  if(triangles.length<6)return;
  const n=points.length,opposite=new Map();
  const next=i=>i%3===2?i-2:i+1;
  const key=i=>triangles[i]*n+triangles[next(i)];
  function register(i){
    for(let j=0;j<3;j++,i=next(i))opposite.set(key(i),i);
  }
  for(let i=0;i<triangles.length;i+=3)register(i);
  const length2=(a,b)=>(a.xy[0]-b.xy[0])**2+(a.xy[1]-b.xy[1])**2;
  // Bounded work even on nearly collinear chains. Flipping is optional.
  for(let pass=0;pass<24;pass++){
    let changed=false;
    for(let i=0;i<triangles.length;i++){
      const u=next(i),v=next(u);
      const j=opposite.get(triangles[u]*n+triangles[i]);
      if(j===undefined||j<i)continue;
      const w=next(j),z=next(w);
      const a=points[triangles[i]],b=points[triangles[u]],c=points[triangles[v]],d=points[triangles[z]];
      if(length2(c,d)>=length2(a,b)||turn(c,d,b)<=0||turn(d,c,a)<=0)continue;
      opposite.delete(key(i));opposite.delete(key(j));
      triangles[i]=d.index;triangles[j]=c.index;
      register(i);register(j);
      changed=true;
    }
    if(!changed)break;
  }
}

export function triangulateFace(edges,id){
  const nodes=new Map(),points=[],triangles=[];
  function node(raw,xy){
    const key=xy.join(',');
    let p=nodes.get(key);
    while(p&&compare(p,{raw,xy})!==0)p=p.next;
    if(!p){
      p={raw,xy,index:points.length,incoming:[],outgoing:[],balance:0,next:nodes.get(key)};
      nodes.set(key,p);points.push(p);
    }
    return p;
  }
  for(const path of edges){
    let last;
    for(const {raw,xy} of path){
      const p=node(raw,xy);
      if(last&&last!==p){
        const forward=compare(last,p)<0;
        const a=forward?last:p,b=forward?p:last;
        const edge={a,b,forward};
        a.outgoing.push(edge);b.incoming.push(edge);
        last.balance++;p.balance--;
      }
      last=p;
    }
  }
  const fail=msg=>{throw Error(msg+' in territorial face '+id);};
  // The active edges alternate floor/ceiling. A floor owns the chain of
  // exposed vertices from the floor to the ceiling, facing east.
  const active=[];
  function advance(chain,p,top){
    if(!top)chain.reverse();
    while(chain.length>1){
      const a=chain.at(-2),b=chain.at(-1);
      if((top?1:-1)*turn(a,b,p)>=0)break;
      triangles.push(top?a.index:b.index,p.index,top?b.index:a.index);
      chain.pop();
    }
    chain.push(p);
    if(!top)chain.reverse();
    return chain;
  }
  for(const p of points.slice().sort(compare)){
    if(p.balance)fail('Open boundary');
    const {incoming,outgoing}=p;
    const n=incoming.length,m=outgoing.length;
    let i=0;
    if(n){
      i=active.indexOf(incoming[0]);
      if(i<0)fail('Missing incoming edge');
      while(i&&active[i-1].b===p)i--;
      for(let k=i;k<i+n;k++)if(active[k]?.b!==p)fail('Crossed boundary');
    }else{
      while(i<active.length&&turn(active[i].a,active[i].b,p)>0)i++;
    }
    const end=i+n;
    let below,above;
    if(!n&&i%2){
      // A hole begins inside a strip. The last inserted vertex can see
      // the split point without introducing a vertex on a shared edge.
      const chain=active[i-1].chain;
      let pivot=0;
      for(let j=1;j<chain.length;j++)if(compare(chain[j],chain[pivot])>0)pivot=j;
      below=advance(chain.slice(0,pivot+1),p,true);
      above=advance(chain.slice(pivot),p,false);
    }else{
      if(i%2)below=advance(active[i-1].chain,p,true);
      if(end%2)above=advance(active[end-1].chain,p,false);
      for(let j=i+(i%2);j+1<end;j+=2){
        const chain=active[j].chain;
        for(let k=1;k<chain.length;k++){
          const a=chain[k-1],b=chain[k],s=turn(a,b,p);
          if(s>0)fail('Inverted triangle');
          if(s<0)triangles.push(a.index,p.index,b.index);
        }
      }
    }
    outgoing.sort((a,b)=>-turn(p,a.b,b.b));
    active.splice(i,n,...outgoing);
    if(below)active[i-1].chain=m?below:below.concat(above.slice(1));
    for(let j=0;j<m;j++){
      const edge=outgoing[j];
      if(edge.forward!==((i+j)%2===0))fail('Inconsistent side');
      if(edge.forward)edge.chain=j===m-1?above:[p];
    }
  }
  if(active.length||!triangles.length)fail('Incomplete triangulation');
  shortenDiagonals(points,triangles);
  // Opposite interior edges must cancel, leaving exactly the directed
  // input arcs. This check still works below floating-point area resolution.
  const remainder=new Map();
  function edge(a,b,weight){
    const key=Math.min(a,b)*points.length+Math.max(a,b);
    const count=(remainder.get(key)??0)+(a<b?weight:-weight);
    if(count)remainder.set(key,count);
    else remainder.delete(key);
  }
  for(const p of points)for(const {a,b,forward} of p.outgoing)edge(a.index,b.index,forward?1:-1);
  for(let i=0;i<triangles.length;i+=3){
    const a=triangles[i],b=triangles[i+1],c=triangles[i+2];
    edge(a,b,-1);edge(b,c,-1);edge(c,a,-1);
  }
  if(remainder.size)fail('Triangle boundary mismatch');
  return {vertices:Float64Array.from(points.flatMap(p=>p.xy)),indices:Uint32Array.from(triangles)};
}

// Split the longest spherical chord first. The split of a shared segment
// depends only on its endpoints, even across separately built faces.
export function refineFaceMesh({vertices,indices},maxEdgeDegrees){
  const limit=4*Math.sin(maxEdgeDegrees*Math.PI/360)**2;
  const xy=Array.from(vertices),vectors=[],midpoints=new Map(),result=[];
  for(let i=0;i<xy.length;i+=2)vectors.push(globeVector([xy[i],xy[i+1]]));
  function length2(a,b){
    const u=vectors[a],v=vectors[b];
    return (u[0]-v[0])**2+(u[1]-v[1])**2+(u[2]-v[2])**2;
  }
  function split(a,b,c){
    const ab=length2(a,b),bc=length2(b,c),ca=length2(c,a);
    const longest=Math.max(ab,bc,ca);
    if(longest<=limit){result.push(a,b,c);return;}
    if(longest===bc)[a,b,c]=[b,c,a];
    else if(longest===ca)[a,b,c]=[c,a,b];
    const key=Math.min(a,b)+','+Math.max(a,b);
    let mid=midpoints.get(key);
    if(mid===undefined){
      mid=vectors.length;
      const x=(xy[2*a]+xy[2*b])/2,y=(xy[2*a+1]+xy[2*b+1])/2;
      vectors.push(globeVector([x,y]));
      xy.push(x,y);
      midpoints.set(key,mid);
    }
    split(a,mid,c);split(mid,b,c);
  }
  for(let i=0;i<indices.length;i+=3)split(indices[i],indices[i+1],indices[i+2]);
  return midpoints.size?{vertices:Float64Array.from(xy),indices:Uint32Array.from(result)}:{vertices,indices};
}

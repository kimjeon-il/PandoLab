// Explicit research holds survive changes in area estimates and time slices.
export const researchHolds=new Set([1000087080,1000087084,1000086990,1000086992]);
const eps=1e-11;
const cell=(x,y)=>Math.floor(x*10)*2048+Math.floor(y*10);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function edges(data,row){
  return data.sides.get(row.face).map(id=>{
    const {left,right}=data.arcs.get(id),forward=left===row.face;
    const other=forward?right:left;
    const ids=data.owners.get(other)?.find(h=>h.from<=row.from&&h.to>=row.to)?.ids??[];
    const points=data.arcPath(id,row.from).map(p=>p.xy);
    if(!forward)points.reverse();
    return {id,ids,points,other};
  });
}

// Index only cells touched by unresolved boundaries. Keep the modern
// directed pair, so coincidence at a junction cannot transfer ownership.
function modernIndex(data,requests){
  const grid=new Map(),now=data.resolveFaceOwners('9999-12-31');
  for(const sides of requests.values())for(const {points} of sides)
    for(let i=1;i<points.length;i++){
      const [x,y]=points[i-1],[u,v]=points[i];
      grid.set(cell((x+u)/2,(y+v)/2),[]);
    }
  for(const [id,{left,right}] of data.arcs){
    const l=now.get(left)?.[0],r=now.get(right)?.[0];
    if(!l||!r||l===r)continue;
    const path=data.arcPath(id,'9999-12-31');
    for(let i=1;i<path.length;i++){
      const [x,y]=path[i-1].xy,[u,v]=path[i].xy;
      const edge={x,y,u,v,l,r,id};
      for(let a=Math.floor(10*(Math.min(x,u)-eps));a<=Math.floor(10*(Math.max(x,u)+eps));a++)
        for(let b=Math.floor(10*(Math.min(y,v)-eps));b<=Math.floor(10*(Math.max(y,v)+eps));b++)
          grid.get(a*2048+b)?.push(edge);
    }
  }
  return grid;
}

// Match the entire directed path, allowing either edition to have extra
// vertices on a straight segment. Never snap a nearby parallel frontier.
function matchingPath(grid,points){
  let pair,missing=false;
  const arcs=new Set();
  for(let i=1;i<points.length;i++){
    const [a,b]=points[i-1],[c,d]=points[i],dx=c-a,dy=d-b,len=Math.hypot(dx,dy);
    if(len<=eps)continue;
    const spans=[];
    for(const {x,y,u,v,l,r,id} of grid.get(cell((a+c)/2,(b+d)/2))??[]){
      if(Math.abs((x-a)*dy-(y-b)*dx)>eps*len||Math.abs((u-a)*dy-(v-b)*dx)>eps*len)continue;
      const m=((x-a)*dx+(y-b)*dy)/len,n=((u-a)*dx+(v-b)*dy)/len;
      const start=Math.max(0,Math.min(m,n)),end=Math.min(len,Math.max(m,n));
      if(end-start<=eps)continue;
      const direction=m<n?[l,r]:[r,l];
      if(pair&&!same(pair,direction))return false;
      pair=direction;
      arcs.add(id);
      spans.push([start,end]);
    }
    let cursor=0;
    for(const [start,end] of spans.sort((a,b)=>a[0]-b[0])){
      if(start>cursor+eps)missing=true;
      cursor=Math.max(cursor,end);
    }
    if(cursor<len-eps)missing=true;
  }
  if(!pair)return null;
  return missing?false:{pair,arcs:[...arcs]};
}

function modernChoice(sides,grid,row){
  const matches=sides.map(s=>matchingPath(grid,s.points));
  if(matches.includes(false)||!matches.some(Boolean))return;
  const {pair}=matches.find(Boolean);
  const retained=[],absorbed=[];
  sides.forEach((s,i)=>(matches[i]?retained:absorbed).push(s));
  if(matches.some(m=>m&&!same(m.pair,pair)))return;
  const target=absorbed.find(s=>s.ids.length)?.ids,opposite=retained.find(s=>s.ids.length)?.ids;
  if(!target||!opposite||target.some(id=>opposite.includes(id))||
     !same([...target,...opposite].sort(),[...row.claims].sort()))return;
  if(absorbed.some(s=>s.ids.length&&!same(s.ids,target))||
     retained.some(s=>s.ids.length&&!same(s.ids,opposite)))return;
  if(target.includes(pair[1])||opposite.includes(pair[0]))return;
  return {ids:target,reason:'modern-border',source:{pair,modern:[...new Set(matches.flatMap(m=>m?.arcs??[]))],
    retained:retained.map(s=>s.id)}};
}

function precisionChoice(sides,row){
  // Absorb the zero-width face into an actual neighbour, preserving its
  // parent chain. Prefer keeping the more detailed of coincident paths.
  const options=sides.filter(s=>s.ids.length&&s.ids.every(id=>row.claims.includes(id)));
  if(!options.length)return;
  const cost=s=>sides.filter(t=>same(s.ids,t.ids)).reduce((n,t)=>n+t.points.length-1,0);
  const edge=options.sort((a,b)=>cost(a)-cost(b)||a.id-b.id)[0];
  return {ids:edge.ids,reason:'shared-precision',source:{absorbedAt:edge.id,neighbour:edge.other}};
}

export function sharedBorderDecisions(data,base){
  const pending=new Map(),changes=[];
  for(const batch of data.decisions.batches)for(const row of batch.decisions){
    if(row.ids.length||researchHolds.has(row.face)||row.to==='9999-12-31')continue;
    pending.set(row,edges(data,row));
  }
  const grid=modernIndex(data,pending);
  // Use the same neighbour snapshot throughout each pass. A resolved
  // junction can supply a missing side to the next segment, but cannot
  // relax the full modern-path match or change an earlier decision.
  const view={...data,owners:new Map(data.owners)};
  while(pending.size){
    const start=changes.length;
    for(const [row,sides] of pending){
      const choice=modernChoice(sides,grid,row)??(row.reason==='precision-tie'?precisionChoice(sides,row):null);
      if(!choice)continue;
      pending.delete(row);
      changes.push({...row,...choice,source:{...choice.source,base,previous:row.reason}});
    }
    if(start===changes.length)break;
    for(const {face,from,ids} of changes.slice(start)){
      view.owners.set(face,view.owners.get(face).map(h=>h.from===from?{...h,ids}:h));
    }
    for(const row of pending.keys())pending.set(row,edges(view,row));
  }
  return changes;
}

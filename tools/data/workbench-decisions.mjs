// Admit explicit decisions against the same immutable edition inspected by
// the workbench. Preserve conflicting evidence and never extend a date range.
export function workbenchDecisions(data,base,review){
  if(review.revision!==base||!Array.isArray(review.items)||!review.items.length)
    throw Error('Missing or stale workbench review');
  const pending=new Map();
  for(const batch of data.decisions.batches)for(const row of batch.decisions){
    if(!row.ids.length)pending.set(row.face+':'+row.from,row);
  }
  const adjacent=(date,offset)=>new Date(Date.parse(date)+offset*86400000).toISOString().slice(0,10);
  return review.items.map(({face,from,to,owner,checks,basis,reference})=>{
    const key=face+':'+from,row=pending.get(key);
    if(!row||row.to!==to||!row.claims.includes(owner)||to==='9999-12-31')
      throw Error('Invalid territorial review '+key);
    pending.delete(key);
    const required=[adjacent(from,-1),from,adjacent(to,1)];
    if(!Array.isArray(checks)||required.some((day,i)=>checks[i]?.day!==day)||
      !row.claims.every(id=>checks[1].hashes[id])||!basis?.trim())
      throw Error('Incomplete workbench comparison '+key);
    for(const {day,hashes,shares} of checks){
      if(!/^\d{4}-\d\d-\d\d$/.test(day)||!Object.values(hashes).every(h=>/^[a-f0-9]{64}$/.test(h))||
         !Object.entries(shares).every(([id,x])=>hashes[id]&&Number.isFinite(x)&&x>=0&&x<=1))
        throw Error('Invalid workbench coverage '+key);
    }
    const continuous=[checks[0],checks[2]].every(c=>c.shares[owner]===1&&
      row.claims.every(id=>id===owner||!c.shares[id]));
    return {...row,ids:[owner],reason:continuous?'period-continuity':'period-inference',
      source:{base,previous:row.reason,method:'workbench-area-comparison',basis,reference,checks}};
  });
}

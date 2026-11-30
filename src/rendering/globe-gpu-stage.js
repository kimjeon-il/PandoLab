// Resume a staged immutable sequence at the first unavailable resource.
// Completed work is never visited again until its input identity changes.
export function advanceGlobeStage(progress,key,items,prepare){
  let work=progress.get(key);
  if(!work||work.items!==items){
    work={items,cursor:0,rows:[]};progress.set(key,work);
  }
  while(work.cursor<items.length){
    const result=prepare(items[work.cursor]);
    if(result==null||result===false)return {rows:work.rows,complete:false};
    work.rows.push(result);work.cursor++;
  }
  return {rows:work.rows,complete:true};
}

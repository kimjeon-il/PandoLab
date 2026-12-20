// Frame-local ownership is shared by the palette and the pick result.
// Mesh slots stay fixed when the date or the visible hierarchy changes.
export function resolveGlobeFacePaint(histories,day,paintById,previous){
  const changes=[],owners=[],paints=[];
  for(const [slot,history] of histories.entries()){
    const row=history.find(({from,to})=>from<=day&&day<=to);
    const id=row?.ids.findLast(owner=>paintById.get(owner)?.visible);
    const paint=id===undefined?null:paintById.get(id);
    owners.push(id);
    paints.push(paint);
    const old=previous?.paints[slot];
    if(!previous||previous.owners[slot]!==id||paint?.color!==old?.color||
       paint?.stripeColor!==old?.stripeColor||paint?.ownerId!==old?.ownerId||
       paint?.highlight?.color!==old?.highlight?.color||paint?.highlight?.alpha!==old?.highlight?.alpha||
       paint?.highlight?.priority!==old?.highlight?.priority)
      changes.push([slot,paint??{visible:false,color:null}]);
  }
  return {owners,paints,changes};
}

import {faceCoordinate} from '../../src/geometry/face-outline.js';

// Preorder bounds on consecutive edges. Each bound is a vertex offset,
// including at rational junctions. No coordinates or owner IDs are copied.
export function crossingIndex(points){
 const xy=points.map(p=>p.map(faceCoordinate)),tree=[];
 function visit(start,end){
  const at=tree.length;
  let l=start,b=start,r=start,t=start;
  for(let i=start+1;i<=end;i++){
   const [x,y]=xy[i];
   if(x<xy[l][0])l=i;if(x>xy[r][0])r=i;
   if(y<xy[b][1])b=i;if(y>xy[t][1])t=i;
  }
  const leaf=end-start<=12;
  tree.push(l,b,r,t,0,start,leaf?end-start:0);
  if(!leaf){const mid=(start+end)>>>1;visit(start,mid);visit(mid,end);}
  tree[at+4]=(tree.length-at)/7;
 }
 if(points.length<2)throw Error('Empty crossing index');
 visit(0,points.length-1);
 return tree;
}

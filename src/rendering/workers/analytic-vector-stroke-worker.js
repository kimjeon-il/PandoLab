import {createVectorStrokeBuilder} from '../analytic-vector-stroke-rows.js';
let builder;
self.onmessage=({data})=>{
 try{
  if(data.world)builder=createVectorStrokeBuilder(data.world,data.options);
  else for(const [root,rows]of data.chunks)builder.visit(root,rows);
  if(!data.receipt){self.postMessage({status:'next'});return;}
  const result=builder.finish(data.receipt),cells=result.cells;
  builder=null;
  self.postMessage({status:'ready',result},cells.map(c=>c.rows.buffer));
 }catch(error){self.postMessage({status:'failed',message:String(error?.message??error)});}
};

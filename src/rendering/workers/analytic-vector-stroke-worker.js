import {buildVectorStrokeGpuCells} from '../analytic-vector-stroke-rows.js';
self.onmessage=({data})=>{
 try{
  const result=buildVectorStrokeGpuCells(data.world,data.options);
  self.postMessage({status:'ready',result},result.cells.map(c=>c.rows.buffer));
 }catch(error){self.postMessage({status:'failed',message:String(error?.message??error)});}
};

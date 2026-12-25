import {buildVectorStrokeGpuCells,buildVectorStrokeGpuLods} from '../analytic-vector-stroke-rows.js';
self.onmessage=({data})=>{
 try{
  const result=data.options?.lods?buildVectorStrokeGpuLods(data.world,data.options.lods,{maxTotalBytes:data.options.maxTotalBytes}):buildVectorStrokeGpuCells(data.world,data.options);
  const cells=result.lods?result.lods.flatMap(l=>l.cells):result.cells;
  self.postMessage({status:'ready',result},cells.map(c=>c.rows.buffer));
 }catch(error){self.postMessage({status:'failed',message:String(error?.message??error)});}
};

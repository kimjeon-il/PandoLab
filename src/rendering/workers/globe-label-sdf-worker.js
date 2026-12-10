import '../../runtime/workers/worker-rpc-host.js';
import { createGlobeDistanceWorkspace } from '../globe-label-sdf.js';
import { createGlobeLabelRaster, globeLabelLineMetrics, globeLabelMetricsMatch } from '../globe-label-raster.js';

const rpc = self.PandoLabWorkerRpc;
let fontUrl = null, fontCompatible = null, face = null, retryAt = 0;
const retryDelayMs = 1000;
async function prepareFont(url, probes, raster) {
  if (!self.fonts||typeof FontFace!=='function')return false;
  if (fontUrl!==url) {
    if (face)self.fonts.delete(face);
    fontUrl=url; face=null; fontCompatible=null; retryAt=0;
  }
  if (fontCompatible!==null||performance.now()<retryAt)return fontCompatible;
  if (!url||!probes?.length)return null;
  try {
    if (!face) {
      const loaded=await new FontFace('Pretendard Variable',`url("${url}")`,{weight:'100 900'}).load();
      self.fonts.add(loaded);face=loaded;
    }
    fontCompatible=probes.every(row=>{
      if (!globeLabelMetricsMatch(row.lineMetrics, globeLabelLineMetrics(raster.context, row.lines, row.font)))return false;
      const mask = raster.mask(row);
      return mask.length===row.mask.length&&mask.every((value,i)=>value===row.mask[i]);
    });
    return fontCompatible;
  }catch{retryAt=performance.now()+retryDelayMs;return null;}
}
rpc.install({handlers:{
  'globe.label-sdf':async({rows, fontUrl:requestedFont, probes}, context) => {
    const results = [], transfer = [], workspace = createGlobeDistanceWorkspace();
    let raster = null;
    if (rows.some(row => !row.mask)&&typeof OffscreenCanvas==='function')try {raster = createGlobeLabelRaster();}catch{}
    const compatible = raster?await prepareFont(requestedFont, probes, raster):typeof OffscreenCanvas==='function'?null:false;
    try {
      for (const row of rows) {
        context.throwIfCancelled();
        const {key, width, height, outlineRange} = row;
        if (!Number.isInteger(width)||!Number.isInteger(height)||width<=0||height<=0||width*height>2048**2)throw Error('Invalid label mask dimensions');
        let mask = row.mask;
        if (!mask) {
          if (!compatible||!globeLabelMetricsMatch(row.lineMetrics, globeLabelLineMetrics(raster.context, row.lines, row.font))) {
            results.push({key, width, height, needMask:true, workerRasterCompatible:compatible,
              ...(compatible===null?{retryAfterMs:retryDelayMs}:{})}); continue;
          }
          mask = raster.mask(row);
        }
        if (!(mask instanceof Uint8Array)||mask.length!==width*height)throw Error('Invalid label mask');
        const pixels = workspace.transform(mask, width, height, outlineRange);
        results.push({key, width, height, pixels, ...(row.mask?{}:{workerRasterCompatible:compatible})});
        transfer.push(pixels.buffer);
      }
      context.throwIfCancelled(); return rpc.transferResult(results, transfer);
    }finally {raster?.reset();}
  }
}});

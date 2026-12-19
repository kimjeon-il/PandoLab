import { globeChunkLod, validateGlobeLodChunks } from './globe-lod.js';
import { partitionGlobeSpatialCatalog,validateGlobeSpatialCatalog,collectGlobeSpatialPages } from './globe-spatial-catalog.js';

const ROLES=['land','water','lake'];
export function describeGlobePhysicalChunks(spec,lodVersion) {
  const mesh=(families,role)=>families.flatMap((family,i)=>validateGlobeLodChunks(family.chunks,lodVersion).map((row,j)=>({
    ...row,role,kind:'mesh',id:family.id,minZoom:family.minZoom,
    key:role+':'+globeChunkLod(row)+':'+(family.id??i)+':'+j+':'+row.spec.sha256,
  })));
  return {
    land:mesh(spec.land??[],'land'),water:mesh(spec.waters,'water'),lake:mesh(spec.lakes,'lake'),
  };
}

export function partitionGlobePhysicalCatalog(spec,lodVersion,emit,options) {
  const roles=describeGlobePhysicalChunks(spec,lodVersion);
  const {waters,identity}=spec;
  return {identity,waters:waters.map(({chunks,...row})=>row),catalog:partitionGlobeSpatialCatalog(roles,lodVersion,emit,options)};
}
export function validateGlobePhysicalCatalog(context,lodVersion) {
  if (typeof context?.identity!=='string'||!context.identity||!Array.isArray(context.waters))
    throw Error('Invalid physical catalog directory');
  const waterIds=context.waters.map(row=>row.id);
  if (waterIds.some(id=>typeof id!=='string'||!id)||new Set(waterIds).size!==waterIds.length)
    throw Error('Invalid physical water identities');
  validateGlobeSpatialCatalog(context.catalog,lodVersion,ROLES);
  return context;
}
export function collectGlobePhysicalPages(context,ids,values,options) {
  const rows=collectGlobeSpatialPages(context.catalog,ids,values,options),waterIds=new Set(context.waters.map(row=>row.id));
  for (const row of rows)if (row.role==='water'&&!waterIds.has(row.id))
    throw Error('Invalid physical catalog object identity');
  return rows;
}

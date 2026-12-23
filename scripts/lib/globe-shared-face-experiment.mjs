import {temporalMonthEnd} from '../../src/document/temporal.js';
import {describeSharedFaceChunks} from '../../src/rendering/globe-shared-face-experiment.js';
import {GLOBE_LODS,GLOBE_LOD_VERSION,validateGlobeLodChunks} from '../../src/rendering/globe-lod.js';
import {refineFaceMesh} from './globe-face-triangulation.mjs';
import {combineGlobeCountryMeshes} from './globe-packet-geometry.mjs';
import {createGlobeMeshWriter} from './globe-mesh-writer.mjs';

// This experimental catalog addresses a face variant globally but keeps the
// existing uint16 vertex slot LOCAL to each bounded spatial group. The mesh
// packet and 3 LOD thresholds are unchanged. No production catalog changes.
function cellFor(geometry){
 const {vertices}=geometry;if(!vertices.length)return 'empty';
 const lon=vertices[0],lat=vertices[1];
 return String(Math.min(35,Math.max(0,Math.floor((lon+180)/10))))+':'+String(Math.min(17,Math.max(0,Math.floor((lat+90)/10))));
}
export function buildSharedFaceExperiment({data,dates,ownerFilter,maxBatchFaces=512}){
 if(!Number.isInteger(maxBatchFaces)||maxBatchFaces<1||maxBatchFaces>65535)throw Error('Invalid local slot budget');
 if(!Array.isArray(dates)||!dates.length||dates.some((d,i)=>!/^\d{4}-\d{2}-\d{2}$/.test(d)||i>0&&dates[i-1]>=d))throw Error('Invalid sampled dates');
 const unique=new Map(),deltas=[];let previous=new Map();
 const fixedFaces=new Map(),volatileFaces=new Set(data.displayMeshVolatileFaces??[]);
 for(const id of data.alternates.keys()){const arc=data.arcs.get(id);if(arc){volatileFaces.add(arc.left);volatileFaces.add(arc.right);}}
 for(const day of dates){
  const visible=new Map();
  const canonical=data.resolveFaceOwners(day);
  const display=data.resolveDisplayFaceOwners?data.resolveDisplayFaceOwners(day,canonical):canonical;
  for(const [face,ids] of display){
   if(ownerFilter&&!ids.some(ownerFilter))continue;
   let row=fixedFaces.get(face);
   if(!row){const base=data.feature(face,day),source=data.sharedFeature?data.sharedFeature(face,day,base):base;row={source,key:String(face)+':'+(source.meshContentSha256??source.asset.contentSha256)};if(!volatileFaces.has(face))fixedFaces.set(face,row);}
   const {source,key}=row;
   if(!unique.has(key))unique.set(key,{key,source,cell:cellFor(source.geometry)});
   visible.set(key,[...ids]);
  }
  const changes=[];
  for(const key of new Set([...previous.keys(),...visible.keys()])){
   const a=previous.get(key)??[],b=visible.get(key)??[];
   if(a.length!==b.length||a.some((v,j)=>v!==b[j]))changes.push([key,b]);
  }
  deltas.push({date:day,changes});previous=visible;
 }
 const cells=new Map();for(const row of unique.values()){
  if(!cells.has(row.cell))cells.set(row.cell,[]);cells.get(row.cell).push(row);
 }
 const assets=new Map(),writer=createGlobeMeshWriter({output:()=>assets});
 const groups=[],positions=new Map();let offset=0;
 for(const [cell,rows] of [...cells].sort(([a],[b])=>a.localeCompare(b))){
  rows.sort((a,b)=>a.key.localeCompare(b.key));
  for(let i=0;i<rows.length;i+=maxBatchFaces){
   const part=rows.slice(i,i+maxBatchFaces),keys=part.map(x=>x.key),chunks=[];
   keys.forEach((key,j)=>positions.set(key,offset+j));
   // Reviewed zero-width faces retain their local owner slot even when a
   // spatial batch has no drawable primitive. Never synthesize triangles.
   const empty=part.filter(({source})=>source.geometry.indices.length===0);
   if(empty.some(({source})=>source.displayMeshCollapsed!==true))throw Error('Unreviewed empty shared face mesh');
   if(empty.length<part.length)for(const lod of GLOBE_LODS){
    const packet=combineGlobeCountryMeshes(part.map(({source})=>({id:source.id,geometry:source.asset,...refineFaceMesh(source.geometry,lod.maxEdgeDegrees)})));
    chunks.push(...writer.emitMeshChunks(packet.buffer,'experiment/shared-faces/',lod));
   }
   groups.push({cell,offset,keys,chunks});offset+=keys.length;
  }
 }
 // Store only changed membership, not country geometry or all slots per day.
 const frames=deltas.map(({date,changes})=>({date,changes:changes.map(([key,ids])=>[positions.get(key),ids]).sort(([a],[b])=>a-b)}));
 return {catalog:{schemaVersion:1,groups,frames},assets};
}




// Build one immutable fill family for the world and keep the owner history
// separate from the spatial descriptor pages. The latter are consumed by
// the ordinary viewport catalog machinery; do not repeat chunk metadata in
// the date/ownership table.
export function prepareSharedFaceFill({data,months,emit,attachAssets}){
 const dates=months.filter(month=>/^\d{4}-\d{2}$/.test(month)).map(month=>temporalMonthEnd(month).canonical);
 const {catalog,assets}=buildSharedFaceExperiment({data,dates});
 for(const group of catalog.groups)validateGlobeLodChunks(group.chunks,GLOBE_LOD_VERSION);
 const rows=describeSharedFaceChunks(catalog);
 attachAssets({assets});
 const ownerCatalog={...catalog,groups:catalog.groups.map(({chunks,...group})=>group)};
 const sharedFaceCatalog=emit(Buffer.from(JSON.stringify(ownerCatalog)),'catalog/shared-faces/',7);
 return {rows,sharedFaceCatalog};
}
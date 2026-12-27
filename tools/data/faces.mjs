import {edition as remoteEdition,channelHead,requireAncestor} from './library-editions.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {libraryConfig,librarySharedCheckout,decodeArchiveEntries} from './library-context.mjs';
import {worldFaceRoot} from '../../scripts/lib/globe-territorial-faces.mjs';
import {worldIndexPath} from './territory-catalog.mjs';
const [action,...ids]=process.argv.slice(2);
const shared=librarySharedCheckout(),base=libraryConfig().revision;
if(action==='reconcile'){
  if(ids.length!==1||!/^[0-9a-f]{40}$/.test(ids[0]))throw Error('Expected the reviewed data baseline');
  const {prepareTerritoryCatalog}=await import('./library-store.mjs');
  console.log(JSON.stringify(prepareTerritoryCatalog({base:ids[0]})));
  process.exit(0);
}
const show=file=>JSON.parse(remoteEdition(base).read(file));
const index=show(worldIndexPath);
const rows=index.readIndex.records.geometryBindings;
if(index.geometryAssets.some(a=>!a.topology))throw Error('Unified topology required');
if(action==='inventory'||action==='status'){
  console.log({base,owners:new Set(rows.map(r=>r.objectRef.id)).size,bindings:rows.length,assets:index.geometryAssets.length});
  process.exit(0);
}
if(action==='decisions'){
  const files=show('archive/index.json').files;
  const read=file=>{
    const path=worldFaceRoot+file;
    return decodeArchiveEntries(shared,new Map([[path,files[path]]]),base,{fetch:true}).get(path);
  };
  const manifest=JSON.parse(read('manifest.json')),batches=[];
  if(manifest.decisions){
    const raw=read('decisions.json');
    if(createHash('sha256').update(raw).digest('hex')!==manifest.decisions)throw Error('Decision digest mismatch');
    for(const batch of JSON.parse(raw).batches){
      const groups=new Map();
      for(const {face,claims,ids:controllers,reason,from,to} of batch.decisions){
        if(!ids.every(id=>claims.includes(id)))continue;
        const key=JSON.stringify([claims,controllers,reason,from,to]);
        if(!groups.has(key))groups.set(key,{claims,controllers,reason,from,to,faces:[]});
        groups.get(key).faces.push(face);
      }
      if(groups.size)batches.push({sourceRevision:batch.base,groups:[...groups.values()]});
    }
  }
  const caspian=ids.every(id=>['KAZ','TKM'].includes(id))?manifest.caspian:undefined;
  console.log(JSON.stringify({base,caspian,batches}));
  process.exit(0);
}
if(action==='publish'){
  if(ids.length!==1||!/^([a-f0-9]{40})$/.test(ids[0]))throw Error('Expected one candidate revision');
  const {facePublicationPaths,publishLibraryRuntime}=await import('./library-store.mjs');
  const sourceRevision=ids[0],prefixes=facePublicationPaths(base,sourceRevision);
  const result=publishLibraryRuntime({prefixes,sourceRevision,expectedRemote:base,branch:'work/active',connectViewer:true});
  console.log({data:result.revision,app:result.viewerRevision,added:result.paths.length,removed:result.removed.length});
  process.exit(0);
}
throw Error('Expected inventory, decisions, reconcile or publish');

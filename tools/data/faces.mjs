import {edition as remoteEdition,channelHead,requireAncestor} from './library-editions.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {libraryConfig,librarySharedCheckout,decodeArchiveEntries} from './library-context.mjs';
import {worldFaceRoot} from '../../scripts/lib/globe-territorial-faces.mjs';
import {worldIndexPath} from './territory-catalog.mjs';
const [action,...ids]=process.argv.slice(2);
const shared=librarySharedCheckout(),base=libraryConfig().revision;
if(['retention-roots','retention-verify','retention-archive','retention-preview','retention-resume'].includes(action)){
  const {territoryStore,territoryPath}=await import('./territory-store.mjs');
  const {protection,checkHandoff}=await import('./territory-protection.mjs');
  const {defaultRoot}=await import('./library-context.mjs');
  const store=territoryStore(shared),db=store.db;
  try{
    const roots=()=>protection(db,shared,defaultRoot);
    if(action==='retention-roots'){
      db.exec('PRAGMA query_only=ON; BEGIN');
      const {editions,blocks}=roots();
      checkHandoff(db,territoryPath(shared));
      db.exec('COMMIT');
      console.log(JSON.stringify({editions,blocks:[...blocks]}));
    }else if(action==='retention-resume'){
      const {pendingRecoveryPacks}=await import('./library-editions.mjs');
      const {verifyPack}=await import('./territory-retention.mjs');
      const known=new Set(db.prepare("SELECT DISTINCT object FROM block_restore WHERE source='recovery'").all().map(r=>r.object));
      for(const {rows,bytes} of pendingRecoveryPacks(known)){
        verifyPack(db,rows,bytes);
        console.log({resumed:rows.length,object:rows[0].object});
      }
    }else if(action==='retention-verify'){
      const {verifyPublicBlocks}=await import('./territory-retention.mjs');
      console.log(await verifyPublicBlocks(db,shared,{log:console.log,encodedOnly:ids[0]==='encoded'}));
    }else{
      const {archiveUnique}=await import('./territory-recovery.mjs');
      const {inactive,editions,blocks}=roots();
      console.log({editions,protected:blocks.size,inactive:inactive.length});
      const known=new Set(db.prepare('SELECT id FROM block INDEXED BY block_receipt WHERE sha IN (SELECT sha FROM block_restore)').all().map(r=>r.id));
      const [part=0,total=1]=ids.map(Number);
      if(!Number.isInteger(part)||!Number.isInteger(total)||part<0||part>=total||total>4)throw Error('Invalid recovery partition');
      const selected=new Set(db.prepare('SELECT id,sha FROM block INDEXED BY block_receipt').all().filter(b=>parseInt(b.sha.slice(0,8),16)%total===part).map(b=>b.id));
      console.log(await archiveUnique(db,inactive.filter(id=>selected.has(id)&&!known.has(id)),{
        eligible:()=>roots().inactive,log:console.log,dryRun:action==='retention-preview'}));
    }
  }finally{store.close();}
  process.exit(0);
}
if(action==='verify-restore'){
  if(ids.length!==1||!/^[0-9a-f]{40}$/.test(ids[0]))throw Error('Expected one immutable verification revision');
  const {verifyRemoteRestore}=await import('./territory-store.mjs');
  const {statfsSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const disk=statfsSync(tmpdir());
  // Leave room for the rollback journal and preserve the storage floor.
  const limit=Math.floor((disk.bavail*disk.bsize-5*1024**3)/2);
  console.log(verifyRemoteRestore(ids[0],remoteEdition,limit));
  process.exit(0);
}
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
  const {publishFaceEdition}=await import('./library-store.mjs');
  const result=await publishFaceEdition({base,source:ids[0],branch:process.env.PANDO_REVIEW_TEST_BRANCH??'work/active'});
  console.log({data:result.revision,app:result.viewerRevision,added:result.paths.length,removed:result.removed.length});
  process.exit(0);
}
throw Error('Expected inventory, decisions, reconcile, verify-restore or publish');

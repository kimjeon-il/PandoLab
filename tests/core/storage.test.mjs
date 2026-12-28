import childProcess from 'node:child_process';
import {planEdition} from '../../tools/data/library-editions.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,rmdirSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {gzipSync} from 'node:zlib';
import {contentHash,shareContentFile,contentFiles,publishContent,linkContent,removeContentLink,removeUnlinkedContentBlob} from '../../tools/data/library-content.mjs';
import {prepareLibraryData,prepareLibraryMetadata,withLibraryWrite,removeRuntimeView} from '../../tools/data/library-runtime.mjs';
import {hydrateReports,reportRegistry,regionalOriginal} from '../../tools/data/library-reports.mjs';
import {storeLibraryData,runtimeStoreIndex,publishLibraryRuntime} from '../../tools/data/library-store.mjs';
import {libraryStoragePath} from '../../tools/data/library-storage-paths.mjs';
import {decodeArchiveEntry,withLibraryLock} from '../../tools/data/library-context.mjs';
import {publishLibraryReports,checkLibraryReports,planReportDraftCompaction,switchReportDraft} from '../../tools/data/library-report-publication.mjs';
import {previewGeneratedCleanup,applyGeneratedCleanup} from '../../tools/data/worktree-generated.mjs';
import {installFrontendSnapshot} from '../../tools/data/worktree-storage.mjs';
import {collectRuntimeDataAssets} from '../../src/data/runtime-manifest-assets.js';
import {compactDuplicatePacks,evictRemoteLooseBlobs,pruneUnreferencedLooseObjects,pruneVerifiedPackedLooseObjects} from '../../tools/data/library-git.mjs';

const put=(root,path,bytes)=>{mkdirSync(dirname(join(root,path)),{recursive:true});writeFileSync(join(root,path),bytes);};
const git=(root,...args)=>execFileSync('git',['-c','maintenance.auto=false','-c','gc.auto=0','-c','core.autocrlf=false',...args],{cwd:root,encoding:'utf8',stdio:'pipe'}).trim();
const read=(root,path)=>readFileSync(join(root,path),'utf8');
function sandbox(t){
 const base=mkdtempSync(join(tmpdir(),'pando-core-storage-'));
 // Never traverse junctions, including during fixture teardown.
 const clean=path=>{const s=lstatSync(path);if(s.isSymbolicLink()){rmSync(path,{force:true});return;}if(s.isDirectory()){for(const name of readdirSync(path))clean(join(path,name));rmdirSync(path);}else{chmodSync(path,0o600);unlinkSync(path);}};
 t.after(()=>clean(base));return base;
}
function init(root){mkdirSync(root,{recursive:true});git(root,'init','-q','-b','main');git(root,'config','user.name','Storage fixture');git(root,'config','user.email','fixture@example.invalid');}
test('packed loose-object maintenance keeps unpacked originals and refs',t=>{
 const root=sandbox(t);init(root);
 const hash=bytes=>execFileSync('git',['hash-object','-w','--stdin'],{cwd:root,input:bytes,encoding:'utf8'}).trim();
 const packed=hash('already packed'),unique=hash('unique original');
 execFileSync('git',['pack-objects',join(root,'.git','objects','pack','pack')],{cwd:root,input:packed+'\n'});
 const loose=oid=>join(root,'.git','objects',oid.slice(0,2),oid.slice(2));
 assert.ok(existsSync(loose(packed)));
 const before=git(root,'for-each-ref');
 const result=pruneVerifiedPackedLooseObjects(root);
 assert.equal(result.removedFiles,1);
 assert.equal(existsSync(loose(packed)),false);
 assert.ok(existsSync(loose(unique)));
 assert.equal(git(root,'cat-file','blob',packed),'already packed');
 assert.equal(git(root,'cat-file','blob',unique),'unique original');
 assert.equal(git(root,'for-each-ref'),before);
});
test('remote eviction keeps current and local-only blobs and can restore a past blob',t=>{
 const base=sandbox(t),root=join(base,'checkout'),remote=join(base,'remote.git');init(root);
 mkdirSync(remote);git(remote,'init','--bare','-q','-b','main');git(remote,'config','uploadpack.allowFilter','true');
 git(remote,'config','uploadpack.allowAnySHA1InWant','true');
 put(root,'source.txt','past original');git(root,'add','source.txt');git(root,'commit','-qm','past');
 const past=git(root,'rev-parse','HEAD:source.txt');
 put(root,'source.txt','current original');git(root,'add','source.txt');git(root,'commit','-qm','current');
 const current=git(root,'rev-parse','HEAD:source.txt');
 const local=execFileSync('git',['hash-object','-w','--stdin'],{cwd:root,input:'local original',encoding:'utf8'}).trim();
 git(root,'remote','add','origin',pathToFileURL(remote).href);git(root,'push','-u','origin','main');
 const packBase=join(root,'.git','objects','pack','pack');
 const packHash=execFileSync('git',['pack-objects',packBase],{cwd:root,input:past+'\n',encoding:'utf8'}).trim();
 const mixedHash=execFileSync('git',['pack-objects',packBase],{cwd:root,input:[past,local].join('\n')+'\n',encoding:'utf8'}).trim();
 const loose=oid=>join(root,'.git','objects',oid.slice(0,2),oid.slice(2));
 const looseBytes=Number(/^size: (\d+)$/m.exec(git(root,'count-objects','-v'))[1])*1024;
 assert.equal(evictRemoteLooseBlobs(root,{minBytes:looseBytes+1}).status,'below-budget');
 assert.equal(evictRemoteLooseBlobs(root,{packs:true,minBytes:looseBytes+1}).packCount,1);
 const preview=evictRemoteLooseBlobs(root,{packs:true,mixedPacks:true});assert.equal(preview.candidateFiles,1);assert.equal(preview.packCount,1);assert.equal(preview.mixedPackCount,1);assert.ok(existsSync(loose(past)));
 const result=evictRemoteLooseBlobs(root,{apply:true,packs:true,mixedPacks:true});assert.equal(result.packCount,1);assert.equal(result.mixedRetired,1);assert.ok(result.removedFiles>=3);
 assert.equal(existsSync(packBase+'-'+packHash+'.pack'),false);
 assert.equal(existsSync(packBase+'-'+mixedHash+'.pack'),false);
 assert.equal(existsSync(loose(past)),false);assert.ok(existsSync(loose(current)));assert.ok(existsSync(loose(local)));
 assert.equal(git(root,'cat-file','blob',past),'past original');
});
test('unreferenced loose retirement preserves refs and scratch publication indexes',t=>{
 const root=sandbox(t);init(root);put(root,'source.txt','current');git(root,'add','source.txt');git(root,'commit','-qm','current');
 const hash=bytes=>execFileSync('git',['hash-object','-w','--stdin'],{cwd:root,input:bytes,encoding:'utf8'}).trim();
 const orphan=hash('abandoned output'),pending=hash('pending publication');
 mkdirSync(join(root,'.pando-store'));const index=join(root,'.pando-store','pending.index');
 execFileSync('git',['update-index','--add','--cacheinfo','100644',pending,'pending.txt'],{cwd:root,env:{...process.env,GIT_INDEX_FILE:index}});
 const preview=pruneUnreferencedLooseObjects(root);assert.equal(preview.candidateFiles,1);
 const applied=pruneUnreferencedLooseObjects(root,{apply:true});assert.equal(applied.removedFiles,1);
 const loose=oid=>join(root,'.git','objects',oid.slice(0,2),oid.slice(2));assert.equal(existsSync(loose(orphan)),false);assert.ok(existsSync(loose(pending)));assert.equal(git(root,'show','HEAD:source.txt'),'current');
});
test('duplicate pack compaction preserves packed and unreferenced object identities',t=>{
 const root=sandbox(t);init(root);
 put(root,'source.txt','original');git(root,'add','source.txt');git(root,'commit','-qm','source');
 const hash=bytes=>execFileSync('git',['hash-object','-w','--stdin'],{cwd:root,input:bytes,encoding:'utf8'}).trim();
 const common=hash('shared original'),a=hash('first unique'),b=hash('second unique'),loose=hash('unreferenced original');
 for(const ids of [[common,a],[common,b]])execFileSync('git',['pack-objects',join(root,'.git','objects','pack','pack')],{cwd:root,input:ids.join('\n')+'\n'});
 const before=git(root,'rev-parse','HEAD'),result=compactDuplicatePacks(root);
 assert.equal(result.compacted,true);
 assert.equal(git(root,'rev-parse','HEAD'),before);
 for(const [oid,bytes] of [[common,'shared original'],[a,'first unique'],[b,'second unique'],[loose,'unreferenced original']])
   assert.equal(git(root,'cat-file','blob',oid),bytes);
 assert.equal(existsSync(join(root,'.git','pando-git-compaction.pending.json')),false);
});
function archive(data,values,message='archive'){
 const files={};for(const [path,value]of Object.entries(values)){const bytes=Buffer.from(value);put(data,path,bytes);files[path]={stored:path,encoding:'identity',bytes:bytes.length,sha256:contentHash(bytes)};}
 put(data,'archive/index.json',JSON.stringify({branch:'main',files}));git(data,'add','--sparse','.');git(data,'commit','-qm',message);return {files,revision:git(data,'rev-parse','HEAD')};
}
function fixture(t,values={'assets/data/selected/input.bin':'pinned bytes'}){
 const base=sandbox(t),root=join(base,'app'),data=join(root,'.library-data/repository');init(root);init(data);put(data,'.gitignore','.pando-store/\n.pando-cache/\ngeography/.*\n');
 const {files,revision}=archive(data,values),config={repository:'fixture/PandoLab-library',revision,mounts:['assets/data','geography']};
 put(root,'config/library-data.json',JSON.stringify(config));put(root,'.gitignore','.library-data/\nassets/data/\ngeography/\n');git(root,'add','.');git(root,'commit','-qm','app');return {base,root,data,files,revision,config};
}
function publication(t){const f=fixture(t),remote=join(f.base,'remote.git');git(f.base,'init','--bare','-q',remote);git(f.data,'remote','add','origin',remote);git(f.data,'push','-qu','origin','main');const edits=join(f.data,'geography/.edits/main');put(edits,'development/task/report.md','# original evidence\n');return {...f,remote,edits};}
function request(root,path='test-results/output.txt'){return {roots:[root],requests:[{root,path,action:'delete',reason:'Fixture output can be regenerated'}]};}
const scope=['reports/development/task'];

test('verified runtime release refuses a missing city lifetime before pushing or changing the pin', t=>{
 const manifest='assets/data/places/manifest.json', lifetime='assets/data/places/urban-lifetimes-v1.json';
 const f=fixture(t,{[manifest]:'generated city manifest'}), remote=join(f.base,'remote.git');
 git(f.base,'init','--bare','-q',remote);
 git(f.root,'switch','-qc','work/active');git(f.data,'switch','-qc','work/active');
 git(f.data,'remote','add','origin',remote);git(f.data,'push','-q','origin','work/active');
 prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[manifest]});
 assert.throws(()=>storeLibraryData({root:f.root,push:true,verifyRemoteBytes:true,prefixes:[manifest,lifetime],
  expectedRevision:f.revision,expectedBranch:'work/active',expectedAppBranch:'work/active'}),/Missing release output.*urban-lifetimes/);
 assert.equal(git(f.data,'rev-parse','HEAD'),f.revision);
 assert.equal(git(f.data,'ls-remote','origin','refs/heads/work/active').split(/\s/)[0],f.revision);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,f.revision);
});

test('scoped runtime publication preserves remote reports and private history without publishing unrelated source',t=>{
 const values={'assets/data/selected/input.bin':'old dataset','reports/borders/kept.md':'remote report'},f=fixture(t,{...values,'assets/data/selected/old.json.gz':'superseded'}),remote=join(f.base,'remote.git');
 git(f.base,'init','--bare','-q',remote);git(f.data,'remote','add','origin',remote);git(f.data,'push','-qu','origin','main');
 put(f.data,'tools/private.mjs','unfinished local tool');git(f.data,'add','tools/private.mjs');git(f.data,'commit','-qm','private source history');
 const stored=archive(f.data,{...values,'assets/data/selected/input.bin':'new dataset'},'stored dataset');
 put(f.data,'tools/private.mjs','unsaved unrelated source');
 put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:stored.revision}));
 // Individually selected assets can exceed the Windows command-line limit.
 const prefixes=Array.from({length:1500},(_,i)=>'assets/data/unchanged/geometry-'+i+'.json.gz');
 prefixes.push('assets/data/selected');
 const failedOptions={root:f.root,prefixes,expectedRemote:f.revision,verifyRemote:()=>{throw Error('read-back unavailable');}};
 put(f.data,'assets/data/selected/input.bin','unsaved selected data');
 assert.throws(()=>publishLibraryRuntime(failedOptions),/Preserve library source work/);
 put(f.data,'assets/data/selected/input.bin','new dataset');
 assert.throws(()=>publishLibraryRuntime(failedOptions),/read-back unavailable/);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,stored.revision);
 const expectedRemote=git(f.data,'ls-remote','origin','refs/heads/main').split(/\s/)[0];
 const verifyRemote=({revision,resources})=>{for(const spec of resources){const bytes=execFileSync('git',['--git-dir='+remote,'show',revision+':'+spec.path]);assert.equal(bytes.length,spec.bytes);assert.equal(execFileSync('git',['hash-object','--stdin'],{cwd:f.data,input:bytes,encoding:'utf8'}).trim(),spec.oid);}};
 const published=publishLibraryRuntime({root:f.root,prefixes:['assets/data/selected'],expectedRemote,verifyRemote});
 assert.equal(git(f.data,'ls-remote','origin','refs/heads/main').split(/\s/)[0],published.revision);
 assert.equal(git(f.data,'show',published.revision+':reports/borders/kept.md'),'remote report');
 assert.equal(git(f.data,'ls-tree','--name-only',published.revision,'--','assets/data/selected/old.json.gz'),'');
 assert.equal(git(f.data,'ls-tree','-r','--name-only',published.revision,'--','tools/private.mjs'),'');
 assert.equal(git(f.data,'rev-parse','HEAD^{tree}'),git(f.data,'rev-parse',stored.revision+'^{tree}'));
 assert.equal(read(f.data,'tools/private.mjs'),'unsaved unrelated source');
 git(f.data,'merge-base','--is-ancestor',stored.revision,'HEAD');git(f.data,'merge-base','--is-ancestor',published.revision,'HEAD');
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,published.revision);
 assert.equal(publishLibraryRuntime({root:f.root,prefixes:['assets/data/selected'],expectedRemote:published.revision,verifyRemote}).localReceipt,published.localReceipt);
 assert.throws(()=>publishLibraryRuntime({root:f.root,prefixes:['assets/data/selected'],expectedRemote:f.revision}),/advanced/);
 const other=archive(f.data,{...values,'assets/data/unselected.bin':'private data'},'other runtime');
 put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:other.revision}));
 assert.throws(()=>publishLibraryRuntime({root:f.root,prefixes:['assets/data/selected'],expectedRemote:published.revision}),/Unselected runtime differs/);
});

test('scoped work branch publication advances only the remote work branch',t=>{
 const selected='assets/data/selected/input.bin', kept='assets/data/elsewhere/input.bin';
 const f=fixture(t,{[selected]:'old shape',[kept]:'original other data'});
 const remote=join(f.base,'remote.git');
 git(f.base,'init','--bare','-q',remote);
 git(f.data,'remote','add','origin',remote);
 git(f.data,'push','-q','origin','main');
 git(f.data,'switch','-qc','work/active');
 const localWork=archive(f.data,{[selected]:'private old work',[kept]:'original other data'}).revision;
 git(f.data,'switch','-qc','remote-fixture',f.revision);
 const baseline=archive(f.data,{[selected]:'remote shape',[kept]:'newer unrelated remote data'}).revision;
 git(f.data,'push','-q','origin',baseline+':refs/heads/work/active');
 const candidate=archive(f.data,{[selected]:'replacement shape',[kept]:'newer unrelated remote data'}).revision;
 git(f.data,'switch','-q','main');
 put(f.data,kept,'unsaved authoring data');
 git(f.root,'switch','-qc','work/active');
 put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:baseline}));
 git(f.root,'add','config/library-data.json');
 git(f.root,'commit','-qm','pin remote baseline');

 const options={root:f.root,branch:'work/active',prefixes:[selected],expectedRemote:baseline,sourceRevision:candidate};
 assert.throws(()=>publishLibraryRuntime({...options,verifyRemote:()=>{throw Error('read-back unavailable');}}),/read-back unavailable/);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,baseline);
 const expectedRemote=git(f.data,'ls-remote','origin','refs/heads/work/active').split(/\s/)[0];
 const verified=[];
 const published=publishLibraryRuntime({...options,expectedRemote,verifyRemote:({revision,resources})=>{
  for(const spec of resources){
   const bytes=execFileSync('git',['--git-dir='+remote,'show',revision+':'+spec.path]);
   assert.equal(bytes.length,spec.bytes);
   assert.equal(execFileSync('git',['hash-object','--stdin'],{cwd:f.data,input:bytes,encoding:'utf8'}).trim(),spec.oid);
   verified.push(spec.path);
  }
 }});
 assert.equal(git(f.data,'rev-parse',published.revision+'^'),baseline);
 assert.equal(git(f.data,'show',published.revision+':'+selected),'replacement shape');
 assert.equal(git(f.data,'show',published.revision+':'+kept),'newer unrelated remote data');
 assert.equal(git(f.data,'ls-remote','origin','refs/heads/main').split(/\s/)[0],f.revision);
 assert.equal(git(f.data,'rev-parse','refs/heads/main'),f.revision);
 assert.equal(git(f.data,'rev-parse','refs/heads/work/active'),localWork);
 assert.equal(read(f.data,kept),'unsaved authoring data');
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,published.revision);
 assert.deepEqual(verified.sort(),['archive/index.json',selected]);
 assert.throws(()=>publishLibraryRuntime(options),/advanced/);

 // Simulate a newer legitimate write to the same path whose unchanged assets
 // still match the older candidate. Updating only the expected ref must not
 // authorize replay over that newer value.
 put(f.data,kept,'original other data');
 git(f.data,'switch','-qc','other-remote-fixture',published.revision);
 const newer=archive(f.data,{[selected]:'newer remote shape',[kept]:'newer unrelated remote data'}).revision;
 git(f.data,'push','-q','origin',newer+':refs/heads/work/active');
 git(f.data,'switch','-q','main');
 assert.throws(()=>publishLibraryRuntime({...options,expectedRemote:newer,verifyRemote:()=>{}}),/candidate.*parent/i);
 assert.equal(git(f.data,'ls-remote','origin','refs/heads/work/active').split(/\s/)[0],newer);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,published.revision);
});

test('work edition publication resumes and connects only the Viewer data pin',t=>{
 const path='assets/data/selected/input.bin';
 const f=fixture(t,{[path]:'old map'});
 const dataRemote=join(f.base,'data.git'),viewerRemote=join(f.base,'viewer.git');
 for(const [root,remote] of [[f.data,dataRemote],[f.root,viewerRemote]]){
  git(f.base,'init','--bare','-q',remote);
  git(root,'remote','add','origin',remote);
  git(root,'push','-q','origin','main','main:refs/heads/work/active');
 }
 git(f.data,'switch','-qc','stored-edition');
 const candidate=archive(f.data,{[path]:'reviewed border'}).revision;
 git(f.data,'switch','-q','main');
 git(f.root,'switch','-qc','work/active');
 const viewerBefore=git(f.root,'rev-parse','HEAD');
 put(f.root,'unfinished.txt','keep the staged work');
 git(f.root,'add','unfinished.txt');
 // An unrelated preparation owns both general locks throughout publication.
 const locks=['.library-data/prepare.lock','.git/pando-library.lock'];
 const holder=JSON.stringify({pid:process.pid});
 put(f.root,locks[0],holder);
 put(f.data,locks[1],holder);
 const run={root:f.root,branch:'work/active',prefixes:[path],sourceRevision:candidate,connectViewer:true};
 const remoteHead=root=>git(root,'ls-remote','origin','refs/heads/work/active').split(/\s/)[0];

 assert.throws(()=>publishLibraryRuntime({...run,verifyRemote:()=>{throw Error('readback interrupted');}}),/readback interrupted/);
 const dataPublished=remoteHead(f.data);
 assert.notEqual(dataPublished,f.revision);
 assert.equal(remoteHead(f.root),viewerBefore);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,f.revision);

 const pinBefore=read(f.root,'config/library-data.json');
 assert.throws(()=>publishLibraryRuntime({...run,verifyRemote:()=>{
  put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:candidate}));
 }}),/Viewer connection is incomplete/);
 assert.equal(remoteHead(f.data),dataPublished);
 assert.equal(remoteHead(f.root),viewerBefore);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,candidate);
 put(f.root,'config/library-data.json',pinBefore);

 const verified=[];
 const options={...run,verifyRemote:({revision,resources})=>{
  assert.equal(revision,dataPublished);
  for(const {path,oid,bytes} of resources){
   const stored=execFileSync('git',['--git-dir='+dataRemote,'show',revision+':'+path]);
   assert.equal(stored.length,bytes);
   assert.equal(execFileSync('git',['hash-object','--stdin'],{input:stored,encoding:'utf8'}).trim(),oid);
  }
  verified.push(revision);
 }};
 const result=publishLibraryRuntime(options);
 assert.equal(result.revision,dataPublished);
 assert.equal(result.viewerRevision,remoteHead(f.root));
 assert.equal(result.viewerRevision,git(f.root,'rev-parse','HEAD'));
 assert.equal(git(f.root,'show','--format=','--name-only',result.viewerRevision),'config/library-data.json');
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,dataPublished);
 assert.equal(git(f.root,'diff','--cached','--name-only'),'unfinished.txt');
 assert.equal(read(f.root,'unfinished.txt'),'keep the staged work');
 assert.equal(publishLibraryRuntime(options).viewerRevision,result.viewerRevision);
 assert.equal(read(f.root,locks[0]),holder);
 assert.equal(read(f.data,locks[1]),holder);
 assert.deepEqual(verified,[dataPublished,dataPublished]);
 assert.equal(remoteHead(f.data),dataPublished);
 assert.equal(git(f.root,'ls-remote','origin','refs/heads/main').split(/\s/)[0],viewerBefore);

 // A second publisher finishes while this one is reading back immutable bytes.
 let successor;
 const retained=publishLibraryRuntime({...options,verifyRemote:()=>{
  successor=git(f.data,'commit-tree',dataPublished+'^{tree}','-p',dataPublished,'-m','Later edition');
  git(f.data,'push','-q','origin',successor+':refs/heads/work/active');
  put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:successor}));
  git(f.root,'commit','-qm','Connect later edition','--','config/library-data.json');
  git(f.root,'push','-q','origin','HEAD:refs/heads/work/active');
 }});
 assert.equal(retained.revision,dataPublished);
 assert.equal(retained.viewerRevision,remoteHead(f.root));
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,successor);
 assert.equal(git(f.root,'diff','--cached','--name-only'),'unfinished.txt');
});

test('work edition connects an already published compact review archive',t=>{
 const path='assets/data/selected/input.bin';
 const f=fixture(t,{[path]:'old map'});
 const dataRemote=join(f.base,'data.git'),viewerRemote=join(f.base,'viewer.git');
 for(const [root,remote] of [[f.data,dataRemote],[f.root,viewerRemote]]){
  git(f.base,'init','--bare','-q',remote);
  git(root,'remote','add','origin',remote);
  git(root,'push','-q','origin','main','main:refs/heads/work/active');
 }
 git(f.data,'switch','-qc','review-edition');
 const candidate=archive(f.data,{[path]:'reviewed border'}).revision;
 git(f.data,'push','-q','origin',candidate+':refs/heads/work/active');
 git(f.data,'switch','-q','main');
 git(f.root,'switch','-qc','work/active');
 const verified=[];
 const result=publishLibraryRuntime({root:f.root,branch:'work/active',prefixes:[path],
  expectedRemote:f.revision,sourceRevision:candidate,connectViewer:true,
  verifyRemote:({revision,resources})=>{
   assert.equal(revision,candidate);
   for(const {path,oid,bytes} of resources){
    const stored=execFileSync('git',['--git-dir='+dataRemote,'show',candidate+':'+path]);
    assert.equal(stored.length,bytes);
    assert.equal(execFileSync('git',['hash-object','--stdin'],{input:stored,encoding:'utf8'}).trim(),oid);
    verified.push(path);
   }
  }});
 assert.equal(result.revision,candidate);
 assert.equal(JSON.parse(read(f.root,'config/library-data.json')).revision,candidate);
 assert.deepEqual(verified.sort(),['archive/index.json',path]);
 assert.equal(git(f.root,'show','--format=','--name-only',result.viewerRevision),'config/library-data.json');
});

test('branch preparation changes only verified mounts and preserves the previous private edition',t=>{
 const f=fixture(t),path='assets/data/selected/input.bin';
 git(f.root,'switch','-qc','work/maplibre');
 const prior=prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 withLibraryWrite({root:f.root,prefixes:[path]},()=>put(f.root,path,'unfinished branch bytes'));
 git(f.root,'switch','-q','main');
 const current=prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 assert.equal(read(f.root,path),'pinned bytes');
 assert.equal(read(prior.materialized,path),'unfinished branch bytes');
 assert.notEqual(current.materialized,prior.materialized);
 // An arbitrary directory is never a replaceable mount, even under the cache.
 const unknown=join(f.data,'.pando-cache/materialized/unknown',f.revision,'scopes','a'.repeat(64));
 put(unknown,path,'unowned original');unlinkSync(join(f.root,'assets/data'));
 symlinkSync(join(unknown,'assets/data'),join(f.root,'assets/data'),process.platform==='win32'?'junction':'dir');
 assert.throws(()=>prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]}),/Unknown data mount/);
 assert.equal(read(f.root,path),'unowned original');
});

test('preparation reads the pinned edition across storage relocation and newer checkout data',t=>{
 const f=fixture(t),path='assets/data/selected/input.bin',bytes=Buffer.from('pinned bytes');
 const doc='assets/data/selected/task.md',docBytes=Buffer.from('# finished task');
 put(f.data,doc,docBytes);
 const entry={...f.files[path],stored:'archive/blobs/'+contentHash(bytes)+'.bin'},pinned={files:{[path]:entry,[doc]:{stored:doc,encoding:'identity',sha256:contentHash(docBytes),bytes:docBytes.length}}};
 put(f.data,entry.stored,bytes);put(f.data,'archive/index.json',JSON.stringify(pinned));git(f.data,'add','.');git(f.data,'commit','-qm','pinned archived original');
 const revision=git(f.data,'rev-parse','HEAD');put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision}));
 const relocated={...entry,stored:libraryStoragePath(path,entry)},current={files:{[path]:relocated}};
 put(f.data,relocated.stored,bytes);put(f.data,'archive/index.json',JSON.stringify(current));git(f.data,'add','.');git(f.data,'commit','-qm','relocate identical original');
 const merged=runtimeStoreIndex(pinned,current);assert.deepEqual(merged.files[path],relocated);
 assert.deepEqual(decodeArchiveEntry(f.data,merged.files[path],git(f.data,'rev-parse','HEAD'),{fetch:false}),bytes);
 const newer=archive(f.data,{[path]:'newer bytes'},'newer');assert.deepEqual(runtimeStoreIndex(pinned,newer).files[path],entry);
 assert.equal(prepareLibraryMetadata({root:f.root,fetch:false}).index.files[path].sha256,contentHash(bytes));
 prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:['assets/data/selected']});
 assert.equal(existsSync(join(f.root,doc)),false,'old pinned task Markdown is not materialized');
 assert.equal(read(f.root,path),'pinned bytes');assert.notEqual(git(f.data,'rev-parse','HEAD'),revision);
});

// Use the same release descriptor and pack transport as runtime preparation.
function runtimeFixture(t){
 const f=fixture(t),transport=new Map(),execute=childProcess.execFileSync;
 childProcess.execFileSync=(file,args,...options)=>{
  if(file==='curl'){
   const url=new URL(args.at(-1)),key=url.pathname.split('/').slice(-2).join('/');
   if(!transport.has(key))throw Error('Missing fixture asset '+key);
   return transport.get(key);
  }
  if(file==='gh')throw Error('Unexpected remote request');
  return execute(file,args,...options);
 };
 syncBuiltinESMExports();
 t.after(()=>{childProcess.execFileSync=execute;syncBuiltinESMExports();});
 function release(files,missing=false){
  const data=new Map();
  for(const [path,entry] of Object.entries(files)){
   const bytes=missing?Buffer.from('x'):readFileSync(join(f.data,path));
   data.set(entry.stored,bytes);if(!missing)publishContent(f.data,bytes);
  }
  const {revision,packed,batches}=planEdition({revision:'1'.repeat(40)},{files},data);
  put(f.data,'.pando-cache/editions/'+revision+'.gz',packed);
  transport.set('library-data-'+revision+'/edition.json.gz',packed);
  if(!missing)for(const [key,value] of batches)transport.set('library-data-'+revision+'/'+key,value);
  return {revision,files};
 }
 const gitRevision=f.revision;
 f.revision=release(f.files).revision;
 f.config={...f.config,revision:f.revision,repository:'kimjeon-il/PandoLab-Data'};
 put(f.root,'config/library-data.json',JSON.stringify(f.config));
 git(f.root,'add','config/library-data.json');git(f.root,'commit','-qm','pin fixture release');
 return {...f,gitRevision,release,advance:(values,message)=>release(archive(f.data,values,message).files)};
}
test('preparation preserves unfinished working bytes when the pin advances',t=>{
 const f=runtimeFixture(t),path='assets/data/selected/input.bin';prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});withLibraryWrite({root:f.root,prefixes:[path]},()=>put(f.root,path,'unfinished private bytes'));
 const next=f.advance({[path]:'new baseline'},'advance');put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:next.revision}));prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 assert.equal(read(f.root,path),'unfinished private bytes');assert.equal(git(f.data,'show',`${f.gitRevision}:${path}`),'pinned bytes');
 const retired=join(f.data,'.pando-cache/materialized/main/retired'),privatePath='assets/data/selected/private.bin',original=f.advance({[privatePath]:'published private bytes'},'publish former private output');
 const record={schema:'pando-shared-runtime-v1',files:{[privatePath]:{storage:'private',bytes:23,sha256:contentHash(Buffer.from('published private bytes'))}}};
 put(retired,privatePath,'published private bytes');put(retired,'.cache-owner.json',JSON.stringify(record));
 assert.throws(()=>removeRuntimeView(f.data,retired,record),/private/i);
 const archivedFiles={[privatePath]:{revision:original.revision,entry:original.files[privatePath]}};
 put(retired,privatePath,'unfinished private work');assert.throws(()=>removeRuntimeView(f.data,retired,record,{archivedFiles}),/changed|archive/i);
 put(retired,privatePath,'published private bytes');
 const originalRead=fs.readFileSync;
 fs.readFileSync=(target,...args)=>{const bytes=originalRead(target,...args);if(target===join(retired,privatePath))put(retired,privatePath,'concurrent private work');return bytes;};syncBuiltinESMExports();
 try{assert.throws(()=>removeRuntimeView(f.data,retired,record,{archivedFiles}),/changed/i);}
 finally{fs.readFileSync=originalRead;syncBuiltinESMExports();}
 assert.equal(read(retired,privatePath),'concurrent private work');
 put(retired,privatePath,'published private bytes');removeRuntimeView(f.data,retired,record,{archivedFiles});
 assert.equal(existsSync(retired),false);assert.equal(decodeArchiveEntry(f.data,original.files[privatePath],original.revision).toString(),'published private bytes');
 const sharedPath='assets/data/selected/shared.bin',blob=publishContent(f.data,Buffer.from('shared generated bytes'));
 put(retired,privatePath,'unfinished work');linkContent(f.data,blob.sha256,join(retired,sharedPath));
 const mixed={schema:'pando-shared-runtime-v1',files:{[privatePath]:{storage:'private',bytes:15,sha256:contentHash(Buffer.from('unfinished work'))},[sharedPath]:{storage:'shared',bytes:22,sha256:blob.sha256}}};
 put(retired,'.cache-owner.json',JSON.stringify(mixed));put(retired,'.complete','done');
 assert.throws(()=>removeRuntimeView(f.data,retired,mixed,{preservePrivate:true,archivedFiles}),/archive.*mismatch/i);
 assert.equal(read(retired,privatePath),'unfinished work');assert.equal(existsSync(join(retired,sharedPath)),true);
 removeRuntimeView(f.data,retired,mixed,{preservePrivate:true});
 assert.equal(read(retired,privatePath),'unfinished work');assert.equal(existsSync(join(retired,sharedPath)),false);assert.equal(existsSync(join(retired,'.complete')),false);
 assert.deepEqual(Object.keys(JSON.parse(read(retired,'.cache-owner.json')).files),[privatePath]);
 const unavailablePath='assets/data/selected/unavailable.bin',missingEntry={stored:'archive/blobs/not-present.bin',encoding:'identity',bytes:1,sha256:contentHash(Buffer.from('x'))};
 const latest=JSON.parse(read(f.data,'archive/index.json'));latest.files[unavailablePath]=missingEntry;put(f.data,'archive/index.json',JSON.stringify(latest));git(f.data,'add','archive/index.json');git(f.data,'commit','-qm','metadata-only historical original');
 const unavailable=f.release({[unavailablePath]:missingEntry},true),scopeId='a'.repeat(64),oldView=join(f.data,'.pando-cache/materialized/main',unavailable.revision,'scopes',scopeId);
 put(oldView,unavailablePath,'x');put(oldView,'.cache-owner.json',JSON.stringify({schema:'pando-shared-runtime-v1',owner:'main',revision:unavailable.revision,preparation:{scopeId},files:{[unavailablePath]:{storage:'private',bytes:1,sha256:missingEntry.sha256}}}));
 const prepared=prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 assert.equal(read(f.root,path),'unfinished private bytes');assert.equal(read(oldView,unavailablePath),'x');
 assert.equal(prepared.cacheRetirement.status,'partial');assert.ok(prepared.cacheRetirement.skipped.some(item=>item.directory===oldView&&item.reason==='historical-original-not-locally-recoverable'));
});

test('cache retirement requires an intact independent private archive scope',async t=>{
 const {retireLibraryRuntimeCaches}=await import('../../tools/data/library-runtime.mjs');
 const f=runtimeFixture(t),path='assets/data/selected/input.bin';
 const live=prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 const {owner,schema}=JSON.parse(read(live.materialized,'.cache-owner.json'));
 const revision='a'.repeat(40),base=join(f.data,'.pando-cache/materialized',owner,revision,'scopes');
 const source='b'.repeat(64),copy='c'.repeat(64);
 const files={[path]:{storage:'private',bytes:5,sha256:contentHash(Buffer.from('draft'))}};
 for(const scopeId of [source,copy]){
  const preparation={scopeId,...(scopeId===copy?{archiveScopeId:source}:{})};
  put(join(base,scopeId),'.cache-owner.json',JSON.stringify({owner,schema,revision,preparation,files}));
  put(join(base,scopeId),path,scopeId===copy?'draft':'newer');
 }
 retireLibraryRuntimeCaches({root:f.root});
 assert.equal(read(join(base,copy),path),'draft');
 put(join(base,source),path,'draft');
 retireLibraryRuntimeCaches({root:f.root});
 assert.equal(existsSync(join(base,copy)),false);
 assert.equal(read(join(base,source),path),'draft');
});
test('cache retirement crosses revisions only after pins and writer leases release published originals',t=>{
 const f=runtimeFixture(t),path='assets/data/selected/input.bin',oldHash=f.files[path].sha256;
 const old=prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 const staleLease=join(f.root,'.library-data/runtime-leases/verification-2147483647.json');
 put(f.root,'.library-data/runtime-leases/verification-2147483647.json',JSON.stringify({pid:2147483647,root:f.root,product:'verification',materialized:[]}));
 withLibraryWrite({root:f.root,prefixes:[path]},()=>put(f.root,path,'published output'));
 const oldAppHead=git(f.root,'rev-parse','HEAD');git(f.root,'branch','work/places');
 const published=f.advance({[path]:'published output'},'published data edition');
 put(f.root,'config/library-data.json',JSON.stringify({...f.config,revision:published.revision}));git(f.root,'add','config/library-data.json');git(f.root,'commit','-qm','pin published data');
 archive(f.data,{[path]:'independent tool checkout bytes'},'independent source HEAD');
 prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 assert.equal(existsSync(staleLease),false,'terminated runtime lease is reclaimed');
 assert.ok(existsSync(old.materialized),'another branch pin preserves its edition');
 const lease=join(f.data,'.pando-store/leases/fixture.json');put(f.data,'.pando-store/leases/fixture.json',JSON.stringify({pid:process.pid,view:old.materialized,prefixes:[path]}));
 git(f.root,'branch','-d','work/places');
 prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});assert.ok(existsSync(old.materialized),'an active writer preserves its edition');
 unlinkSync(lease);
 unlinkSync(join(old.materialized,path));
 prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 assert.ok(existsSync(join(old.materialized,'.cache-owner.json')),'missing bytes without retirement intent are not a deletion');
 const unhydrated=JSON.parse(read(old.materialized,'.cache-owner.json'));
 const forged={...unhydrated,retirement:{schema:'pando-runtime-retirement-v1',ownerSha256:contentHash(Buffer.from(JSON.stringify(unhydrated)))}};
 assert.throws(()=>removeRuntimeView(f.data,old.materialized,forged,{archivedFiles:{[path]:{revision:published.revision,entry:published.files[path]}}}),/unhydrated.*intent/i,'only the persisted intent authorizes a retry');
 put(old.materialized,path,'published output');
 const originalRead=fs.readFileSync,reader='runtime-leases/verification-'+process.pid+'.json';let injectedReader=false;
 fs.readFileSync=(target,...args)=>{const bytes=originalRead(target,...args);if(target===join(old.materialized,path)&&!injectedReader){injectedReader=true;put(f.root,'.library-data/'+reader,JSON.stringify({pid:process.pid,materialized:[old.materialized]}));}return bytes;};syncBuiltinESMExports();
 try{prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});}
 finally{fs.readFileSync=originalRead;syncBuiltinESMExports();}
 assert.ok(injectedReader);assert.ok(existsSync(old.materialized),'a reader starting during inspection preserves its view');
 assert.ok(existsSync(join(f.data,'.pando-store/blobs',oldHash)),'a new reader also preserves its baseline blob');
 unlinkSync(join(f.root,'.library-data',reader));
 let injectedRef=false;
 fs.readFileSync=(target,...args)=>{const bytes=originalRead(target,...args);if(target===join(old.materialized,path)&&!injectedRef){injectedRef=true;git(f.root,'branch','work/gis',oldAppHead);}return bytes;};syncBuiltinESMExports();
 try{prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});}
 finally{fs.readFileSync=originalRead;syncBuiltinESMExports();}
 assert.ok(injectedRef);assert.ok(existsSync(old.materialized),'a newly pinned branch preserves the view before retirement starts');
 git(f.root,'branch','-d','work/gis');
 const oldRecord=JSON.parse(read(old.materialized,'.cache-owner.json'));
 assert.throws(()=>removeRuntimeView(f.data,old.materialized,oldRecord,{archivedFiles:{[path]:{revision:published.revision,entry:published.files[path]}},beforeFinalRemoval:()=>{throw Error('interrupted retirement');}}),/interrupted retirement/);
 assert.equal(existsSync(join(old.materialized,path)),false);
 assert.ok(JSON.parse(read(old.materialized,'.cache-owner.json')).retirement,'interruption retains the retirement intent and original identities');
 prepareLibraryData({root:f.root,fetch:false,purpose:'gis',prefixes:[path]});
 assert.equal(existsSync(old.materialized),false,'the prior revision is reclaimed after its consumers finish');
 assert.equal(existsSync(join(f.data,'.pando-cache/materialized/main',f.revision)),false,'empty revision containers are retired too');
 assert.equal(read(f.root,path),'published output');assert.equal(git(f.data,'show','HEAD:'+path),'independent tool checkout bytes');
 assert.equal(existsSync(join(f.data,'.pando-store/blobs',oldHash)),false,'the last retired baseline reference does not leak a blob');
 assert.equal(decodeArchiveEntry(f.data,f.files[path],f.revision,{fetch:false}).toString(),'pinned bytes');
});

test('retired app outputs cannot return through broad report publication or hydration',t=>{
 const f=fixture(t),path='development/native/web-shell/release-lint.log';
 put(f.data,'geography/.edits/main/'+path,'old run');
 assert.throws(()=>publishLibraryReports({root:f.root,prefixes:['reports/development/native']}),/Retired application/);
 assert.throws(()=>hydrateReports({root:f.root,path,access:'write'}),/Retired application/);
 assert.equal(read(f.data,'geography/.edits/main/'+path),'old run');
});

test('cleanup preserves protected source even inside a generated directory',t=>{
 const root=sandbox(t),path='test-results/output.txt';put(root,path,'unfinished source');assert.throws(()=>previewGeneratedCleanup({...request(root),protectedPaths:[join(root,path)]}),/protected/i);assert.equal(read(root,path),'unfinished source');
 const bytes=Buffer.from('shared immutable original'),blob=publishContent(root,bytes),view=join(root,'reports/shared.md');
 linkContent(root,blob.sha256,view);
 const before=lstatSync(blob.path),originalChmod=fs.chmodSync;
 assert.equal(before.nlink,2);
 assert.throws(()=>removeUnlinkedContentBlob(root,blob.sha256),/consumer/);
 fs.chmodSync=(target,...args)=>{
  if(existsSync(target)){
   const current=lstatSync(target);
   assert.ok(current.dev!==before.dev||current.ino!==before.ino,'deleting a view must never chmod the shared original inode');
  }
  return originalChmod(target,...args);
 };
 syncBuiltinESMExports();
 try { removeContentLink(root,view); }
 finally { fs.chmodSync=originalChmod;syncBuiltinESMExports(); }
 assert.equal(existsSync(view),false);
 assert.deepEqual(readFileSync(blob.path),bytes);
 assert.equal(lstatSync(blob.path).mode,before.mode);
 assert.equal(lstatSync(blob.path).nlink,1);
 assert.equal(existsSync(join(root,'.pando-store/.permission-restore.json')),false);
 assert.deepEqual(readdirSync(join(root,'reports')),[],'the capability probe leaves no temporary files');
 assert.equal(removeUnlinkedContentBlob(root,blob.sha256),true);
 assert.equal(existsSync(blob.path),false);
 const unowned=join(root,'.pando-cache/materialized/main/unowned'),logical='assets/input.bin',original='unarchived original';
 const record={schema:'pando-shared-runtime-v1',files:{[logical]:{storage:'shared',bytes:original.length,sha256:contentHash(Buffer.from(original))}}};
 put(unowned,logical,original);put(unowned,'.cache-owner.json',JSON.stringify(record));
 assert.throws(()=>removeRuntimeView(root,unowned,record),/unproven shared original/i);
 assert.equal(read(unowned,logical),original,'a shared label alone cannot authorize deletion');
});

test('cleanup rejects escaping targets without deleting outside bytes',t=>{
 const base=sandbox(t),root=join(base,'app');mkdirSync(root);put(base,'outside.txt','original outside bytes');assert.throws(()=>previewGeneratedCleanup(request(root,'../outside.txt')),/escap/i);assert.equal(read(base,'outside.txt'),'original outside bytes');
});

test('cleanup retires an archived duplicate only while its independent local original survives',t=>{
 const base=sandbox(t),root=join(base,'library'),keeperRoot=join(base,'toolkit');
 const path='geography/global/technical/.private/worktree-storage/generated/map-pdf/tool.exe',original='build-native/map-pdf/tool.exe';
 put(root,path,'current executable');put(keeperRoot,original,'current executable');
 const options={roots:[root],duplicateRoots:[keeperRoot],compilerScopes:[{root,kind:'archived-duplicate'}],requests:[{root,path,action:'delete',reason:'Separate retired copy of the current local executable',duplicateOf:original,duplicateRoot:keeperRoot}]};
 assert.throws(()=>shareContentFile(root,join(root,path)),/Private source/);
 assert.deepEqual(contentFiles(root,{excludePrivate:true}),[]);
 const manifest=previewGeneratedCleanup(options);
 put(keeperRoot,original,'changed original');
 assert.throws(()=>applyGeneratedCleanup({...options,manifest}),/duplicate source changed/i);
 assert.equal(read(root,path),'current executable');
 put(keeperRoot,original,'current executable');
 const fresh=previewGeneratedCleanup(options);
 unlinkSync(join(keeperRoot,original));
 assert.throws(()=>applyGeneratedCleanup({...options,manifest:fresh}));
 put(keeperRoot,original,'current executable');
 assert.throws(()=>previewGeneratedCleanup({...options,duplicateRoots:[]}),/duplicate.*scope/i);
 assert.throws(()=>previewGeneratedCleanup({...options,requests:[{...options.requests[0],duplicateOf:'../outside.exe'}]}),/escap/i);
 assert.throws(()=>previewGeneratedCleanup({...options,requests:[{...options.requests[0],duplicateOf:path,duplicateRoot:root} ],duplicateRoots:[root]}),/duplicate/i);
 const final=previewGeneratedCleanup(options),journal=join(root,'cleanup.pending.json');
 assert.throws(()=>applyGeneratedCleanup({...options,manifest:final,journal,afterRemoved:()=>{throw Error('interrupted');}}),/interrupted/);
 applyGeneratedCleanup({...options,manifest:final,journal});
 assert.equal(existsSync(join(root,path)),false);assert.equal(read(keeperRoot,original),'current executable');assert.equal(existsSync(journal),false);
});

test('cleanup preserves a junction and its target contents',t=>{
 const base=sandbox(t),root=join(base,'app'),target=join(base,'originals');mkdirSync(root);put(target,'original.txt','unique original');mkdirSync(join(root,'test-results'));const link=join(root,'test-results/linked');symlinkSync(target,link,process.platform==='win32'?'junction':'dir');
 assert.throws(()=>previewGeneratedCleanup(request(root,'test-results/linked/original.txt')),/linked|preserv/i);assert.equal(lstatSync(link).isSymbolicLink(),true);assert.equal(read(target,'original.txt'),'unique original');
});

test('cleanup rechecks active consumers before applying a previously idle plan',t=>{
 const root=sandbox(t);put(root,'test-results/output.txt','disposable cache');const manifest=previewGeneratedCleanup(request(root));assert.throws(()=>applyGeneratedCleanup({roots:[root],manifest,consumers:[{ProcessId:process.pid,Name:'node.exe',CommandLine:`node ${root}/server.mjs`}]}),/active consumer/i);assert.equal(read(root,'test-results/output.txt'),'disposable cache');
});

test('publication enforces another writer lock and preserves original bytes',t=>{
 const f=publication(t),lock=join(f.data,'.git/pando-library.lock');writeFileSync(lock,'another writer');assert.throws(()=>publishLibraryReports({root:f.root,prefixes:scope}),/running/i);assert.equal(readFileSync(lock,'utf8'),'another writer');assert.equal(read(f.edits,'development/task/report.md'),'# original evidence\n');assert.equal(git(f.remote,'rev-parse','main'),f.revision);
});

test('injected installation failure preserves the active snapshot and original bytes',t=>{
 const root=sandbox(t),cacheRoot=join(root,'cache'),settings={cacheRoot};
 put(root,'original.txt','untouched original');
 const baseline={sourceSha256:'d'.repeat(64),sourceCommit:'b'.repeat(40),dataCommit:'c'.repeat(40),assets:new Map([['assets/first.bin',{bytes:Buffer.from('good first')}],['assets/second.bin',{bytes:Buffer.from('good second')}]])};
 const active=installFrontendSnapshot({root,snapshot:baseline,settings});
 const pointerPath=join(root,'.library-data/frontend-artifacts.json'),pointerBefore=readFileSync(pointerPath);
 const manifestBefore=readFileSync(join(active,'frontend-manifest.json'));
 assert.equal(JSON.parse(pointerBefore).common.directory,active);
 const replacement={...baseline,sourceSha256:'a'.repeat(64),assets:new Map([['assets/first.bin',{bytes:Buffer.from('new first')}],['assets/second.bin',{bytes:Buffer.from('new second')}]])};
 let copied=0;
 assert.throws(()=>installFrontendSnapshot({root,snapshot:replacement,settings,afterFile:file=>{
  copied++;
  assert.equal(read(join(cacheRoot,'frontend',replacement.sourceSha256+'.pending'),file.path),'new first');
  throw Error('injected mid-install failure');
 }}),/injected/);
 assert.equal(copied,1,'failure occurs after the first replacement file is installed');
 assert.equal(read(root,'original.txt'),'untouched original');
 assert.deepEqual(readFileSync(pointerPath),pointerBefore,'the active snapshot reference remains byte-for-byte intact');
 assert.deepEqual(readFileSync(join(active,'frontend-manifest.json')),manifestBefore);
 assert.equal(read(active,'assets/first.bin'),'good first');
 assert.equal(read(active,'assets/second.bin'),'good second');
 assert.equal(existsSync(join(cacheRoot,'frontend',replacement.sourceSha256)),false);
 assert.equal(existsSync(join(cacheRoot,'frontend',replacement.sourceSha256+'.pending/assets/second.bin')),false);
 assert.ok(existsSync(join(cacheRoot,'frontend-install.pending.json')));
});
test('publication refuses diverged remote history rather than overwriting it',t=>{
 const f=publication(t),peer=join(f.base,'peer');git(f.base,'clone','-q','-b','main',f.remote,peer);git(peer,'config','user.name','Peer');git(peer,'config','user.email','peer@example.invalid');put(peer,'remote.txt','new remote original');git(peer,'add','.');git(peer,'commit','-qm','remote change');git(peer,'push','-q','origin','main');const remoteHead=git(f.remote,'rev-parse','main');put(f.data,'local.txt','unfinished local original');git(f.data,'add','.');git(f.data,'commit','-qm','local change');
 assert.throws(()=>publishLibraryReports({root:f.root,prefixes:scope}),/diverged|preserv/i);assert.equal(git(f.remote,'rev-parse','main'),remoteHead);assert.equal(git(f.remote,'show','main:remote.txt'),'new remote original');assert.equal(read(f.data,'local.txt'),'unfinished local original');
});

test('scoped report publication keeps local and remote history independent',t=>{
 const f=publication(t),path='reports/development/task/report.md';
 const remote=archive(f.data,{'assets/data/selected/input.bin':'remote runtime'},'remote runtime');
 git(f.data,'push','-q','origin','main');
 put(f.data,'private.txt','local commit');git(f.data,'add','private.txt');git(f.data,'commit','-qm','local commit');
 put(f.data,'private.txt','in-progress bytes');
 const local=git(f.data,'rev-parse','HEAD'),pin=read(f.root,'config/library-data.json');
 assert.throws(()=>publishLibraryReports({root:f.root,prefixes:scope,expectedRemote:f.revision}),/current remote main/);
 const result=publishLibraryReports({root:f.root,prefixes:scope,expectedRemote:remote.revision});
 assert.equal(result.files,1);
 assert.equal(git(f.remote,'rev-parse','main^'),remote.revision);
 assert.equal(git(f.remote,'show','main:'+path),'# original evidence');
 assert.equal(git(f.remote,'show','main:assets/data/selected/input.bin'),'remote runtime');
 assert.equal(git(f.remote,'ls-tree','main','--','private.txt'),'');
 assert.equal(git(f.data,'rev-parse','HEAD'),local);
 assert.equal(read(f.data,'private.txt'),'in-progress bytes');
 assert.equal(read(f.root,'config/library-data.json'),pin);
 assert.equal(git(f.data,'show','refs/pando/reports/main:'+path),'# original evidence');
 assert.equal(checkLibraryReports({root:f.root,prefixes:scope}).revision,result.revision);
});

test('owner draft compaction keeps selected evidence independently readable and rejects stale or shared removals',()=>{
 const parent={revision:'1'.repeat(40),index:{files:{}}}, id='2'.repeat(40);
 const root='reports/development/storage/recovery/', kept=root+'objects/original.bin', superseded='reports/history/selected.json';
 const retired=root+'objects/obsolete.bin', manifest=root+'manifest.json';
 const source={path:'assets/data/territorial-entities/source/geometry',resources:[{file:'objects/original.bin'}]};
 const generated={path:'assets/data/builtin-world/generated/v1/index.json',resources:[{file:'objects/obsolete.bin'}]};
 const bodies=new Map([[kept,Buffer.from('retained evidence')],[retired,Buffer.from('ended')],[superseded,Buffer.from('published')],
   [manifest,Buffer.from(JSON.stringify({entries:[source,generated]}))]]);
 const files=Object.fromEntries([...bodies].map(([key,body])=>[key,{stored:key,bytes:body.length,sha256:contentHash(body),encoding:'identity'}]));
 const original=planEdition(parent,{files},bodies);
 const draft={draft:true,revision:id,parent:parent.revision,base:parent.revision,locations:original.locations,index:{files},decode:e=>bodies.get(e.stored)};
 const published={revision:'3'.repeat(40),index:{files:{[superseded]:files[superseded]}},decode:draft.decode};
 const registry={owners:{active:{revision:parent.revision,overrides:{[kept]:id,[retired]:id,[manifest]:id,[superseded]:published.revision}}}};
 const args={draft,parent,registry,owner:'active',published,remove:new Map([[retired,files[retired].sha256]])};
 const {plan,next}=planReportDraftCompaction(args);
 const e=plan.locations[kept];
 assert.deepEqual([...plan.batches.get(e.object).subarray(e.offset,e.offset+e.length)],[...bodies.get(kept)]);
 assert.deepEqual(next.owners.active.overrides,{[kept]:plan.revision,[manifest]:plan.revision,[superseded]:published.revision});
 const expected=Buffer.from(JSON.stringify({entries:[source]},null,2)+'\n');
 assert.equal(plan.locations[manifest].sha256,contentHash(expected));
 assert.throws(()=>planReportDraftCompaction({...args,remove:new Map([[kept,files[kept].sha256]])}),/original recovery/);
 assert.equal(registry.owners.active.overrides[retired],id);
 assert.throws(()=>planReportDraftCompaction({...args,remove:new Map([[retired,'stale']])}),/another original/);
 assert.throws(()=>planReportDraftCompaction({...args,published:{...published,decode:()=>Buffer.from('corrupt')}}),/Unverified/);
 assert.throws(()=>planReportDraftCompaction({...args,registry:{owners:{...registry.owners,second:registry.owners.active}}}),/Another selection/);
 const replacement={...draft,revision:plan.revision,decode:()=>Buffer.from('broken')};
 assert.throws(()=>switchReportDraft({registry,next,previous:draft,replacement,owner:'active'}),/readback failed/);
});

test('remote report changes retain independent locations and exclude removed originals',async()=>{
 const {planEdition}=await import('../../tools/data/library-editions.mjs');
 const first='reports/development/task/report.md',other='reports/borders/history/kept.bin';
 const prior={revision:'a'.repeat(40),base:'b'.repeat(40),locations:{[first]:{object:'1'.repeat(64)},[other]:{object:'2'.repeat(64)}}};
 const files={[other]:{stored:other,encoding:'identity',bytes:1,sha256:contentHash(Buffer.from('x'))}};
 const {packed,batches}=planEdition(prior,{files},new Map());
 const {gunzipSync}=await import('node:zlib');
 const result=JSON.parse(gunzipSync(packed));
 assert.equal(result.locations[first],undefined);
 assert.equal(result.locations[other].edition,prior.revision);
 assert.equal(result.base,prior.base);
 assert.equal(batches.size,0);
 assert.throws(()=>planEdition(prior,{files},new Map([[first,Buffer.from('unselected')]])),/Unreferenced/);
});

test('storing a hydrated report does not delete another unhydrated archive original',t=>{
 const selected='reports/development/task/selected.md',missing='reports/development/task/unhydrated.md',f=fixture(t,{[selected]:'before',[missing]:'preserve unhydrated'});const working=hydrateReports({root:f.root,path:selected.slice(8),access:'write'});writeFileSync(working,'after');assert.equal(existsSync(join(f.root,'reports/development/task/unhydrated.md')),false);storeLibraryData({root:f.root,prefixes:scope});const index=JSON.parse(git(f.data,'show','HEAD:archive/index.json'));assert.deepEqual(index.files[missing],f.files[missing]);assert.equal(git(f.data,'show',`HEAD:${missing}`),'preserve unhydrated');assert.equal(index.files[selected].sha256,contentHash(Buffer.from('after')));
});

test('remote byte verification failure cannot be reported as completed archival',t=>{
 const f=publication(t);publishLibraryReports({root:f.root,prefixes:scope});const corrupt=execFileSync('git',['hash-object','-w','--stdin'],{cwd:f.data,input:'corrupt remote body',encoding:'utf8'}).trim();git(f.data,'update-index','--cacheinfo','100644,'+corrupt+',reports/development/task/report.md');git(f.data,'commit','-qm','out of band corruption');git(f.data,'push','-q','origin','main');assert.throws(()=>checkLibraryReports({root:f.root,prefixes:scope}),/corrupt|mismatch|content|original/i);assert.equal(read(f.edits,'development/task/report.md'),'# original evidence\n');assert.equal(git(f.remote,'show','main:reports/development/task/report.md'),'corrupt remote body');
});

test('Viewer closure rejects missing payloads and private report dependencies',()=>{
 const manifest='assets/data/world/current.json',places='assets/data/places/catalog.json';
 const retiredRoles=['canonicalCountryPacket','canonicalMesh','labelAnchors','preparedCountryScene'];
 const retired=retiredRoles.map(role=>'assets/data/world/objects/'+role+'.bin');
 const retiredBoundary='assets/data/world/objects/old-boundary.bin',payload='assets/data/places/current.bin';
 const privateReport='reports/development/private.md';
 const roles=['world','territorial','lakes','places','placeLifetimes','physicalLand','preparedMeshes'];
 const resources=Object.fromEntries(roles.map(role=>[role,{catalog:role==='places'?places:manifest}]));
 const projectManifest={format:'pandolab-map-project-manifest',schemaVersion:1,projectId:'fixture',name:'Fixture map',documentFormat:'pandolab-project-state',resources};
 const readManifest=path=>path===places?{shards:{current:{url:'current.bin'}}}:
  {assets:Object.fromEntries(retiredRoles.map((role,index)=>[role,{url:retired[index]}])),
   compatibility:{sharedBoundaries:{canonical:retiredBoundary}},source:{url:privateReport}};
 assert.throws(()=>collectRuntimeDataAssets({availablePaths:[],readManifest}),/project/i);
 assert.throws(()=>collectRuntimeDataAssets({projectManifest,availablePaths:[manifest,places],readManifest}),/missing.*current[.]bin/i);
 assert.throws(()=>collectRuntimeDataAssets({projectManifest,availablePaths:[manifest,places,privateReport],entryPaths:[privateReport],readManifest}),/invalid/i);
 for(const extra of [[],[...retired,retiredBoundary]]) {
  const selected=collectRuntimeDataAssets({projectManifest,availablePaths:[manifest,places,payload,privateReport,...extra],readManifest});
  assert.deepEqual([...selected].sort(),[manifest,places,payload].sort());
 }
});

test('failed and blocked checks stop execution before any publication action',async t=>{
 const {executeChecks}=await import('../../scripts/run-application-checks.mjs');const root=sandbox(t),published=join(root,'published.txt'),catalog={groups:[{id:'verify',argv:['node','verify.mjs']},{id:'publish',argv:['node','publish.mjs']}]};let calls=[];
 assert.throws(()=>executeChecks({groups:['verify','publish'],allowWholeGroup:true,root,catalog,run:argv=>{calls.push(argv);if(calls.length===1)return {status:1};writeFileSync(published,'wrong');return {status:0};}}),/fail|exit|status/i);assert.equal(calls.length,1);assert.equal(existsSync(published),false);calls=[];
 assert.throws(()=>executeChecks({groups:['verify','publish'],allowWholeGroup:true,root,catalog,run:argv=>{calls.push(argv);return {status:null,error:Error('blocked execution')};}}),/fail|block|status|exit/i);assert.equal(calls.length,1);assert.equal(existsSync(published),false);
});
test('application checks select only registered files and scenarios', async () => {
 const {executeChecks}=await import('../../scripts/run-application-checks.mjs');
 const catalog={groups:[{id:'node',argv:['node','--test','tests/a.test.mjs','tests/b.test.mjs']},{id:'browser',argv:['node','playwright.js','test','tests/viewer.spec.mjs']}]};
 const calls=[];
 const listing=count=>JSON.stringify({suites:[{specs:[{tests:Array.from({length:count},()=>({}))}]}]});
 const run=argv=>{
  calls.push(argv);
  return {status:0,...(argv.includes('--list')?{stdout:listing(argv.includes('--grep')?1:2)}:{})};
 };
 executeChecks({groups:['node'],catalog,run,files:['tests/b.test.mjs'],testNamePattern:'chosen'});
 assert.match(calls[0][2],/^--test-reporter=.*nonempty-node-reporter\.mjs$/);
 assert.deepEqual(calls[0].slice(1).filter(arg=>!arg.startsWith('--test-reporter=')),['--test','--test-name-pattern=chosen','tests/b.test.mjs']);
 calls.length=0;
 executeChecks({groups:['browser'],catalog,run,files:['tests/viewer.spec.mjs'],testNamePattern:'touch'});
 assert.equal(calls.length,3);
 assert.deepEqual(calls.at(-1).slice(1),['playwright.js','test','tests/viewer.spec.mjs','--grep','touch']);
 assert.throws(()=>executeChecks({groups:['node'],catalog,run,files:['tests/not-registered.mjs']}),/registered/i);
 assert.throws(()=>executeChecks({catalog,run}),/explicit/i);
 const {selectChecks}=await import('../../scripts/run-application-checks.mjs');
 const lintCatalog={groups:[...catalog.groups,{id:'lint',argv:['node','eslint.js','src','tests']}]};
 const scoped=selectChecks({groups:['node','lint'],catalog:lintCatalog,files:['src/map/input.js']});
 assert.deepEqual(scoped.map(row=>[row.id,...row.argv.slice(1)]),[['lint','eslint.js','--','src/map/input.js']]);
 for(const file of ['src/../private.js','src/**/*.js','src/-config.js','other.js','src/native/engine.cpp']){
  assert.throws(()=>selectChecks({groups:['lint'],catalog:lintCatalog,files:[file]}),/registered/i);
 }
 assert.throws(()=>selectChecks({groups:['lint'],catalog:lintCatalog,testNamePattern:'anything'}),/scenario/i);
 // Both the planner and executor reject broad scopes before starting a process.
 const denied=[
  {groups:['node']},
  {groups:['node'],testNamePattern:'chosen'},
  {groups:['node'],files:['tests/a.test.mjs','tests/b.test.mjs']},
  {groups:['node'],files:['tests/a.test.mjs','tests/b.test.mjs'],testNamePattern:'chosen'},
  {groups:['browser'],files:['tests/viewer.spec.mjs']},
  {groups:['lint']},
 ];
 for(const scope of denied){
  assert.throws(()=>executeChecks({...scope,catalog:lintCatalog,run:()=>assert.fail('unapproved check started')}),/allow-whole-group/);
 }
 assert.throws(()=>selectChecks({groups:['node'],catalog,testNamePattern:' '}),/nonempty/);
 assert.throws(()=>selectChecks({groups:['node'],catalog,allowWholeGroup:'true'}),/approval/);
 assert.deepEqual(selectChecks({groups:['node'],catalog,allowWholeGroup:true})[0].argv.slice(1).filter(arg=>!arg.startsWith('--test-reporter=')),
  ['--test','tests/a.test.mjs','tests/b.test.mjs']);
 assert.deepEqual(selectChecks({groups:['browser'],catalog,testNamePattern:'touch'})[0].argv.slice(1),
  ['playwright.js','test','tests/viewer.spec.mjs','--grep','touch']);
 for(const pattern of ['.*','^','a|','[\s\S]*','/./','(?:chosen)?']){
  assert.throws(()=>selectChecks({groups:['node'],catalog,files:['tests/b.test.mjs'],testNamePattern:pattern}),/allow-whole-group/);
  assert.throws(()=>selectChecks({groups:['browser'],catalog,testNamePattern:pattern}),/allow-whole-group/);
 }
 assert.doesNotThrow(()=>selectChecks({groups:['node'],catalog,files:['tests/b.test.mjs'],testNamePattern:'Core C\\+\\+'}));
 assert.doesNotThrow(()=>selectChecks({groups:['browser'],catalog,testNamePattern:'.*',allowWholeGroup:true}));
 for(const [matched,error] of [[0,/No browser scenarios/],[2,/All browser scenarios/]]){
  assert.throws(()=>executeChecks({groups:['browser'],catalog,testNamePattern:'viewer',
   run:argv=>{assert.ok(argv.includes('--list'),'unapproved browser execution');return {status:0,stdout:listing(argv.includes('--grep')?matched:2)};}}),error);
 }

});


test('Node scope rejects unmatched and entirely skipped scenarios instead of counting a file as a pass',t=>{
 const root=sandbox(t),file=join(root,'scenario.test.mjs');
 writeFileSync(file,"import test from 'node:test';test('actual scenario',()=>{});test('skipped scenario',{skip:true},()=>{});\n");
 const reporter='--test-reporter='+new URL('../../scripts/lib/nonempty-node-reporter.mjs',import.meta.url).href;
 const env={...process.env};delete env.NODE_TEST_CONTEXT;
 const run=pattern=>execFileSync(process.execPath,['--test',reporter,'--test-name-pattern='+pattern,file],{cwd:root,env,encoding:'utf8',stdio:'pipe'});
 for(const pattern of ['absent scenario','skipped scenario'])
  assert.throws(()=>run(pattern),error=>error.status===1&&/No actual Node\/GIS scenarios passed/.test(error.stdout));
 assert.doesNotThrow(()=>run('actual scenario'));
});

test('browser completion refuses a successful result with no executed passing scenario',async()=>{
 const {default:Reporter}=await import('../browser/nonempty-reporter.mjs');
 const empty=new Reporter();
 empty.onTestEnd(null,{status:'skipped'});
 assert.deepEqual(empty.onEnd({status:'passed'}),{status:'failed'});
 assert.equal(empty.onEnd({status:'failed'}),undefined);
 const actual=new Reporter();actual.onTestEnd(null,{status:'passed'});
 assert.equal(actual.onEnd({status:'passed'}),undefined);
});

test('historical frontend indexing reads retired module identities without recreating a worktree',async()=>{
 const {buildFrontendIndex,emitFrontendModule}=await import('../../scripts/lib/frontend-layout.mjs');
 const index=buildFrontendIndex('unused',{sourcePaths:['src/rendering/retired.js','src/rendering/workers/old-worker.js','src/rendering/native/private.cpp','assets/fonts/font.woff2']});
 assert.deepEqual([...index.keys()],['assets/js/modules/retired.js','assets/js/workers/old-worker.js','assets/fonts/font.woff2']);
 assert.match(emitFrontendModule("import './workers/old-worker.js';",'src/rendering/retired.js',index),/workers\/old-worker\.js/);
 assert.throws(()=>buildFrontendIndex('unused',{sourcePaths:['src/rendering/../escape.js']}),/Invalid historical/);
});

test('Viewer bundles keep optional inspection lazy and verify split Worker transfers',async()=>{
 const {bundleFrontendModules}=await import('../../scripts/lib/product-assets.mjs');
 const {buildWorkerAsset}=await import('../../scripts/lib/worker-assets.mjs');
 const {verifyPagesDeployment}=await import('../../tools/checks/verify-pages-deployment.mjs');
 const root=process.cwd(),viewer='assets/js/viewer.js',entry='assets/js/workers/place-worker.js';
 const inputs=new Map([
  [viewer,"import './modules/start.js'; export const inspect=()=>import('./modules/check.js');"],
  ['assets/js/modules/start.js','globalThis.setup();'],
  ['assets/js/modules/check.js','globalThis.openInspector();'],
  [entry,"const storeModuleUrl=new URL('../modules/place-worker-store.js',import.meta.url); self.load=()=>import(storeModuleUrl.href);"],
  ['assets/js/modules/place-worker-store.js','export const version=1;'],
 ]);
 const readSource=path=>inputs.get(path);
 const {files,preloads}=await bundleFrontendModules({root,entries:[viewer],readSource,accept:path=>inputs.has(path)});
 const lazy=[...files].find(([,source])=>source.includes('openInspector'))?.[0];
 assert.ok(lazy&&!preloads.has(lazy));
 const worker=await buildWorkerAsset({root,entry,readSource});
 const store=worker.url.replace('workers/place-worker.js','modules/place-worker-store.js');
 assert.ok(worker.files.has(store));
 const meta={sourceCommit:'a'.repeat(40),dataCommit:'b'.repeat(40),dataRevision:'fixture'};
 const site=new Map([...files,...worker.files,['index.html','viewer'],['assets/js/build-meta.js','Object.freeze('+JSON.stringify(meta)+');']]);
 const evidence={...meta,schema:'pando-web-pages-staging',files:[...site].map(([path,value])=>({
  path,bytes:Buffer.byteLength(value),sha256:contentHash(Buffer.from(value)),
 }))};
 const verify=()=>verifyPagesDeployment({baseUrl:'https://viewer.invalid/',evidence,fetchFn:async url=>new Response(site.get(url.pathname.slice(1)))});
 assert.equal((await verify()).checkedFiles,site.size);
 site.set(store,'wrong revision');
 await assert.rejects(verify(),/Deployment asset mismatch/);
});

test('regional originals keep owner editions distinct and reject misplaced files',t=>{
 const base=sandbox(t),logical='reports/borders/reconstruction/prussia/source.json';
 const file='europe/central-europe/prussia/source.json',sha256=contentHash(Buffer.from('source'));
 const context=()=>({base,locations:{}});
 const index=location=>put(base,'europe/central-europe/index.json',JSON.stringify({
   schema:'pando-region-v1',files:{[logical]:{location,sha256}}
 }));
 index(file);
 assert.equal(regionalOriginal(context(),logical,{sha256}),join(base,file));
 assert.equal(regionalOriginal(context(),logical,{sha256:'different'}),null);
 index('europe/central-europe/../../.edits/active/source.json');
 assert.throws(()=>regionalOriginal(context(),logical,{sha256}),/Invalid regional location/);
});

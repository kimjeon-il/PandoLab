import {publishedPointer} from '../../src/data/external-runtime-data.js';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,statfsSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {libraryConfig,librarySharedCheckout,gitOptions,decodeArchiveEntries,prefetchArchiveEntries} from './library-context.mjs';
import {prepareReviewedRelease} from './library-store.mjs';
import {createMapBuildReuse} from '../../scripts/lib/map-build-reuse.mjs';
import {buildFrontendSnapshot} from '../../scripts/lib/frontend-build.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const json=value=>Buffer.from(JSON.stringify(value));
const sha=/^[a-f0-9]{40}$/;
const branch='refs/heads/map-public';
const config=()=>JSON.parse(readFileSync('config/map-channel.json'));
const mapFile=path=>/^assets\/(data|world-geometry)\//.test(path);

export function planAssets(snapshot,index,prior={}){
  const files={},added=new Map();
  // Immutable objects survive a rename or a different catalog path.
  const byHash=new Map(Object.values(prior).map(row=>[row.sha256,row]));
  for(const path of snapshot.viewerPaths){
    if(!mapFile(path))continue;
    if(/\/(source|sources|reports|archive)\//.test(path))throw Error('원자료는 게시할 수 없습니다 · '+path);
    const generated=snapshot.assets.get(path)?.bytes;
    const entry=generated?{sha256:digest(generated),bytes:generated.length}:index.files[path];
    if(!entry||!/^[a-f0-9]{64}$/.test(entry.sha256)||entry.bytes>=100*1024*1024)
      throw Error('지도 파일 확인 필요 · '+path);
    const old=prior[path]?.sha256===entry.sha256?prior[path]:byHash.get(entry.sha256);
    const unchanged=old?.sha256===entry.sha256&&old.bytes===entry.bytes;
    files[path]=unchanged?old:{sha256:entry.sha256,bytes:entry.bytes};
    if(!unchanged)added.set(entry.sha256,{path,generated,entry});
  }
  const {dataRevision,dataCommit,mapProject,mapProjectManifest,projectCatalogs,startupGeometryPacks,
    countryBoundarySeed,globePreview,historyBounds,projectChoices}=snapshot.buildMeta;
  return {added,manifest:{format:1,files,metadata:{dataRevision,dataCommit,mapProject,mapProjectManifest,
    projectCatalogs,startupGeometryPacks,countryBoundarySeed,globePreview,historyBounds,projectChoices}}};
}

// Stage content on the publication branch. Only the final commit changes
// current.json. The remote rejects a concurrent, non-fast-forward update.
export function channelRepository(cwd,remote='origin'){
  const ref='refs/pando/map-build/'+randomUUID();
  const git=(args,input)=>execFileSync('git',[...gitOptions,...args],{
    cwd,input,windowsHide:true,stdio:['pipe','pipe','pipe'],maxBuffer:32*1024*1024,
    env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'}}).toString().trim();
  function head(){
    const remoteHead=git(['ls-remote',remote,branch]).split(/\s+/)[0];
    if(!remoteHead)return null;
    // Our own successful push already supplied this commit and tree.
    // Fetch an unfamiliar head by its exact ID, even if another push races us.
    try{git(['cat-file','-e',remoteHead+'^{commit}']);}
    catch{git(['fetch','--no-tags','--no-write-fetch-head',remote,remoteHead]);}
    if(!git(['ls-tree',remoteHead,'--','current.json']))return {commit:remoteHead};
    return {commit:remoteHead,pointer:JSON.parse(git(['show',remoteHead+':current.json']))};
  }
  function send(parent,files){
    const chunks=[Buffer.from('commit '+ref+'\ncommitter Pando maps <maps@users.noreply.github.com> '+Math.floor(Date.now()/1000)+' +0000\ndata 4\nmaps\n'+(parent?'from '+parent+'\n':''))];
    for(const [name,bytes] of files){
      if(!/^(?:objects\/[a-f0-9]{64}|map\.json|current\.json)$/.test(name))throw Error('Invalid release path');
      chunks.push(Buffer.from('M 100644 inline '+name+'\ndata '+bytes.length+'\n'),bytes,Buffer.from('\n'));
    }
    chunks.push(Buffer.from('\ndone\n'));
    git(['fast-import','--quiet','--done'],Buffer.concat(chunks));
    const commit=git(['rev-parse',ref]);
    try{git(['push',remote,commit+':'+branch]);}
    finally{git(['update-ref','-d',ref,commit]);}
    return commit;
  }
  return {head,send};
}

async function checked(url,hash){
  const response=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(45000)});
  if(!response.ok)throw Error('지도 전송 확인 실패 · '+response.status);
  const bytes=Buffer.from(await response.arrayBuffer());
  if(hash&&digest(bytes)!==hash)throw Object.assign(Error('전송된 지도 파일이 다릅니다.'),{integrity:true});
  return bytes;
}

async function assemble(shared,revision,prior,repo,parent,origin){
  const index=JSON.parse(execFileSync('git',['-C',shared,'show',revision+':archive/index.json'],{maxBuffer:32*1024*1024}));
  const reuse=createMapBuildReuse({output:resolve('.library-data/map-publication'),local:true,retainBase:true,
    localBudget:{bytes:5*1024**3,files:65000},log:()=>{}});
  let snapshot;
  try{
    snapshot=await buildFrontendSnapshot({mapOnly:true,pinnedArchive:{checkout:shared,index,config:{...libraryConfig(),revision}},mapBuildReuse:reuse});
  }finally{reuse.close();}
  const {added,manifest}=planAssets(snapshot,index,prior);
  // Keep Git and archive buffers bounded, including on a first publication.
  // Each intermediate commit still points at the previous verified release.
  const peak=[...added.values()].reduce((sum,row)=>sum+row.entry.bytes,0)*3;
  const disk=statfsSync(shared);
  if(disk.bavail*disk.bsize<peak+5*1024**3)throw Error('지도 파일 전송에 필요한 여유 공간이 부족합니다.');
  const entries=[...added.values()].filter(row=>!row.generated).map(row=>row.entry);
  if(entries.length)prefetchArchiveEntries({checkout:shared,revision,entries,additionalBytes:peak});
  let release=parent,batch=[],size=0;
  const content=json(manifest);
  async function flush(final){
    const sources=new Map(batch.filter(([,r])=>!r.generated).map(([,r])=>[r.path,r.entry]));
    const archive=decodeArchiveEntries(shared,sources,revision);
    const files=new Map();
    for(const [hash,row] of batch){
      const bytes=row.generated??archive.get(row.path);
      if(!bytes||digest(bytes)!==hash)throw Error('게시 자료 해시 불일치 · '+row.path);
      files.set('objects/'+hash,bytes);
    }
    if(final)files.set('map.json',content);
    release=repo.send(release,files);
    const pending=files.entries();
    await Promise.all(Array.from({length:4},async()=>{
      for(const [name,bytes] of pending)await checked(origin+release+'/'+name,digest(bytes));
    }));
    batch=[];size=0;
  }
  for(const pair of added){
    const bytes=pair[1].entry.bytes;
    if(size&&size+bytes>48*1024**2)await flush(false);
    batch.push(pair);size+=bytes;
  }
  await flush(true);
  return {release,sha256:digest(content),format:1};
}

async function verifyRelease(origin,pointer){
  if(pointer.format!==1||!sha.test(pointer.release)||!/^[0-9a-f]{64}$/.test(pointer.sha256))throw Error('복구판 형식 확인 필요');
  const manifest=JSON.parse(await checked(origin+pointer.release+'/map.json',pointer.sha256));
  const metadata=manifest.metadata,spec=metadata?.mapProjectManifest,asset=manifest.files?.[spec?.url];
  if(manifest.format!==1||!sha.test(metadata?.dataCommit)||!asset||asset.sha256!==spec.sha256||
      !sha.test(asset.release??pointer.release))throw Error('공개 지도 형식이 맞지 않습니다.');
  await checked(origin+(asset.release??pointer.release)+'/objects/'+asset.sha256,spec.sha256);
  return metadata.dataCommit;
}

export async function confirmPublication(repo,origin,pointer,previous){
  let live=await publishedPointer();
  for(const delay of [1000,3000,7000]){
    if(live.generation>=pointer.generation)break;
    await new Promise(resolve=>setTimeout(resolve,delay));
    live=await publishedPointer();
  }
  if(live.event!==pointer.event||live.generation!==pointer.generation||live.sha256!==pointer.sha256||live.release!==pointer.release||live.format!==pointer.format)
    throw Error('공개 주소 반영 확인 중 · 같은 요청을 재시도하세요.');
  const verifyCurrent=async()=>{
    const revision=await verifyRelease(origin,pointer);
    const head=repo.head()?.pointer;
    if(head?.event!==pointer.event||head.generation!==pointer.generation)throw Error('더 최근의 게시가 반영되었습니다.');
    return revision;
  };
  try{return await verifyCurrent();}
  catch(error){
    if(!error.integrity||!previous)throw error;
    // A delayed pointer, unavailable network or newer publisher never triggers rollback.
    try{return await verifyCurrent();}
    catch(again){if(!again.integrity)throw again;}
    await verifyRelease(origin,previous.pointer);
    const head=repo.head();
    if(head?.pointer?.event!==pointer.event)throw Error('다른 게시가 완료되어 자동 복구를 중단했습니다.');
    repo.send(head.commit,new Map([['current.json',json({...previous.pointer,generation:pointer.generation+1})]]));
    throw Error('새 판본 손상 확인 · 직전 정상판으로 복구 요청했습니다. 공개 주소를 재확인하세요.');
  }
}

export async function publish(input){
  const settings=config(),pin=libraryConfig(),shared=librarySharedCheckout();
  if(!settings.enabled)throw Error('독립 게시 전환 전입니다. 기존 사이트를 유지합니다.');
  const origin='https://raw.githubusercontent.com/'+pin.repository+'/';
  const repo=channelRepository(shared);
  const previous=input.previous,head=repo.head();
  const event=digest(json([input.request,previous?.event??null]));
  const parent=previous?.event??null;
  if(head?.pointer?.event!==event && (head?.pointer?.event??null)!==parent)
    throw Error('다른 공개판이 먼저 반영되었습니다. 공개 기록을 확인하세요.');
  let pointer=head?.pointer;
  if(pointer?.event!==event){
    const disk=statfsSync(shared);
    if(disk.bavail*disk.bsize<8*1024**3)throw Error('게시 준비에 필요한 디스크 여유 공간이 부족합니다.');
    const initial=input.action==='initialize';
    if(initial!==!previous)throw Error('공개판 기준 오류');
    const root=previous?.root??settings.initialRevision;
    if(!sha.test(root))throw Error('첫 공개판 확인 필요');
    const base=input.action==='publish'?previous.revision:root;
    const revision=input.restore?.revision??(input.changes.length?
      (await prepareReviewedRelease(base,input.changes)).revision:base);
    let target=input.restore?.pointer;
    let commit=head?.commit;
    if(!target){
      const prior=pointer?JSON.parse(await checked(origin+pointer.release+'/map.json',pointer.sha256)).files:{};
      if(pointer)for(const spec of Object.values(prior))spec.release??=pointer.release;
      target=await assemble(shared,revision,prior,repo,commit,origin);
      commit=target.release;
    }else{
      if(await verifyRelease(origin,target)!==revision)throw Error('복구판 자료 판본 불일치');
    }
    pointer={format:1,event,generation:(head?.pointer?.generation??0)+1,release:target.release,sha256:target.sha256};
    execFileSync('git',['-C',shared,'update-ref','refs/pando/map-releases/'+event,revision]);
    repo.send(commit,new Map([['current.json',json(pointer)]]));
  }
  const revision=await confirmPublication(repo,origin,pointer,previous);
  return {event,parent,records:input.records,root:previous?.root??settings.initialRevision,revision,pointer};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const result=await publish(JSON.parse(readFileSync(0,'utf8')));
    process.stdout.write(JSON.stringify(result));
  }catch(error){
    console.error(error.stderr?.toString()||error.message);
    process.exitCode=1;
  }
}

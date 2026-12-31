import {gunzipSync,gzipSync} from 'node:zlib';
import {contentHash} from './library-content.mjs';
import {recoveryPublisher} from './library-editions.mjs';
import {verifyPack} from './territory-retention.mjs';
import {worldFaceRoot} from '../../scripts/lib/globe-analytic-outlines.mjs';

const hash=/^[a-f0-9]{64}$/;
const day=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v);
const list=(a,test)=>Array.isArray(a)&&a.every(test);
const integer=Number.isSafeInteger;
const ids=a=>list(a,integer);
const owner=v=>typeof v==='string'&&/^(?:[A-Z]{3}|(?:state|country|historical-country|territory):[a-z\d-]{1,90})$/.test(v);
const only=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
  Object.keys(obj).every(k=>keys.includes(k));
const pair=row=>Array.isArray(row)&&row.length===2&&row.every((v,i)=>
  Number.isFinite(v)?Math.abs(v)<=(i?90:180):typeof v==='string'&&/^-?\d{1,150}(?:\/[1-9]\d{0,149})?$/.test(v));
const span=['refs','from','to','sourceSha256','ranges','box','crossings'];
const arc=[...span,'id','left','right','order','variants','bands','layout'];
const validSpan=v=>ids(v.refs)&&(v.from===null&&v.to===null||day(v.from)&&day(v.to))&&
  typeof v.sourceSha256==='string'&&hash.test(v.sourceSha256)&&list(v.ranges,ids)&&
  list(v.box,Number.isFinite)&&ids(v.crossings);
function renderRow(row){
  if(row===null||integer(row))return true;
  if(Array.isArray(row))return ids(row)||row.every(v=>Array.isArray(v)?v.length===2&&v.every(day):
    only(v,['from','to','ids'])&&day(v.from)&&day(v.to)&&list(v.ids,owner));
  return only(row,arc)&&[row.id,row.left,row.right,row.order].every(integer)&&validSpan(row)&&
    ids(row.bands)&&ids(row.layout)&&list(row.variants,v=>only(v,span)&&validSpan(v));
}
// Reject unknown fields, duplicate JSON keys, hidden gzip headers and opaque
// edits. Preserve the exact input or leave it local. Never sanitize in place.
function allowed(path,raw){
  const file=path.slice(worldFaceRoot.length);
  if(!path.startsWith(worldFaceRoot))return false;
  const simple=/^(vertex|run|arc|owner)\/\d{5,8}\.json$/.exec(file);
  const compressed=/^(render|presentation)\/([a-f0-9]{64})\.json\.gz$/.exec(file);
  if(!simple&&!compressed&&file!=='variants.json')return false;
  const bytes=compressed?gunzipSync(raw,{maxOutputLength:128*1024**2}):raw;
  const value=JSON.parse(bytes);
  if(!Buffer.from(JSON.stringify(value)).equals(bytes))return false;
  if(compressed){
    if(compressed[1]==='render'){
      if(contentHash(bytes)!==compressed[2]||!list(value,renderRow))return false;
    }else if(!only(value,['rings'])||!list(value.rings,p=>list(p,ids)))return false;
    return gzipSync(bytes,{level:6}).equals(raw);
  }
  switch(simple?.[1]){
    case 'vertex':return list(value,pair);
    case 'run':return list(value,ids);
    case 'arc':return list(value,r=>Array.isArray(r)&&r.length===4&&r.slice(0,3).every(integer)&&ids(r[3]));
    default:return list(value,r=>Array.isArray(r)&&r.length===4&&integer(r[0])&&day(r[1])&&day(r[2])&&
      (simple?list(r[3],owner):ids(r[3])));
  }
}

// The retention owner supplies candidates after accounting for external pins,
// workrooms and in-flight preparations. Recheck journal roots before publishing.
function busy(db){
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
  const roots=['SELECT edition FROM active','SELECT id FROM edition JOIN territory_reader USING(revision)'];
  if(tables.has('pending_edits'))roots.push('SELECT id FROM edition JOIN pending_edits ON rev=revision');
  if(tables.has('pending_viewer'))roots.push('SELECT id FROM edition JOIN pending_viewer ON edition=revision');
  return new Set(db.prepare('SELECT DISTINCT block FROM edition_member WHERE edition IN ('+roots.join(' UNION ')+')')
    .all().map(r=>r.block));
}

export async function archiveUnique(db,ids,{log=()=>{},eligible,limit=Infinity,dryRun=false}={}){
  const result={verified:0,skipped:0,failed:0,packs:0,bytes:0};
  const seen=new Set(),protectedIds=busy(db);
  const lookup=db.prepare('SELECT b.sha,b.size,b.packed,b.body,(SELECT path FROM member WHERE block=b.id LIMIT 1) path '+
    'FROM block b WHERE b.id=? AND b.packed IN (0,1) AND NOT EXISTS (SELECT 1 FROM block_restore WHERE sha=b.sha)');
  let publish,pending=[],parts=[],size=0;
  function flush(){
    if(!pending.length)return;
    const bytes=Buffer.concat(parts,size),object=contentHash(bytes);
    const rows=pending.map(({id,...row})=>({...row,source:'recovery',object}));
    function stillInactive(){
      const selected=pending.map(r=>r.id),inUse=busy(db);
      const safe=new Set(eligible?eligible(selected):selected);
      return selected.every(id=>safe.has(id)&&!inUse.has(id));
    }
    result.packs++;
    if(!dryRun){
      publish??=recoveryPublisher();
      const restored=publish(bytes,rows,stillInactive);
      if(restored){
        verifyPack(db,rows,restored);
        result.verified+=rows.length;
      }else result.skipped+=rows.length;
    }
    result.bytes+=size;
    log({object,count:rows.length,size,dryRun,verified:result.verified});
    pending=[];parts=[];size=0;
  }
  for(const id of [...new Set(ids)].sort((a,b)=>a-b)){
    if(result.packs>=limit)break;
    if(!integer(id)||protectedIds.has(id)){result.skipped++;continue;}
    const row=lookup.get(id);
    if(!row?.path||seen.has(row.sha)||!hash.test(row.sha)||row.size<1||row.size>128*1024**2){
      result.skipped++;continue;
    }
    let raw;
    try{
      raw=row.packed?gunzipSync(row.body,{maxOutputLength:row.size}):Buffer.from(row.body);
      if(raw.length!==row.size||contentHash(raw)!==row.sha)throw Error('Damaged candidate');
      if(!allowed(row.path,raw)){result.skipped++;continue;}
    }catch(e){result.failed++;log({id,error:e.name});continue;}
    seen.add(row.sha);
    const encoded=row.packed?gzipSync(raw,{level:3}):raw;
    if(size+encoded.length>32*1024**2)flush();
    if(result.packs>=limit)break;
    pending.push({id,sha:row.sha,size:row.size,offset:size,length:encoded.length,encoding:row.packed?'gzip':'identity'});
    size+=encoded.length;parts.push(encoded);
  }
  flush();
  return result;
}

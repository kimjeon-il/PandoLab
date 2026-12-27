
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const fail=m=>{throw Error('Vector map: '+m);};
import {touchLruEntry,setLruEntry} from '../runtime/lru-cache.js';
const historicDay=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
function historicRoleWindows(value,pins=value){
 const from=value?.from,to=value?.to,windows=value?.windows??[{from,to}],expected=pins?.windows??[{from,to}];
 if(!historicDay(from)||!historicDay(to)||!Array.isArray(windows)||!windows.length||windows[0]?.from!==from||windows.at(-1)?.to!==to||JSON.stringify(windows)!==JSON.stringify(expected))fail('historic role calendar windows');
 for(const [i,w]of windows.entries())if(!historicDay(w.from)||!historicDay(w.to)||w.from>w.to||i&&windows[i-1].to>=w.from)fail('historic role calendar window ordering');
 return windows.map(w=>({from:w.from,to:w.to}));
}
function historicRoleCovers(windows,day){return windows.some(w=>w.from<=day&&day<=w.to);}
// The page number and row offset are the canonical face ID. Reuse every
// dated chain, including periods outside the initially displayed window.
export function signedFaceOwnerTable(manifest,pins,pages){
 if(manifest?.format!=='signed-face-index'||manifest.sourceDigest!==pins.sourceDigest||!manifest.pools?.owner)
  fail('signed owner source identity');
 const histories=[];
 for(const [key,spec]of Object.entries(manifest.pools.owner)){
  const n=Number(key),rows=pages.get(spec.sha256);
  if(!Number.isSafeInteger(n)||n<0||String(n)!==key||!Array.isArray(rows)||rows.length!==spec.rowCount||rows.length>4096)
   fail('signed owner page');
  for(let i=0;i<rows.length;i++)if(rows[i]!=null)histories.push([n*4096+i,rows[i]]);
 }
 return {schema:2,sourceDigest:pins.sourceDigest,archiveSha256:pins.archiveSha256,from:pins.from,to:pins.to,histories};
}

export function createHistoricRoleOwnerResolver(table,pins){
 if(table?.schema!==2||!['sourceDigest','archiveSha256'].every(k=>hex(table[k])&&table[k]===pins[k])||table.from!==pins.from||table.to!==pins.to||!historicDay(table.from)||!historicDay(table.to)||table.from>table.to||!Array.isArray(table.histories))fail('historic owner source identity');
 const windows=historicRoleWindows(table,pins),histories=new Map(),memo=new WeakMap();
 const days=new Set();
 function valid(d){
  if(days.has(d))return true;
  if(!historicDay(d))return false;
  days.add(d);return true;
 }
 for(const [face,rows]of table.histories){
  if(!Number.isSafeInteger(face)||face<=0||histories.has(face)||!Array.isArray(rows))fail('historic owner face receipt');
  const list=rows.map(row=>({...row,ids:Array.isArray(row.ids)?[...row.ids]:null}));
  for(const [i,r]of list.entries())if(!valid(r.from)||!valid(r.to)||r.from>r.to||!r.ids||r.ids.some(id=>typeof id!=='string'||!id)||new Set(r.ids).size!==r.ids.length||i&&list[i-1].to>=r.from)fail('historic owner interval');
  histories.set(face,list);
 }
 // Only the most recent date is shared between slot binding and picking.
 let current;
 function activeFor(day){
  if(current?.day===day)return current.faces;
  if(!historicDay(day)||!historicRoleCovers(windows,day))fail('historic owner date');
  const faces=new Map();
  for(const [face,list] of histories){
   const row=list.find(r=>r.from<=day&&day<=r.to);
   if(row?.ids.length)faces.set(face,row.ids);
  }
  current={day,faces};
  return faces;
 }
 function resolve(world,day){
  if(!historicDay(day)||!historicRoleCovers(windows,day)||!Array.isArray(world?.territory))fail('historic owner date or program');
  let dates=memo.get(world);if(!dates){dates=new Map();memo.set(world,dates);}
  const prior=touchLruEntry(dates,day);if(prior)return prior;
  const wanted=new Set(world.activeFaceIds??world.territory.flatMap(s=>s.faces)),out=new Map();
  for(const face of wanted){const list=histories.get(face);if(!list)fail('historic owner missing face '+face);
   let lo=0,hi=list.length;while(lo<hi){const m=(lo+hi)>>>1;if(list[m].to<day)lo=m+1;else hi=m;}
   const row=list[lo];if(!row||row.from>day||!row.ids.length)fail('historic owner inactive face '+face);
   out.set(face,row.ids);
  }setLruEntry(dates,day,out);while(dates.size>4)dates.delete(dates.keys().next().value);return out;
 }
 return Object.freeze({resolve,activeFor});
}

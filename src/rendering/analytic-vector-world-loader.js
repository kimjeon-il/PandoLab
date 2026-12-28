
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/.test(s);
const fail=m=>{throw Error('Vector map: '+m);};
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
const dayNumber=day=>Number(day.replaceAll('-',''));
export function compactOwnerPage(rows){
 if(!Array.isArray(rows)||rows.length>4096)fail('signed owner page');
 let count=0;
 for(const list of rows)if(list!=null){
  if(!Array.isArray(list))fail('historic owner face receipt');
  count+=list.length;
 }
 const offsets=new Uint32Array(rows.length+1),spans=new Uint32Array(count*3);
 const chains=[],single=new Map(),multiple=new Map(),days=new Map();
 function date(d){
  if(!days.has(d)){
   if(!historicDay(d))fail('historic owner interval');
   days.set(d,dayNumber(d));
  }
  return days.get(d);
 }
 let p=0;
 for(let i=0;i<rows.length;i++){
  let end=-1;
  for(const r of rows[i]??[]){
   const from=date(r.from),to=date(r.to),ids=r.ids;
   if(from>to||end>=from||!Array.isArray(ids))fail('historic owner interval');
   // Most intervals have a single owner. Keep its ID distinct from the
   // serialized keys of ordered multi-owner chains, including empty ones.
   const one=ids.length===1,lookup=one?single:multiple;
   if(one){
    if(typeof ids[0]!=='string'||!ids[0])fail('historic owner interval');
   }else if(ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)fail('historic owner interval');
   const key=one?ids[0]:JSON.stringify(ids);
   let chain=lookup.get(key);
   if(chain===undefined){chain=chains.length;lookup.set(key,chain);chains.push(ids);}
   spans[p++]=from;spans[p++]=to;spans[p++]=chain;
   end=to;
  }
  offsets[i+1]=p;
 }
 return {offsets,spans,chains,length:rows.length,byteLength:offsets.byteLength+spans.byteLength};
}

export function signedFaceOwnerTable(manifest,pins,pages){
 if(manifest?.format!=='signed-face-index'||manifest.sourceDigest!==pins.sourceDigest||!manifest.pools?.owner)
  fail('signed owner source identity');
 const histories=[];
 for(const [key,spec]of Object.entries(manifest.pools.owner)){
  const n=Number(key),page=pages.get(spec.sha256);
  if(!Number.isSafeInteger(n)||n<0||String(n)!==key||!page||page.length!==spec.rowCount||page.length>4096)
   fail('signed owner page');
  const block=Array.isArray(page)?compactOwnerPage(page):page;
  if(!Number.isSafeInteger(n*4096+page.length)||n===0&&block.offsets[1])fail('historic owner face receipt');
  histories.push([n*4096,block]);
 }
 return {schema:2,sourceDigest:pins.sourceDigest,archiveSha256:pins.archiveSha256,from:pins.from,to:pins.to,histories};
}

export function createHistoricRoleOwnerResolver(table,pins){
 if(table?.schema!==2||!['sourceDigest','archiveSha256'].every(k=>hex(table[k])&&table[k]===pins[k])||table.from!==pins.from||table.to!==pins.to||!historicDay(table.from)||!historicDay(table.to)||table.from>table.to||!Array.isArray(table.histories))fail('historic owner source identity');
 const windows=historicRoleWindows(table,pins);
 let current;
 function activeFor(day){
  if(current?.day===day)return current.faces;
  if(!historicDay(day)||!historicRoleCovers(windows,day))fail('historic owner date');
  const when=dayNumber(day),faces=new Map();
  for(const [base,{offsets,spans,chains,length}]of table.histories){
   for(let i=0;i<length;i++){
    const end=offsets[i+1];
    for(let j=offsets[i];j<end&&spans[j]<=when;j+=3){
     if(spans[j+1]<when)continue;
     const chain=chains[spans[j+2]];
     if(chain.length)faces.set(base+i,chain);
     break;
    }
   }
  }
  current={day,faces};
  return faces;
 }

 function resolve(world,day){
  if(!Array.isArray(world?.territory))fail('historic owner date or program');
  const active=activeFor(day),out=new Map();
  for(const face of world.activeFaceIds??world.territory.flatMap(s=>s.faces)){
   if(!active.has(face))fail('historic owner inactive face '+face);
   out.set(face,active.get(face));
  }
  return out;
 }
 function* everActive(){
  for(const [base,{offsets,spans,chains,length}]of table.histories){
   for(let i=0;i<length;i++)for(let j=offsets[i];j<offsets[i+1];j+=3){
    if(chains[spans[j+2]].length){yield base+i;break;}
   }
  }
 }
 return Object.freeze({resolve,activeFor,everActive});
}

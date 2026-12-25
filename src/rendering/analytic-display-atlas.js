// Date-pinned, source-derived display samples only. Geographic selection is
// always performed by the original vector worker, never this sampled grid.
const fail=m=>{throw Error('Analytic display atlas: '+m)};
const dayOK=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'))&&new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const explicitRange=a=>a.range??{from:a.day,to:a.day};
export function atlasSupportsDay(a,day){const r=a&&explicitRange(a);return !!r&&dayOK(day)&&dayOK(r.from)&&dayOK(r.to)&&r.from<=a.day&&a.day<=r.to&&r.from<=day&&day<=r.to;}
export function displayAtlasDateRange(archive,physical,day){
 const territory=archive.preferredRange??{from:day,to:day},p=physical.frames.find(f=>f.from<=day&&day<=f.to);if(!p||!atlasSupportsDay({day,range:territory},day))fail('invalid atlas source date');
 return {from:territory.from>p.from?territory.from:p.from,to:territory.to<p.to?territory.to:p.to};
}

export function decodeAnalyticDisplayAtlas(bytes,expected){
 const u=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes),v=new DataView(u.buffer,u.byteOffset,u.byteLength);
 if(u.byteLength<4)fail('invalid length');const n=v.getUint32(0,true);if(n<2||n>u.byteLength-4||n>8*1024*1024)fail('invalid header length');
 const h=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(u.subarray(4,4+n)));
 if(h.schema!==1||['day','sourceDigest','archiveSha256','physicalSha256'].some(k=>h[k]!==expected[k])||!atlasSupportsDay(h,h.day)||JSON.stringify(explicitRange(h))!==JSON.stringify(explicitRange(expected)))fail('source/date identity mismatch');
 const {w, h:height,territory,physical,histories}=h,count=w*height;
 if(!Number.isSafeInteger(w)||!Number.isSafeInteger(height)||w<2||height<1||w!==height*2||count>4*1024*1024||4+n+count*4!==u.byteLength||!Array.isArray(territory)||!territory.length||territory.length>65535||!Array.isArray(physical)||!physical.length||physical.length>65535||!Array.isArray(histories))fail('invalid grid dimensions');
 const owners=new Map();for(const row of histories){const [f,ids]=row;if(!Number.isSafeInteger(f)||f<=0||owners.has(f)||!Array.isArray(ids)||ids.some(s=>typeof s!=='string')||new Set(ids).size!==ids.length)fail('invalid face history');owners.set(f,ids);}
 for(const t of territory)if(!['face','boundary'].includes(t.kind)||!Array.isArray(t.faces)||new Set(t.faces).size!==t.faces.length||t.faces.some(f=>!owners.has(f))||t.kind==='face'&&t.face!==0&&!t.faces.includes(t.face))fail('invalid territory sample');
 for(const p of physical)if(typeof p.land!=='boolean'||!Array.isArray(p.waters)||p.waters.some(s=>typeof s!=='string')||new Set(p.waters).size!==p.waters.length)fail('invalid physical sample');
 if(physical[0].land||physical[0].waters.length)fail('invalid background sample');
 const ti=new Uint16Array(count),pi=new Uint16Array(count);for(let i=0;i<count;i++){ti[i]=v.getUint16(4+n+i*2,true);pi[i]=v.getUint16(4+n+count*2+i*2,true);if(ti[i]>=territory.length||pi[i]>=physical.length)fail('invalid sample index');}
 return Object.freeze({...h,ti,pi,owners});
}
export const DISPLAY_ATLAS_MAX_ZOOM=2.5;
export function displayAtlasFrames(a,c,{poseKey,pick,ownerChain,sessionKey}){
 if(!atlasSupportsDay(a,c.day)||a.sourceDigest!==c.sourceDigest||c.camera.view.zoom>DISPLAY_ATLAS_MAX_ZOOM)return null;
 const {width,height,viewportWidth,viewportHeight}=c,ts=new Uint32Array(width*height),ps=new Uint32Array(width*height),outside=a.territory.length;
 for(let y=0,i=0;y<height;y++)for(let x=0;x<width;x++,i++){
  const p=c.camera.screenToGeo([(x+.5)*viewportWidth/width,(y+.5)*viewportHeight/height]);if(!p){ts[i]=outside;continue;}
  const lon=((p[0]+180)%360+360)%360,lat=Math.min(180-Number.EPSILON,Math.max(0,p[1]+90)),sx=Math.min(a.w-1,Math.floor(lon*a.w/360)),sy=Math.min(a.h-1,Math.floor(lat*a.h/180)),j=sy*a.w+sx;
  ts[i]=a.ti[j];ps[i]=a.pi[j];
 }
 const day=c.day,sourceDigest=c.sourceDigest;
 return {territory:{status:'ready',day,sourceDigest,width,height,viewportWidth,viewportHeight,safeInsets:Object.fromEntries(['top','right','bottom','left'].map(k=>[k,Number(c.safeInsets?.[k]??0)])),slots:ts,samples:[...a.territory,{kind:'outside',faces:[]}],histories:[...a.owners].map(([f,ids])=>[f,[{from:day,to:day,ids:ownerChain(ids)}]])},physical:{status:'ready',day,sourceDigest,poseKey,slots:ps,samples:a.physical,pick,sessionKey}};
}

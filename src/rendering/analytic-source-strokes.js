import {rat,num} from './globe-analytic-rational.js';
import {globeVector} from './globe-camera.js';
const dot=(a,b)=>a.reduce((s,n,i)=>s+n*b[i],0),radians=Math.PI/180;
const finite=x=>Number.isFinite(x),asNum=x=>typeof x==='number'?x:num(rat(x));
const lerp=(a,b,t)=>a.map((x,i)=>x+(b[i]-x)*t);
const rgba=(x)=>{if(!Array.isArray(x)||x.length!==4||x.some(n=>!Number.isInteger(n)||n<0||n>255))throw Error('Invalid stroke RGBA');return x};
const fail=m=>{throw Error('Analytic source strokes: '+m)};
function lineColor(s){if(!s||!finite(s.width)||!finite(s.alpha)||s.width<0||s.alpha<0||s.alpha>1)fail('invalid line appearance');return {...s,rgba:rgba(s.rgba)}}
function ownerChain(source,face,day){return face?(source.ownerHistories.get(face)?.find(r=>r.from<=day&&day<=r.to)?.ids??[]):[];}
function visible(chain,paint){return chain.filter(id=>{if(!paint.has(id))fail('missing source owner paint '+id);return paint.get(id)===true});}
function roleFor(l,r,styles,selected){const left=l.at(-1)??null,right=r.at(-1)??null;if(left===right&&l[0]===r[0])return null;
 const codes=[...new Set([...l,...r])].filter(id=>l.includes(id)!==r.includes(id)).map(id=>selected.get(id)??0),code=Math.max(0,...codes);
 if(code&&styles.roles[code]?.width>0&&styles.roles[code]?.alpha>0)return{...styles.roles[code],priority:code+2};
 if(!styles.borders)return null;
 const internal=l.length&&r.length&&l[0]===r[0];return{...(internal?styles.internal:styles.normal),priority:internal?1:2};}
function cutRange(a,b,w,s,e,n){let lo=0,hi=1;for(const [p,q]of [[a[0]-b[0],a[0]-w],[b[0]-a[0],e-a[0]],[a[1]-b[1],a[1]-s],[b[1]-a[1],n-a[1]]]){if(!p){if(q<0)return null;continue}const t=q/p;if(p<0)lo=Math.max(lo,t);else hi=Math.min(hi,t);if(lo>hi)return null}return [lerp(a,b,lo),lerp(a,b,hi)]}
function distance(p,a,b){const dx=b[0]-a[0],dy=b[1]-a[1],t=Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy||1)));return Math.hypot(p[0]-a[0]-t*dx,p[1]-a[1]-t*dy)}
// All source edge coordinates are projected from their original lon/lat
// interpolation. Adaptive subdivision is display only; no source mutation.
export async function rasterizeAnalyticSourceStrokes({camera,day,width,height,viewportWidth,viewportHeight,paint,styles,readScope,bands,signal,maxSegments=3500000,maxProjected=5000000,maxRasterVisits=50000000}){
 if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0)||width*height>1048576||![viewportWidth,viewportHeight].every(n=>finite(n)&&n>0))fail('invalid bounded raster');
 const selected=new Map(styles.selected??[]),colors=new Map(paint),normalized={...styles,normal:lineColor(styles.normal),internal:lineColor(styles.internal),roles:(styles.roles??[]).map(x=>x?lineColor(x):null)};
 const out=new Uint8Array(width*height*4),priority=new Uint8Array(width*height),sx=width/viewportWidth,sy=height/viewportHeight,aa=.5/Math.min(sx,sy),eye=camera.frame.eye,eyeLength=Math.hypot(...eye),bounds=camera.geographicBounds();
 let examined=0,projected=0,visits=0,painted=0;const seam=[];
 // Pad conservative cap enough for normal stroke antialiasing. Near the
 // horizon projected visible points are still clipped by exact sphere test.
 const pad=Math.max(.000000001,Math.min(2,Math.max(...[normalized.normal,normalized.internal,...normalized.roles.filter(Boolean)].map(s=>s.width),1)*360/(512*2**camera.view.zoom)));
 const [west,south,east,north]=[bounds[0]-pad,Math.max(-90,bounds[1]-pad),bounds[2]+pad,Math.min(90,bounds[3]+pad)];
 function draw(a,b,style){if(++projected>maxProjected)fail('projected segment budget exceeded');const r=style.width/2;if(r<=0||style.alpha<=0)return;
  const minX=Math.max(0,Math.floor((Math.min(a[0],b[0])-r-aa)*sx)),maxX=Math.min(width-1,Math.ceil((Math.max(a[0],b[0])+r+aa)*sx));
  const minY=Math.max(0,Math.floor((Math.min(a[1],b[1])-r-aa)*sy)),maxY=Math.min(height-1,Math.ceil((Math.max(a[1],b[1])+r+aa)*sy));
  if(minX>maxX||minY>maxY)return;
  for(let y=minY;y<=maxY;y++)for(let x=minX;x<=maxX;x++){if(++visits>maxRasterVisits)fail('stroke raster budget exceeded');const i=y*width+x,p=[(x+.5)/sx,(y+.5)/sy],d=distance(p,a,b);
    // Stable screen-space dash phase shared across clipped source pieces.
    if(style.dash?.[0]>0&&style.dash?.[1]>0){const dx=b[0]-a[0],dy=b[1]-a[1],horizontal=Math.abs(dx)>=Math.abs(dy),phase=(horizontal?p[0]:p[1]),period=style.dash[0]+style.dash[1];if(((phase%period)+period)%period>=style.dash[0])continue;}
    const t=Math.max(0,Math.min(1,(r+aa-d)/(2*aa))),alpha=Math.round(style.rgba[3]*style.alpha*t*t*(3-2*t));if(!alpha)continue;
    const at=i*4;if(style.priority<priority[i]||style.priority===priority[i]&&alpha<=out[at+3])continue;
    if(!out[at+3])painted++;priority[i]=style.priority;out.set(style.rgba,at);out[at+3]=alpha;
  }}
 function project(a,b,style,depth=0){const va=globeVector(a),vb=globeVector(b),m=lerp(a,b,.5),vm=globeVector(m),da=dot(va,eye)-1,db=dot(vb,eye)-1,dm=dot(vm,eye)-1;
  // Lipschitz bound for the lon/lat straight parameter, including polar
  // and horizon cases. Never drop both-hidden endpoints without bound.
  const angular=(Math.abs(a[0]-b[0])+Math.abs(a[1]-b[1]))*radians;
  if(Math.max(da,db,dm)+eyeLength*angular*.25<0)return;
  const pa=da>=0?camera.projectVisibleCoordinate(a,{allowOutsideViewport:true}):null,pb=db>=0?camera.projectVisibleCoordinate(b,{allowOutsideViewport:true}):null,pm=dm>=0?camera.projectVisibleCoordinate(m,{allowOutsideViewport:true}):null;
  if(pa&&pb&&pm&&angular<=.02&&distance(pm,pa,pb)<=.125/Math.max(sx,sy)){draw(pa,pb,style);return;}
  if(depth>=28){
   // A real coast can cross the tangent exactly between two adjacent
   // representable points. Do not fail the whole frame merely because the
   // last drawable subinterval has only one visible sample. Bound the
   // projected motion using the ray depth and transverse numerator; a
   // singleton is admitted only within the existing fractional-pixel error.
   const ray=va.map((v,i)=>v-eye[i]),depthMin=dot(ray,camera.frame.forward)-angular;
   const transverse=Math.hypot(dot(ray,camera.frame.right),dot(ray,camera.frame.up))+angular;
   const extent=depthMin>0?camera.frame.focal*angular*(1/depthMin+transverse/(depthMin*depthMin))*Math.max(sx,sy):Infinity;
   if(extent<=.125){const visible=[pa,pm,pb].filter(Boolean);if(visible.length)draw(visible[0],visible.at(-1),style);return;}
   if(depth>=48||a.every((v,i)=>v===m[i])||b.every((v,i)=>v===m[i])){
    if(Math.max(da,db,dm)<0)return;
    fail('unresolved horizon interval');
   }
  }
  project(a,m,style,depth+1);project(m,b,style,depth+1);
 }
 function line(a,b,style){if(!style||style.width<=0||style.alpha<=0)return;for(let k=-1;k<=1;k++){const q=cutRange(a,b,west+360*k,south,east+360*k,north);if(q){project(...q,style);break;}}}
 for(const band of bands){signal?.throwIfAborted();if(band[1]<=south||band[0]>=north)continue;const source=await readScope(band[0],band[1],{signal});if(!source.closedPlanarVerified)fail('uncertified source closure');
  // Separate faces may reference the same run in opposite directions.
  // Match exact source endpoints before clipping, after project filtering.
  const exterior=new Map();
  // Arc editions which move out of the band are explicitly represented in
  // the source manifest; do not accidentally render their inactive base.
  for(const run of source.segments){const edition=source.arcEditions.get(run.arcId),active=edition?.variants.find(v=>v.from<=day&&day<=v.to)??{sourceSha256:edition?.base,from:null,to:null};
   if(run.sourceSha256!==active.sourceSha256||(run.from??null)!==(active.from??null)||(run.to??null)!==(active.to??null))continue;
   const l=visible(ownerChain(source,run.left,day),colors),r=visible(ownerChain(source,run.right,day),colors),style=roleFor(l,r,normalized,selected);
   for(let i=1;i<run.points.length;i++){if(++examined>maxSegments)fail('source segment budget exceeded');if((examined&2047)===0)signal?.throwIfAborted();const a=run.points[i-1].map(asNum),b=run.points[i].map(asNum);if(a.every((v,j)=>v===b[j]))continue;
    if(Math.abs(a[0]-b[0])>180)fail('unwrapped source arc');
    // Exact signed antimeridian cuts are a coordinate seam, not necessarily
    // a border. Collect adjacent west/east ownership for interval comparison.
    if(a[0]===b[0]&&Math.abs(a[0])===180){const lo=Math.max(Math.min(a[1],b[1]),band[0]),hi=Math.min(Math.max(a[1],b[1]),band[1]);if(lo<hi){const westSide=b[1]>a[1]?l:r,eastSide=b[1]>a[1]?r:l;seam.push({lo,hi,side:a[0]===180?'west':'east',chain:a[0]===180?westSide:eastSide});}continue;}
    // A crossing source segment is stored in both bands; clip to each band
    // rather than drawing duplicate alpha or retaining an unbounded key set.
    if(!l.length&&!r.length)continue;
    const q=cutRange(a,b,-180,band[0],180,band[1]);if(!q)continue;
    if(l.length&&r.length){line(...q,style);continue;}
    if(Math.min(a[1],b[1])>north||Math.max(a[1],b[1])<south)continue;
    const x=run.points[i-1].join(','),y=run.points[i].join(',');
    const key=x<y?x+';'+y:y+';'+x;
    let pair=exterior.get(key);
    if(!pair){pair={q,left:[],right:[],conflict:false};exterior.set(key,pair);}
    const side=(x<y)===Boolean(l.length)?'left':'right',chain=l.length?l:r;
    const prev=pair[side];
    if(prev.some((id,j)=>j<chain.length&&id!==chain[j]))pair.conflict=true;
    if(chain.length>prev.length)pair[side]=chain;
   }
  }
  for(const {q,left,right,conflict} of exterior.values()){
   if(conflict){
    for(const chain of [left,right])if(chain.length)line(...q,roleFor(chain,[],normalized,selected));
   }else line(...q,roleFor(left,right,normalized,selected));
  }
 }
 // Pair physically coincident +/-180 meridian pieces. Different source
 // owner on either side is a real border; equal terminal identity cancels.
 const changes=new Map();for(const row of seam)for(const [at,add]of [[row.lo,true],[row.hi,false]]){if(!changes.has(at))changes.set(at,[]);changes.get(at).push({row,add});}
 const levels=[...changes.keys()].sort((a,b)=>a-b),active={east:new Set(),west:new Set()};
 for(let i=0;i<levels.length-1;i++){const y=levels[i];for(const e of changes.get(y)){if(e.add)active[e.row.side].add(e.row);else active[e.row.side].delete(e.row);}
  const chain=side=>{const rows=[...active[side]].map(r=>r.chain);if(rows.some(r=>JSON.stringify(r)!==JSON.stringify(rows[0])))fail('ambiguous signed dateline incidence');return rows[0]??[]};
  line([180,y],[180,levels[i+1]],roleFor(chain('west'),chain('east'),normalized,selected));
 }
 return {status:'ready',rgba:out,stats:{examined,projected,visits,painted,seamIntervals:levels.length}};
}
// Provider port uses the same exact-day worker, never old geometry packets.
export function createAnalyticSourceStrokeProvider(){
 return async(c,{poseKey,signal,session})=>{if(typeof session?.strokes!=='function')fail('source stroke worker unavailable');const style=c.style;
  const normal=style.strokeStyles?.country,internal=style.strokeStyles?.['country-internal'];
  if(!normal||!internal)fail('canonical border styles unavailable');
  const result=await session.strokes({view:c.camera.view,width:c.width,height:c.height,viewportWidth:c.viewportWidth,viewportHeight:c.viewportHeight,safeInsets:c.safeInsets,
   paint:[...style.country].map(([id,p])=>[id,p.visible]),styles:{borders:style.borders,normal,internal,roles:style.strokeRoleStyles,selected:[...style.borderOwnerRoles]}},{signal});
  if(result.status!=='ready'||result.day!==c.day||result.sourceDigest!==c.sourceDigest)fail('stroke source identity mismatch');return{...result,poseKey};
 };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {buildAnalyticHierarchy} from '../../../scripts/lib/globe-analytic-hierarchy-source.mjs';
const d='1941-08-01',late='1941-09-04',end='1945-01-19',h='a'.repeat(64),geo={id:'territorial-face:world:'+h,version:1};
const ref=id=>({domain:'territorial',id});
const b=(id,from='1900-01-01',to=null)=>({id:'g:'+id+':'+from,objectRef:ref(id),geometryRef:geo,validFrom:from,validTo:to});
const life=(id,from='1900',to=null)=>({id:'l:'+id,objectRef:ref(id),validFrom:from,validTo:to});
const rel=(id,parent,from=d,to=end,coverageMode='explicit')=>({id:'r:'+id+':'+from,objectRef:ref(id),parentId:parent,validFrom:from,validTo:to,coverageMode});
function index({parents=[],occupation={},geometries=null,lifetimes=null}={}){
 const ids=['P','O','C','S'],entities=ids.map(entityId=>({entityId,sha256:h,geometryRefs:[geo]}));
 return {entities,readIndex:{schemaVersion:1,sourceHashes:ids.map(()=>h),identities:ids.map(id=>({id,geometry:null,properties:{metadata:{occupationHistory:occupation[id]??[]}}})),records:{schemaVersion:3,lifetimes:lifetimes??ids.map(id=>life(id)),geometryBindings:geometries??ids.map(id=>b(id)),parentRelations:parents,propertyBindings:[]}}};
}
function source({owners=null,variant=false}={}){
 const ownerHistories=new Map(owners??[[11,[{from:d,to:end,ids:['P']}]], [22,[{from:d,to:end,ids:['P','C']}]], [33,[{from:d,to:end,ids:['P','S']}]]]);
 const points=[[1,0],[2,0],[2,1],[1,1],[1,0]],alt=[[1,0],['5/2',0],['5/2',1],[1,1],[1,0]];
 const segments=[{arcId:1,left:22,right:0,sourceSha256:'a',from:null,to:null,points,offset:0}];
 const editions={base:'a',variants:[]};if(variant){segments.push({arcId:1,left:22,right:0,sourceSha256:'b',from:late,to:late,points:alt,offset:0});editions.variants.push({from:late,to:late,sourceSha256:'b'});}
 return{segments,arcEditions:new Map([[1,editions]]),ownerHistories};
}
test('hierarchy adapter scopes direct recorded relation to child native face epochs',()=>{
 const result=buildAnalyticHierarchy(index({parents:[rel('C','P')]}),source({variant:true}));
 assert.equal(result.relations.length,1);
 assert.deepEqual(result.scopes.map(s=>[s.face,s.from,s.to,s.bbox]),[[22,d,'1941-09-03',[1,0,2,1]],[22,late,late,[1,0,'5/2',1]],[22,'1941-09-05',end,[1,0,2,1]]]);
 assert(result.scopes.every(s=>s.parentId==='P'&&s.childId==='C'&&s.childGeometryRef.id===geo.id));
});
test('hierarchy adapter replaces occupation parent with recorded territorial owner only',()=>{
 const occupation={C:[{phase:'wartime',validFrom:late,validTo:end,occupierId:'O',territorialOwnerId:'P',sourceId:'confirmed'}]};
 const result=buildAnalyticHierarchy(index({parents:[rel('C','O')],occupation}),source());
 assert.deepEqual(result.relations.map(r=>[r.parentId,r.validFrom,r.validTo]),[['O',d,'1941-09-03'],['P',late,end]]);
 assert(result.relations[1].occupierId==='O');
});
test('hierarchy adapter no exception for postwar null legal owner or missing current parent geometry',()=>{
 const occupancy={C:[{phase:'postwar',validFrom:d,validTo:end,occupierId:'O',territorialOwnerId:null,sourceId:'confirmed'}]};
 const a=buildAnalyticHierarchy(index({parents:[rel('C','O')],occupation:occupancy}),source());
 assert.equal(a.scopes.length,0);
 const i=index({parents:[rel('C','P')],geometries:[b('P','1900-01-01','1941-07-31'),b('C'),b('O'),b('S')]});
 assert.equal(buildAnalyticHierarchy(i,source()).scopes.length,0);
});
test('hierarchy adapter rejects sibling aggregate and missing ownership IDs',()=>{
 const s=source({owners:[[22,[{from:d,to:end,ids:['P','C','S']}]]]});
 assert.equal(buildAnalyticHierarchy(index({parents:[rel('C','P')]}),s).scopes.length,0);
 assert.throws(()=>buildAnalyticHierarchy(index({parents:[rel('C','P')]}),source({owners:[[22,[{from:d,to:end,ids:['UNKNOWN']}]]]})),/unknown source owner/i);
});
test('hierarchy adapter partition or overlapping relations cannot authorize overlap',()=>{
 assert.equal(buildAnalyticHierarchy(index({parents:[rel('C','P',d,end,'partition')]}),source()).scopes.length,0);
 assert.throws(()=>buildAnalyticHierarchy(index({parents:[rel('C','P'),rel('C','O',late,end)]}),source()),/overlap/i);
});
test('hierarchy adapter exact day bounds intersect both registered geometry and life',()=>{
 const i=index({parents:[rel('C','P','1941-08','1941-09')],geometries:[b('P'),b('O'),b('S'),b('C','1941-08-03','1941-09-11')],lifetimes:[life('P'),life('O'),life('S'),life('C','1941-08-05','1941-09')]});
 const result=buildAnalyticHierarchy(i,source());
 assert.deepEqual(result.relations.map(s=>[s.validFrom,s.validTo]),[['1941-08-05','1941-09-11']]);
});
test('source epoch cache preserves independent relation windows and exact mixed coordinate ties',()=>{
 const s=source({variant:true,owners:[[22,[{from:d,to:'1941-09-03',ids:['P','C']},{from:late,to:'1941-09-06',ids:['P','C']},{from:'1941-09-07',to:end,ids:['P','C']}]]]});
 const r=buildAnalyticHierarchy(index({parents:[rel('C','P')]}),s);
 assert.deepEqual(r.scopes.map(x=>[x.from,x.to,x.bbox]),[[d,'1941-09-03',[1,0,2,1]],[late,late,[1,0,'5/2',1]],['1941-09-05','1941-09-06',[1,0,2,1]],['1941-09-07',end,[1,0,2,1]]]);
 assert.notEqual(r.scopes[0].bbox,r.scopes[3].bbox);
 s.segments[0].points[1][0]=Infinity;assert.throws(()=>buildAnalyticHierarchy(index({parents:[rel('C','P')]}),s),/nonfinite/);
 s.segments[0].points[1][0]='1/0';assert.throws(()=>buildAnalyticHierarchy(index({parents:[rel('C','P')]}),s),/zero rational denominator/);
});
test('exact-day projection retains full scope interval endpoints and inactive structural validation',()=>{
 const i=index({parents:[rel('C','P')]}),s=source({variant:true}),full=buildAnalyticHierarchy(i,s);
 for(const day of ['1941-08-01','1941-09-03','1941-09-04','1941-09-05','1945-01-19','2020-01-01']){const p=buildAnalyticHierarchy(i,s,{projectedDay:day}),active=full.scopes.filter(x=>x.from<=day&&day<=x.to),ids=new Set(active.map(x=>x.relationId));assert.equal(p.projectedDay,day);assert.deepEqual(p.scopes,active);assert.deepEqual(p.relations,full.relations.filter(r=>ids.has(r.id)));assert.equal(p.owners,s.ownerHistories);}
 s.segments[0].points[1][0]=Infinity;assert.throws(()=>buildAnalyticHierarchy(i,s,{projectedDay:'2020-01-01'}),/nonfinite/);assert.throws(()=>buildAnalyticHierarchy(i,source(),{projectedDay:'2020-02-30'}),/invalid/i);
});
test('a signed regional occupation face cannot inherit the administration default owner',()=>{
 const regional={validFrom:late,validTo:end,territorialOwnerId:'S',owner:{name:'Local'},sourceId:'local'};
 const base={phase:'wartime',validFrom:d,validTo:end,occupierId:'O',territorialOwnerId:'P',sourceId:'base'};
 const info=index({occupation:{C:[{...base,regionalOwners:[regional]}]}});
 const owners=[[22,[{from:d,to:'1941-09-03',ids:['P','C']},{from:late,to:end,ids:['S','C']}]]];
 const result=buildAnalyticHierarchy(info,source({owners}));
 assert.deepEqual(result.scopes.map(s=>[s.face,s.parentId,s.to]),[[22,'P','1941-09-03']]);
 const other={...regional,sourceId:'invalid',territorialOwnerId:'unknown'};
 assert.throws(()=>buildAnalyticHierarchy(index({occupation:{C:[{...base,regionalOwners:[other]}]}}),source({owners})),/Unknown regional/);
});

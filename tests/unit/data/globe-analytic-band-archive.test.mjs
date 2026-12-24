import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {streamAnalyticBandArchive,createStreamingAnalyticBandReader,localAnalyticRootKey,packLocalAnalyticCalendar,diffLocalAnalyticCalendars} from '../../../scripts/lib/globe-analytic-band-archive.mjs';
const hash=a=>createHash('sha256').update(JSON.stringify(a)).digest('hex');
function fixture(){
 let arcs=0,ownerReads=0;
 const points=[[-1,-1],[1,-1],[1,1],[-1,1],[-1,-1]],other=[[-1,-1],[1,-1],[1,2],[-1,1],[-1,-1]];
 return {get counts(){return {arcs,ownerReads};},sourceDigest:'fixture',*iterateArcs(){arcs++;yield {id:1,left:10,right:0,points,sourceSha256:hash(points),variants:[{from:'1950-01-01',to:'1950-12-31',points:other,sourceSha256:hash(other)}]};},ownerHistories(){ownerReads++;return new Map([[10,[{from:'1900-01-01',to:'9999-12-31',ids:['A']}]]]);}};
}
test('streamed archive reads each native source once and merges exact ranges across bands',()=>{
 const source=fixture(),stored=new Map(),bounds=[[-90,0],[0,90]],archive=streamAnalyticBandArchive(source,bounds,(key,bytes)=>stored.set(key,bytes),{chunkBytes:300,maxStagedBytes:4096,maxRowBytes:4096,maxSegmentsPerRow:1});
 assert.deepEqual(source.counts,{arcs:1,ownerReads:1});
 assert.equal(archive.manifest.closure.verified,true);
 assert.ok(archive.peakStagedBytes<=4096);
 const reader=createStreamingAnalyticBandReader(archive.manifest,archive.manifestSha256,key=>stored.get(key),{expectedSourceDigest:'fixture'});
 const scope=reader(-2,2);
 assert.equal(scope.closedPlanarVerified,true);
 assert.equal(scope.segments.length,2);
 assert.equal(scope.segments[0].points.length,5);
 const key=archive.manifest.bands[0].chunks[0].sha256,b=Buffer.from(stored.get(key));b[3]^=1;stored.set(key,b);
 assert.throws(()=>reader(-2,2),/transfer mismatch/);
});
test('root-local calendar keys ignore unrelated source revision and distinguish actual dated geometry',()=>{
 const source=fixture(),stored=new Map(),archive=streamAnalyticBandArchive(source,[[-90,90]],(key,bytes)=>stored.set(key,bytes));
 const read=createStreamingAnalyticBandReader(archive.manifest,archive.manifestSha256,key=>stored.get(key),{expectedSourceDigest:'fixture'});
 const scope=read(-2,2),options={from:'1949-01-01',to:'1951-12-31',address:{depth:-4,x:45,y:22},rendererContract:'v1'};
 const rows=packLocalAnalyticCalendar(scope,options);
 assert.deepEqual(rows.map(x=>[x.from,x.to]),[['1949-01-01','1949-12-31'],['1950-01-01','1950-12-31'],['1951-01-01','1951-12-31']]);
 assert.equal(rows[0].key,rows[2].key);
 assert.notEqual(rows[0].key,rows[1].key);
 assert.equal(localAnalyticRootKey({...scope,sourceDigest:'unrelated'},'1949-01-01',options),rows[0].key);
 assert.deepEqual(diffLocalAnalyticCalendars(rows,rows),[]);
 const changed=packLocalAnalyticCalendar(scope,{...options,extraDays:['1951-02-01'],hierarchyForDay:day=>day>='1951-02-01'?'changed':null});
 assert.equal(diffLocalAnalyticCalendars(rows,changed)[0].from,'1951-02-01');
});

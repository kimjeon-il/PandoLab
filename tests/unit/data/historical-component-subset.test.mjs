import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {applyHistoricalLsibDisplay,extendReviewedDisplayStart} from '../../../tools/build/reviewed-border-edition.mjs';
import {assertHistoricalDisplayChanges,assertHistoricalCompiledChanges,historicalComponentSubset,historicalLsibDisplayEvidencePath} from '../../../tools/gis/historical-display-review.mjs';

test('a reviewed earlier opening moves the first compiled period and its selection coverage together',()=>{
 const entityId='source:example',validFrom='1840-01-01',priorStart='1850-01-01';
 const period={validFrom:priorStart,validTo:'1860-12-31'};
 const binding={...period,objectRef:{id:entityId},sourceVersionId:'v',geometryRef:{id:'g',version:1}};
 const entry={entityId,sha256:'a'.repeat(64),coverage:[{...period}]};
 const review={entityId,validFrom,priorStart,descriptorSha256:entry.sha256,sources:['https://one.example','https://two.example']};
 const historicalTimeline={entityId,lifetime:{...period},geometryBindings:[{...binding}],geometryVersions:[{versionId:'v',...period}]};
 const country={entityId,identity:{properties:{metadata:{referenceDate:priorStart,historicalTimeline}}},
  sourceBindings:[{...binding}],timelineRecords:{lifetimes:[{...period}],propertyBindings:[{property:'name',...period}],
   parentRelations:[{parentId:'',...period}],geometryBindings:[{...binding}]}};
 for(const update of [{validFrom:priorStart},{descriptorSha256:'b'.repeat(64)},{sources:review.sources.slice(0,1)}])
  assert.throws(()=>extendReviewedDisplayStart(country,entry,{...review,...update}),/invalid historical display opening/);
 extendReviewedDisplayStart(country,entry,review);
 for(const rows of [entry.coverage,country.sourceBindings,historicalTimeline.geometryBindings,historicalTimeline.geometryVersions,
   [historicalTimeline.lifetime],...Object.values(country.timelineRecords)]){
  assert.equal(rows[0].validFrom,validFrom);
  assert.equal(rows[0].validTo,period.validTo);
 }
 assert.equal(country.identity.properties.metadata.referenceDate,validFrom);
});

test('a dated subset must reconstruct its reviewed donor including omitted islands and holes',()=>{
 const hash=b=>createHash('sha256').update(b).digest('hex');
 const ring=x=>[[x,0],[x+2,0],[x+2,2],[x,2],[x,0]];
 const donor={type:'MultiPolygon',coordinates:[[ring(0),[[.5,.5],[1,1],[1,.5],[.5,.5]]],[ring(4)],[ring(8)]]};
 const before={id:'historical-world:'+hash(JSON.stringify(donor)),version:1};
 const dates={validFrom:'1945-08-17',validTo:'1963-04-30'};
 const binding={...dates,objectRef:{domain:'territorial',id:'T'},sourceVersionId:'v',geometryRef:before};
 const historicalTimeline={entityId:'source:T',geometryVersions:[{versionId:'v',...dates}]};
 const previous={entityId:'T',identity:{properties:{metadata:{historicalTimeline}}},sourceBindings:[binding],
  timelineRecords:{geometryBindings:[{...binding,id:'t'}]},geometries:[{...before,geojson:donor}]};
 const subset=historicalComponentSubset(donor,[1],before);
 assert.deepEqual(subset.geometry.coordinates,[donor.coordinates[0],donor.coordinates[2]]);
 const verify=selection=>{
  const row={...dates,entityId:'T',sourceEntityId:'source:T',sourceVersionId:'v',before,kind:'verified-component-subset',...selection};
  const bytes=gzipSync(JSON.stringify({schemaVersion:1,method:'lsib-historical-common-display',rows:[row]}));
  const sha256=hash(bytes),reference=historicalLsibDisplayEvidencePath(sha256);
  const next=applyHistoricalLsibDisplay(previous,row,{reference,sha256});
  return assertHistoricalCompiledChanges(next,previous,{readDisplayEvidence:path=>path===reference?bytes:null});
 };
 assert.equal(verify(subset),1);
 for(const bad of [[1,1],[2,1],[0,1,2],[3],[]])assert.throws(()=>historicalComponentSubset(donor,bad,before),/selection/);
 const tampered=structuredClone(subset);
 tampered.selection.excluded[0][1][0][1][0]+=0.2;
 assert.throws(()=>verify(tampered),/selection/);
 const missingHole=structuredClone(subset);
 missingHole.geometry.coordinates[0].pop();
 assert.throws(()=>verify(missingHole),/selection/);
});

test('editing a split island keeps the two cuts paired without moving a nearby coast',()=>{
 const edition=(x,y,coast=179.9)=>({entityId:'island',geometryVersions:[{versionId:'v',geometry:{
  type:'MultiPolygon',coordinates:[[[[coast,0],[x,0],[x,1],[coast,0]]],
   [[[-179.9,0],[-y,1],[-y,0],[-179.9,0]]]]}}]});
 const before=edition(180,180);
 assert.doesNotThrow(()=>assertHistoricalDisplayChanges(edition(180,180,179.99995),before));
 assert.throws(()=>assertHistoricalDisplayChanges(edition(180,179.99998),before),/Mismatched date-line/);
 assert.throws(()=>assertHistoricalDisplayChanges(edition(179.99998,179.99998),before),/Lost a paired/);
});

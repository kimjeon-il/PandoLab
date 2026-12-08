import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {assertHistoricalCompiledChanges,historicalLsibDisplayEvidencePath} from '../../../tools/gis/historical-display-review.mjs';
const d=x=>createHash('sha256').update(x).digest('hex');
const shape=n=>({type:'Polygon',coordinates:[[[0,0],[1,0],[1,n],[0,0]]]});
const before={id:'old',version:1},after={id:'new',version:1};const s={objectRef:{domain:'territorial',id:'TEST'},sourceVersionId:'v',validFrom:'1963-12-12',validTo:null,geometryRef:before};
const a={...s,validTo:'2011-07-08',geometryRef:after},b={...s,validFrom:'2011-07-09'};
const sha=g=>d(JSON.stringify([g.type,g.coordinates]));
const gs=[{...before,geojson:shape(1)},{...after,geojson:shape(2)}];
function run({mutate=()=>{},receipt={validFrom:b.validFrom,validTo:null,geometryRef:before}}={}){
const row={entityId:'TEST',sourceEntityId:'state:TEST',sourceVersionId:'v',validFrom:a.validFrom,validTo:a.validTo,previousValidFrom:s.validFrom,before,after,geometry:gs[1].geojson,kind:'verified-component-reuse',method:'historic counterpart sync',preservedTail:receipt};
const ec=gzipSync(JSON.stringify({schemaVersion:1,method:'lsib-historical-common-display',rows:[row]})),h=d(ec),p=historicalLsibDisplayEvidencePath(h);
const v={versionId:'v',validFrom:s.validFrom,validTo:null,historicalProvenance:{historicalLsibDisplay:[{validFrom:a.validFrom,validTo:a.validTo,source:{reference:p,sha256:h},previousGeometrySha256:sha(gs[0].geojson),geometrySha256:sha(gs[1].geojson)}]}};
const mk=rows=>({entityId:'TEST',identity:{properties:{metadata:{historicalTimeline:{entityId:'state:TEST',geometryVersions:[v]}}}},sourceBindings:structuredClone(rows),timelineRecords:{geometryBindings:structuredClone(rows)},geometries:gs});
const old=mk([s]),next=mk([a,b]);mutate(next);return assertHistoricalCompiledChanges(next,old,{readDisplayEvidence:ref=>ref===p?ec:null});
}
assert.equal(run(),1);
assert.throws(()=>run({mutate:x=>x.sourceBindings.pop()}),/Historical LSIB/);
assert.throws(()=>run({mutate:x=>x.timelineRecords.geometryBindings.pop()}),/Historical LSIB/);
assert.throws(()=>run({mutate:x=>x.sourceBindings[1].geometryRef=after}),/Historical LSIB/);
assert.throws(()=>run({mutate:x=>x.sourceBindings[1].validFrom='2011-07-10'}),/Historical LSIB/);
assert.throws(()=>run({mutate:x=>x.sourceBindings[1].objectRef.id='OTHER'}),/Historical LSIB/);
assert.throws(()=>run({receipt:null}),/Historical LSIB/);



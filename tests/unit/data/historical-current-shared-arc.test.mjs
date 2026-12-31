import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {assertHistoricalCompiledChanges,historicalLsibDisplayEvidencePath} from '../../../tools/gis/historical-display-review.mjs';

const digest=x=>createHash('sha256').update(x).digest('hex');
const oldArc=[[0,0],[0.5,0.1],[1,0]], fixedArc=[[0,0],[0.5,0],[1,0]], retained=[[1,1],[0,1],[0,0]];
const shape=(a,b)=>({type:'Polygon',coordinates:[[...a,...b]]});
const before={id:'old',version:1},after={id:'new',version:1};
const original={objectRef:{domain:'territorial',id:'TEST'},sourceVersionId:'v',validFrom:'1963-12-12',validTo:null,geometryRef:before};
const next={...original,geometryRef:after};
const shapeHash=g=>digest(JSON.stringify([g.type,g.coordinates]));
function run({corrected=shape(fixedArc,retained),oldLine=oldArc,line=fixedArc,kind='verified-shared-boundary-correction',changedStart=next.validFrom}={}){
 const b={...next,validFrom:changedStart},a=shape(oldArc,retained);
 const row={entityId:'TEST',sourceEntityId:'source:TEST',sourceVersionId:'v',validFrom:b.validFrom,validTo:null,before,after,geometry:corrected,kind,removedArc:oldLine,sharedArc:line};
 const bytes=gzipSync(JSON.stringify({schemaVersion:1,method:'lsib-historical-common-display',rows:[row]})),hash=digest(bytes),reference=historicalLsibDisplayEvidencePath(hash);
 const v={versionId:'v',validFrom:original.validFrom,validTo:null,historicalProvenance:{historicalLsibDisplay:[{validFrom:b.validFrom,validTo:null,source:{reference,sha256:hash},previousGeometrySha256:shapeHash(a),geometrySha256:shapeHash(corrected)}]}};
 const make=(r,g)=>({entityId:'TEST',identity:{properties:{metadata:{historicalTimeline:{entityId:'source:TEST',geometryVersions:[v]}}}},sourceBindings:[r],timelineRecords:{geometryBindings:[r]},geometries:[{...r.geometryRef,geojson:g}]});
 return assertHistoricalCompiledChanges(make(b,corrected),make(original,a),{readDisplayEvidence:ref=>ref===reference?bytes:null});
}
assert.equal(run(),1);
assert.throws(()=>run({corrected:shape(fixedArc,[[1,1],[0,2],[0,0]])}),/Historical LSIB/);
assert.throws(()=>run({oldLine:[[0,0],[0.5,0.2],[1,0]]}),/Historical LSIB/);
assert.throws(()=>run({kind:'verified-component-reuse'}),/Historical LSIB/);
assert.throws(()=>run({changedStart:'1964-01-01'}),/Historical LSIB/);

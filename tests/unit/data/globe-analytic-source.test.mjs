import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readAnalyticNativeSource, encodeAnalyticBand, decodeAnalyticBand, nextAnalyticDay, certifyAnalyticSource, analyticCalendar, analyticEpochKey, analyticSourceDelta} from '../../../scripts/lib/globe-analytic-source.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture({missingArc=false}={}) {
  const data = new Map();
  const files = {
    vertex: [[-2, -1], [2, -1], [2, 1], [-2, 1], ['0','1/3']],
    run: [[0,1,2], [2,3,0], [0,4,2]],
    arc: [[1,11,0,[1,2]], [2,22,0,[-2,-1]]],
    owner: [[11,'1900-01-01','1999-12-31',['A']], [22,'2000-01-01','9999-12-31',['B']]],
  };
  const chunks = {};
  for (const [kind, rows] of Object.entries(files)) {
    const file = kind + '/00000.json';
    const bytes = Buffer.from(JSON.stringify(rows));
    data.set(file, bytes);
    chunks[kind] = [{file, sha256:sha(bytes), count:rows.length}];
  }
  const variants = Buffer.from(JSON.stringify([[1,'1950-01-01','1950-12-31',missingArc?[3]:[3,2]]]));
  data.set('variants.json', variants);
  data.set('manifest.json', Buffer.from(JSON.stringify({schemaVersion:2,parent:'world',chunks,variants:sha(variants)})));
  return data;
}
test('analytic source retains exact raw paths and date variants in both readers', () => {
  const data = fixture();
  const source = threshold => readAnalyticNativeSource(path => data.get(path), {root:'',packedThreshold:threshold});
  const compact = source(0);
  const normal = source(100);
  assert.deepEqual([...compact.iterateArcs()], [...normal.iterateArcs()]);
  const one = [...compact.iterateArcs()][0];
  assert.deepEqual(one.variants[0].points[1], ['0','1/3']);
  assert.equal(one.variants[0].sourceSha256, sha(JSON.stringify(one.variants[0].points)));
  assert.deepEqual([...compact.ownerHistories().keys()], [11,22]);
});
test('analytic band retains remote ray source segments and verifies transfer', () => {
  const data = fixture();
  const source = readAnalyticNativeSource(path => data.get(path), {root:'',packedThreshold:0});
  const band = source.readBands(-0.2,0.2);
  assert.ok(band.segments.some(segment => segment.points.some(point=>point[0]===-2)));
  assert.ok(band.segments.some(segment => segment.points.some(point=>point[0]===2)));
  const encoded = encodeAnalyticBand(band);
  assert.deepEqual(decodeAnalyticBand(encoded.bytes,encoded.spec), band);
  const corrupted = Buffer.from(encoded.bytes); corrupted[3] ^= 1;
  assert.throws(()=>decodeAnalyticBand(corrupted,encoded.spec), /digest/);
  assert.equal(nextAnalyticDay('2000-02-28'),'2000-02-29');
  assert.equal(nextAnalyticDay('9999-12-31'),null);
});

test('analytic native endpoint certificate and epoch keys are exact and scoped', () => {
  const data=fixture();
  const source=readAnalyticNativeSource(path=>data.get(path),{root:'',packedThreshold:0});
  const certificate=certifyAnalyticSource(source);
  assert.equal(certificate.verified,true);
  assert.match(certificate.scope,/not overlap-free/);
  const band=source.readBands(-1,1,{closure:certificate});
  assert.equal(band.closedPlanarVerified,true);
  assert.deepEqual(analyticCalendar(band),['1900-01-01','1950-01-01','1951-01-01','2000-01-01']);
  const before=analyticEpochKey(band,'1949-12-31');
  assert.notEqual(before,analyticEpochKey(band,'1950-01-01'));
  assert.equal(before,analyticEpochKey(band,'1951-01-01'));
  const unrelated={...band,sourceDigest:'different'};
  assert.ok(analyticSourceDelta(band,unrelated).every(r=>!r.changed));
  const changed={...band,ownerHistories:new Map(band.ownerHistories)};
  changed.ownerHistories.set(11,[{from:'1900-01-01',to:'1999-12-31',ids:['C']}]);
  assert.ok(analyticSourceDelta(band,changed).some(r=>r.changed));
});

test('analytic closure rejects an exact open active ring',()=>{
  const data=fixture({missingArc:true});
  const source=readAnalyticNativeSource(path=>data.get(path),{root:'',packedThreshold:0});
  const cert=certifyAnalyticSource(source);
  assert.equal(cert.verified,false);
  assert.ok(cert.issues.some(x=>x.reason==='nonzero exact endpoint incidence'));
  assert.equal(source.readBands(-1,1,{closure:cert}).closedPlanarVerified,false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { neutralLandAsset, selectPhysicalLandAsset } from '../../../src/data/physical-land-patch.js';
import { parseTemporal } from '../../../src/document/temporal.js';

const base={sha256:'base'}, a={sha256:'prior'}, b={sha256:'following'};
const periods=[
  {validFrom:'1922-01-01',validTo:'1925-05-12',asset:a},
  {validFrom:'1925-05-13',validTo:'1929-12-31',asset:b},
];

test('month views choose the coast active on the last day; day queries keep exact boundaries',()=>{
  assert.equal(neutralLandAsset(base,periods,'1925-04'),a);
  assert.equal(neutralLandAsset(base,periods,'1925-05-12'),a);
  assert.equal(neutralLandAsset(base,periods,'1925-05-13'),b);
  assert.equal(neutralLandAsset(base,periods,'1925-05'),b);
  assert.equal(neutralLandAsset(base,periods,parseTemporal('1925-05')),b);
  assert.equal(neutralLandAsset(base,periods,'1930-01'),base);
});

test('the selector still rejects genuine simultaneous coast periods',()=>{
  const overlap=[periods[0],{...periods[1],validFrom:'1925-05-01'}];
  assert.throws(()=>neutralLandAsset(base,overlap,'1925-05-12'),/Overlapping neutral land coast periods/);
  assert.equal(neutralLandAsset(base,overlap,'1925-05'),b);
});

test('the modern coast transition uses the same exact-day and month-end rule',()=>{
  const modern={validFrom:'2026-11-15',asset:b};
  assert.equal(selectPhysicalLandAsset(base,modern,null,'2026-11-14'),base);
  assert.equal(selectPhysicalLandAsset(base,modern,null,'2026-11-15'),b);
  assert.equal(selectPhysicalLandAsset(base,modern,null,'2026-11'),b);
});

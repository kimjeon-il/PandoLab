import test from 'node:test';
import assert from 'node:assert/strict';
import {contentHash} from '../../../tools/data/library-content.mjs';
import {worldDirectory,worldIndexPath,prepareTerritoryWrite,assertTerritoryWrite} from '../../../tools/data/territory-catalog.mjs';

const face=worldDirectory+'faces/world/manifest.json';
const original='assets/data/territorial-entities/source/countries/source-A.json';
const generated='assets/data/territories/observations/source-A.json.gz';
const bytes=x=>Buffer.from(JSON.stringify(x));
function fixture(){
  const index={
    sourceCatalog:{entities:[],views:[],snapshots:[],lineages:[]},
    entities:[{entityId:'A'},{entityId:'BBB'}],
    readIndex:{
      identities:[{id:'A',properties:{metadata:{historicalTimeline:{sourceEntityIds:['source:A','source:former']}}}},
        {id:'BBB',properties:{metadata:{historicalTimeline:{entityId:'BBB',sourceEntityIds:['source:B']}}}}],
      records:{geometryBindings:[{validFrom:'1910',validTo:'1915',geometryRef:{id:'shared'}}]}
    },
    sourceIdentities:[{projectEntityId:'A',sourceEntityIds:['source:A','source:former'],sourceFeatureIds:['A']},
      {projectEntityId:'retired',sourceEntityIds:['source:retired'],sourceFeatureIds:[]}]
  };
  const before=new Map([[worldIndexPath,bytes(index)],[original,bytes({title:'survey'})],[face,bytes({parent:'world'})]]);
  const baseline=Object.fromEntries([...before].map(([path,b])=>[path,{sha256:contentHash(b)}]));
  function save(files){
    prepareTerritoryWrite(files,baseline,path=>before.get(path));
    for(const [p,b] of files){before.set(p,b);baseline[p]={sha256:contentHash(b)}}
    return JSON.parse(before.get(worldIndexPath));
  }
  return {index,before,baseline,save,receipt:p=>baseline[p]?.sha256};
}

test('territorial catalog reconciles native and historical owners once, preserving dates and original evidence',()=>{
  const {index,before,save,receipt}=fixture();
  const files=new Map([[worldIndexPath,before.get(worldIndexPath)]]);
  const merged=save(files);
  assert.deepEqual([...files.keys()],[worldIndexPath]);
  assert.deepEqual(merged.readIndex,index.readIndex);
  assert.deepEqual(merged.sourceCatalog,index.sourceCatalog);
  assert.deepEqual(merged.sourceIdentities.map(x=>x.sourceEntityIds),[['source:A','source:former'],['source:B']]);
  assert.deepEqual(merged.sourceIdentities[0].originals,[{entityId:'source:A',sha256:receipt(original)}]);
  assertTerritoryWrite(merged,receipt);
  save(files);
  assert.equal(files.size,0);
});

test('two regimes can cite one original while a directly authored territory needs no file',()=>{
  const {index,save,receipt}=fixture();
  const timeline=index.readIndex.identities[1].properties.metadata.historicalTimeline;
  timeline.sourceEntityIds=['source:A'];
  index.entities.push({entityId:'CCC'});
  index.readIndex.identities.push({id:'CCC',properties:{metadata:{historicalTimeline:{sourceEntityIds:['source:direct']}}}});
  const write=()=>save(new Map([[worldIndexPath,bytes(index)]]));
  const merged=write();
  const [first,second,direct]=merged.sourceIdentities;
  assert.deepEqual(first.originals,second.originals);
  assert.deepEqual(direct.originals,[]);
  assertTerritoryWrite(merged,receipt);
  timeline.sourceEntityIds.push('source:A');
  assert.throws(write,/invalid territory provenance/);
  timeline.sourceEntityIds=['BBB'];
  assert.throws(write,/invalid territory provenance/);
});

test('a face or source change updates the same catalog and rejects a stale publication',()=>{
  const {save,receipt,baseline,before}=fixture();
  const run=worldDirectory+'faces/world/run/00001.json',raw=bytes([[1,2]]);
  const manifest=bytes({schemaVersion:2,parent:'world',chunks:{run:[{file:'run/00001.json',sha256:contentHash(raw)}]}});
  const files=new Map([[face,manifest],[run,raw]]);
  const first=save(files);
  assert.equal(first.worldFacesSha256,receipt(face));
  assert.equal(files.size,3);
  const second=save(new Map([[original,bytes({title:'new source'})]]));
  assert.throws(()=>assertTerritoryWrite(first,receipt),/Incomplete/);
  assertTerritoryWrite(second,receipt);
  assert.throws(()=>save(new Map([[generated,Buffer.from('detached')]])),/independently/);
  assert.throws(()=>save(new Map([[worldDirectory+'faces/world/run/00001.json',bytes([])]])),/manifest/);
  assert.throws(()=>save(new Map([[face,bytes({...JSON.parse(manifest),history:{}})],[run,bytes([])]])),/does not match/);
  assert.throws(()=>prepareTerritoryWrite(new Map(),baseline,p=>before.get(p),new Set([original])),/previously linked/);
  second.sourceIdentities[0].sourceEntityIds=['source:wrong'];
  assert.throws(()=>save(new Map([[worldIndexPath,bytes(second)]])),/Ambiguous/);
});

test('one catalog binds observation bytes and preserves the displayed timeline',()=>{
  const {save,receipt}=fixture();
  const index=save(new Map([[original,bytes({title:'old'})]]));
  const packed=Buffer.from('observation');
  index.sourceCatalog.entities.push({entityId:'source:A',file:'source-A.json.gz',sha256:contentHash(packed)});
  assert.throws(()=>save(new Map([[worldIndexPath,bytes(index)]])),/independently/);
  const files=new Map([[original,bytes({title:'survey 2'})],[generated,packed],[worldIndexPath,bytes(index)]]);
  const saved=save(files);
  assert.equal(saved.sourceCatalog.entities[0].sha256,receipt(generated));
  assert.deepEqual(saved.readIndex,index.readIndex);
  assertTerritoryWrite(saved,receipt);
  delete index.sourceCatalog;
  assert.throws(()=>save(new Map([[worldIndexPath,bytes(index)]])),/Missing integrated/);
});

import {createHash} from 'node:crypto';
import {createMapRecordRecipe} from './map-build-recipes.mjs';

// One-time transition from the publicly verified 264bd41 deployment. These
// fingerprints identify the reviewed, equivalent leaf producers on both
// sides of the refactor. Parent checkpoints have changed format and cannot
// be moved. Remove this transition after its first verified Pages release.
const oldSources='4ea853f9d24f61a08d3b83d804f378b8237247c89de35c7ebec9cf96d68facbe';
const oldWasm='2f529d69f2101c9e273fbd15d2917d00a6a7472faa4dc48e4248d84e0afed6b7';
const oldTools='2549f40d4223eeb7ee729ae144be53d323920ef98994f1edbed27323e27ce47b';
const oldD3='4cdf92091ed0cfdd8b862af1c6d4744bd0458e746b92c1bbd5403a1143ecd538';
const reviewed={
  'resolved-polygon':'c56f3ab57779ebe1e8210c9596ef729e5dc62d394bcccc2cb16bb95b31b04576',
  'country-mesh':'5a5645a5d1814e969c540bc9e9469c40677c322eda269dba197625b97565d89f',
  'physical-mesh':'5a5645a5d1814e969c540bc9e9469c40677c322eda269dba197625b97565d89f',
  'lake-mesh':'5a5645a5d1814e969c540bc9e9469c40677c322eda269dba197625b97565d89f',
  'border-contact':'62b310ffcc3acc1acb940aca46d0ccc64535d51acb3a384c50c4724b4bdb34b7',
  'border-view':'22bdb662b9f4028a0fb85484f1cf88e512adea286bd665a5514ffe2c4efbed35',
  'border-lines':'22bdb662b9f4028a0fb85484f1cf88e512adea286bd665a5514ffe2c4efbed35',
  'border-slices':'a5ec892562b473321ffea063b01afa02ed6ecc5cd905653171d2a84733eb373b',
  'border-membership':'a5ec892562b473321ffea063b01afa02ed6ecc5cd905653171d2a84733eb373b',
  'border-phase':'a5ec892562b473321ffea063b01afa02ed6ecc5cd905653171d2a84733eb373b',
  'coast-parts':'3c1cc4078831cfe2f9ac328d9f0629d338e6286ca2ed6e962fc4f714ce69a575',
  'coast-group':'3c1cc4078831cfe2f9ac328d9f0629d338e6286ca2ed6e962fc4f714ce69a575',
  'coast-view':'3c1cc4078831cfe2f9ac328d9f0629d338e6286ca2ed6e962fc4f714ce69a575',
  'label-anchor':'1ab179d5496a0c5498e92da9785f8104afd7d660a334aeb21fe0ec49b72af9d9',
  'country-cell':'bc181c2c011109d808652d5b8d9d427a9347ec462bff2758cc5ed261a29278fd',
  'stroke-gzip':'2cd3e4c8013f5c6a94334d37277c4f7060e84860b4a38ff348ad4009dccd3ace',
  'stroke-chunks':'48db8275332e2bb26d83829e4f146c4a73f7b4c7a688bf11d4d2209f4a306d8e',
  'border-packets':'cb0cf60a35a86e97ad6068999a7f46c6128819d9c1b9638c8d18d2d5ab932147',
  'bound-strokes':'cb0cf60a35a86e97ad6068999a7f46c6128819d9c1b9638c8d18d2d5ab932147',
  'physical-chunks':'81f41dac70e9aa5ebae3179449cffa9dcd0ad098e62927a1a11b6053a5320308',
  'lake-chunks':'541248394d1b62d3a27de4152c8031976f9dddd69a53b080a71ef2e1467bf30a',
  'historical-country':'f728ebbf901dded2cf7ba09c7ada6e271f61d586d169527cfbfdbc525229cc5a',
};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function previousMapRecipe(read,wasm,tools){
  if(wasm!==oldWasm||tools!==oldTools||hash(read('assets/js-vendor/d3.min.js'))!==oldD3)return null;
  const current=createMapRecordRecipe(read,{calculation:'transition',zlib:'transition'});
  const previous=hash(JSON.stringify([oldSources,oldWasm,oldD3,process.versions.zlib]));
  const proven=new Set(Object.keys(reviewed).filter(kind=>reviewed[kind]===current(kind)));
  return kind=>proven.has(kind)?previous:null;
}

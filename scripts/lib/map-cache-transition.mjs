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
  'country-mesh':'768f09105ce83b7e2986a58283aa948411231b47b4520c499438a025a6158359',
  'physical-mesh':'768f09105ce83b7e2986a58283aa948411231b47b4520c499438a025a6158359',
  'lake-mesh':'768f09105ce83b7e2986a58283aa948411231b47b4520c499438a025a6158359',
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
  'physical-chunks':'f466e2e9a6f9286e2f760f1946eb1c8b51613a7f222e2a80397db91fda27913b',
  'lake-chunks':'1101140f1c385070c9767d2355a436a1e14f95e76b6e66c1fbbb63aa87b35b7d',
  'historical-country':'9cbb8adf2597fc0337496a6eeb2e4077f38807b5b4d0ef57253b3f6b8548e0ab',
};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function previousMapRecipe(read,wasm,tools){
  if(wasm!==oldWasm||tools!==oldTools||hash(read('assets/js-vendor/d3.min.js'))!==oldD3)return null;
  const current=createMapRecordRecipe(read,{calculation:'transition',zlib:'transition'});
  const previous=hash(JSON.stringify([oldSources,oldWasm,oldD3,process.versions.zlib]));
  const proven=new Set(Object.keys(reviewed).filter(kind=>reviewed[kind]===current(kind)));
  return kind=>proven.has(kind)?previous:null;
}

import test from 'node:test';

import assert from 'node:assert/strict';

import {hydroLakeDisplayMinZoom} from '../../../src/map/map-display-zoom.js';

import {hydroDisplayReview,applyReviewedHydroReaches} from '../../../tools/gis/hydro-display-review.mjs';

test('reviewed Hydro source cuts and traced centerlines preserve unrelated reaches and junctions',()=>{
 const sourceSha256='a'.repeat(64),sources=[{specification:{datasetCode:'af',files:[{file:'af.shp',sha256:sourceSha256}]}}];
 const inside=[[0,0],[0.0005,0.01],[0.01,0.02]];
 const region={datasetCode:'af',sourceSha256,exclusions:[{systemId:'20',reachIds:[2],evidence:['review']}],
  replacements:[{id:3,systemId:'20',evidence:['review'],sourceStart:inside[0],sourceEnd:inside.at(-1),coordinates:inside}]};
 const review=hydroDisplayReview({version:1,regions:[region]},sources).get('af');
 const reaches=[{id:1,next:2,mainRiver:20,endorheic:true},{id:2,next:3,mainRiver:20,endorheic:true},
  {id:3,next:4,mainRiver:20,width:1.1,parts:[[[0,0],[0,0.01],[0.01,0.02]]]},
  {id:4,next:0,mainRiver:20,parts:[[[0.01,0.02],[0.02,0.04]]]}];
 const [first,redrawn,untouched]=applyReviewedHydroReaches(reaches,review);
 assert.equal(first.next,0);assert.equal(redrawn.width,1.1);assert.deepEqual(redrawn.parts,[inside]);
 assert.equal(untouched,reaches[3]);assert.deepEqual(redrawn.parts[0].at(-1),untouched.parts[0][0]);
 assert.throws(()=>applyReviewedHydroReaches([{...reaches[0],endorheic:false},...reaches.slice(1)],review),/outward-draining/);
 assert.throws(()=>applyReviewedHydroReaches([reaches[0],{...reaches[1],mainRiver:99}],review),/another source system/);
 const moved={...region,replacements:[{...region.replacements[0],coordinates:[...inside.slice(0,-1),[0.01,0.03]]}]};
 assert.throws(()=>applyReviewedHydroReaches(reaches,hydroDisplayReview({version:1,regions:[moved]},sources).get('af')),/disconnects its downstream/);
});

test('lake display zoom weighs both surface area and effective width',()=>{
 assert.equal(hydroLakeDisplayMinZoom(82078,53),2,'a broad large lake opens at the first stage');
 assert.equal(hydroLakeDisplayMinZoom(19427,26),2,'a Great Lake remains visible at the first stage');
 assert.equal(hydroLakeDisplayMinZoom(19427,8),4,'equal area does not put a long narrow lake at the same zoom');
 assert.equal(hydroLakeDisplayMinZoom(485,10),4,'a medium lake waits despite sufficient width');
 assert.equal(hydroLakeDisplayMinZoom(1247,5),5,'a narrow lake waits for the finest existing stage');
 assert.equal(hydroLakeDisplayMinZoom(20,2),5,'small lakes retain their finest-stage display');
});

test('reviewed IGN hydro credit displays and clears the official license link',async()=>{
 const {presentReviewedHydroCredit}=await import('../../../src/ui/hydro-credit.js');
 const license='https://www.ign.es/resources/licencia/Condiciones_licenciaUso_IGN.pdf';
 const url='https://api-features.idee.es/collections/standingwater/items/ES030HYSWTS0000000924086?f=json';
 const link={hidden:true,textContent:'',removeAttribute(attribute){delete this[attribute];}};
 const valid={sources:{reviewedIgnStandingWater:{lakes:[{source:{license,url}}]}}};
 const unrelated={sources:{reviewedIgnStandingWater:{lakes:[{source:{license,url:'https://example.com/other-source'}}]}}};
 const missingLicense={sources:{reviewedIgnStandingWater:{lakes:[{source:{url}}]}}};
 for(const absent of [undefined,{},unrelated,missingLicense,null]){
  presentReviewedHydroCredit(link,valid);
  assert.equal(link.hidden,false);
  assert.match(link.textContent,/Obra derivada de IGR-HI v0 2019 CC-BY 4\.0 Instituto Geográfico Nacional de España/);
  assert.equal(link.href,license);
  presentReviewedHydroCredit(link,absent);
  assert.equal(link.hidden,true);
  assert.equal(link.textContent,'');
  assert.equal(link.href,undefined);
 }
});


test('reviewed ESA and IGN hydro credits coexist and clear independently',async()=>{
 const {presentReviewedHydroCredit}=await import('../../../src/ui/hydro-credit.js');
 const license='https://www.ign.es/resources/licencia/Condiciones_licenciaUso_IGN.pdf';
 const url='https://api-features.idee.es/collections/standingwater/items/ES030HYSWTS0000000924086?f=json';
 const doi='https://doi.org/10.5281/zenodo.7254221';
 const tile='https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N39E018_Map.tif';
 const link=()=>({hidden:true,textContent:'',removeAttribute(attribute){delete this[attribute];}});
 const ignLink=link(),esaLink=link(),esaLicense=link();
 const ign={reviewedIgnStandingWater:{lakes:[{source:{url,license}}]}};
 const esa={reviewedEsaWorldCoverLakeIslands:{doi,tile,license:'https://creativecommons.org/licenses/by/4.0/',cut:{islands:[{name:'Mali'}]}}};
 const both={sources:{...ign,...esa}};
 presentReviewedHydroCredit(ignLink,both,esaLink,esaLicense);
 assert.equal(ignLink.hidden,false);
 assert.equal(ignLink.href,license);
 assert.equal(esaLink.hidden,false);
 assert.equal(esaLink.href,doi);
 assert.match(esaLink.textContent,/Prespa island outlines adapted from.*ESA WorldCover project 2021.*Copernicus Sentinel data/);
 assert.equal(esaLicense.textContent,'CC BY 4.0');
 assert.equal(esaLicense.href,'https://creativecommons.org/licenses/by/4.0/');
 const forged={...esa.reviewedEsaWorldCoverLakeIslands,tile:'https://example.test/mock.tif'};
 presentReviewedHydroCredit(ignLink,{sources:{...ign,reviewedEsaWorldCoverLakeIslands:forged}},esaLink,esaLicense);
 assert.equal(esaLicense.href,undefined);
 assert.equal(ignLink.hidden,false);
 assert.deepEqual([esaLink.hidden,esaLink.textContent,esaLink.href],[true,'',undefined]);
 presentReviewedHydroCredit(ignLink,{sources:esa},esaLink,esaLicense);
 assert.deepEqual([ignLink.hidden,ignLink.textContent,ignLink.href],[true,'',undefined]);
 assert.equal(esaLink.href,doi);
 presentReviewedHydroCredit(ignLink,null,esaLink,esaLicense);
 assert.deepEqual([esaLink.hidden,esaLink.textContent,esaLink.href],[true,'',undefined]);
 assert.deepEqual([esaLicense.hidden,esaLicense.textContent,esaLicense.href],[true,'',undefined]);
});

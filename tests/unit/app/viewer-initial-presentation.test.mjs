import test from 'node:test';
import assert from 'node:assert/strict';
import {createViewerInitialPresentation} from '../../../src/app/viewer-initial-presentation.js';

test('initial globe drafts cannot certify readiness; the accepted canonical generation publishes once',()=>{
 let current=true,published=0;
 const first=createViewerInitialPresentation({onPresented:()=>published++});
 const stale=first.track(()=>current);
 assert.equal(stale.accept(1),false);
 assert.equal(first.observe({mapReady:false,phase:'territories'},1),false);
 assert.equal(first.hasPresented(),false);
 const request=first.track(()=>true);
 current=false;
 assert.equal(stale.accept(1),false);
 assert.equal(request.accept(2),false);
 assert.equal(first.observe({mapReady:true},1),false);
 assert.equal(first.observe({mapReady:false,phase:'globe'},2),false);
 assert.equal(first.observe({mapReady:true},2),true);
 assert.equal(first.hasPresented(),true);
 assert.equal(first.observe({mapReady:true},2),false);
 assert.equal(published,1);
 first.dispose();
});

test('a canonical frame observed before its accepted document can publish only after admission',()=>{
 let published=0;
 const first=createViewerInitialPresentation({onPresented:()=>published++});
 const request=first.track(()=>true);
 assert.equal(first.observe({mapReady:true},3),false);
 assert.equal(published,0);
 assert.equal(request.accept(3),true);
 assert.equal(published,1);
});

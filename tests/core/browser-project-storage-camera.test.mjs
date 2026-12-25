import test from 'node:test';import assert from 'node:assert/strict';import {createViewerViewStorage} from '../../src/data/browser-project-storage.js';
test('Viewer persists the camera position but never saves or restores zoom, including legacy records',async()=>{
 let camera={projection:'globe',center:[20,30],zoom:9,bearing:10,pitch:0,roll:0};let persisted;
 const owner=createViewerViewStorage({storage:{readCamera:async()=>camera,writeCamera:async(id,pose)=>{persisted={id,pose};}},projectId:'world',dataRevision:'rev'});
 assert.deepEqual(await owner.readCamera(),{globeRotation:[-20,-30,0],bearing:10,pitch:0,roll:0});
 await owner.writeCamera(camera);assert.deepEqual(persisted,{id:'world',pose:{projection:'globe',center:[20,30],bearing:10,pitch:0,roll:0}});
 camera=persisted.pose;assert.deepEqual(await owner.readCamera(),{globeRotation:[-20,-30,0],bearing:10,pitch:0,roll:0});
});

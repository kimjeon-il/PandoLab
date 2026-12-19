import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {buildHistoryPreviewBounds} from '../../../scripts/lib/history-preview-bounds.mjs';
import {createHistoryShapeInspection} from '../../../src/document/history-shape-inspection.js';
import {historyGeometryBounds,historyPreviewFrame,rankHistoryNeighbors,traceHistoryPolygon}
  from '../../../src/geometry/history-preview-geometry.js';

const ref=id=>({domain:'territorial',id});
const interval=(id,validFrom,validTo)=>({objectRef:ref(id),validFrom,validTo});
const binding=(id,validFrom,validTo,shape)=>({...interval(id,validFrom,validTo),geometryRef:{id:shape,version:1}});
const identity=id=>({id,properties:{name:id}});

test('history inspection keeps exact day handoffs and joins only adjacent identical shapes',()=>{
  const model=createHistoryShapeInspection({
    geometryAssets:['alpha','beta','gamma'].map(id=>({id,version:1,contentSha256:id})),
    readIndex:{
      identities:['subject','oldNeighbor','newNeighbor','parent'].map(identity),
      records:{
        lifetimes:[interval('subject','1918-10-01','1918-11-30'),interval('oldNeighbor','1918-10-01','1918-10-28'),
          interval('newNeighbor','1918-10-29',null),interval('parent','1918-10-01',null)],
        geometryBindings:[binding('subject','1918-10-01','1918-10-15','alpha'),
          binding('subject','1918-10-16','1918-10-29','alpha'),binding('subject','1918-10-31','1918-11-30','alpha'),
          binding('oldNeighbor','1918-10-01','1918-10-28','beta'),binding('newNeighbor','1918-10-29',null,'gamma'),
          binding('parent','1918-10-01',null,'alpha')],
        parentRelations:[{...interval('subject','1918-10-01',null),parentId:'parent'}],
        propertyBindings:[],
      }
    }
  });
  assert.deepEqual(model.periods('subject').map(row=>[row.validFrom,row.validTo]),
    [['1918-10-01','1918-10-29'],['1918-10-31','1918-11-30']]);
  assert.deepEqual(model.candidates('subject','1918-10-28').map(row=>row.id),['oldNeighbor']);
  assert.deepEqual(model.candidates('subject','1918-10-29').map(row=>row.id),['newNeighbor']);
});

test('history previews keep a narrow date-line frame and a slightly separated neighbor',()=>{
  const polygon={type:'Polygon',coordinates:[
    [[179,0],[-179,0],[-179,2],[179,2],[179,0]],
    [[179.5,.5],[-179.5,.5],[-179.5,1.5],[179.5,1.5],[179.5,.5]],
  ]};
  const bounds=historyGeometryBounds(polygon);
  const frame=historyPreviewFrame(bounds);
  assert.ok(frame.extent[2]-frame.extent[0]<6);
  const neighbors=rankHistoryNeighbors(frame,bounds,[
    {id:'close',boxes:[[-178.96,0,-178.8,2]]},{id:'far',boxes:[[15,0,16,2]]},
  ]);
  assert.deepEqual(neighbors.map(row=>row.id),['close']);
  const rings=[];
  const context={moveTo(x){rings.push([x]);},lineTo(x){rings.at(-1).push(x);},closePath(){}};
  traceHistoryPolygon(context,frame,polygon);
  assert.equal(rings.length,2);
  assert.ok(rings.flat().every(x=>x>0&&x<frame.width));
});

test('history bounds read a day-only geometry without fetching already decoded shapes',()=>{
  const first={type:'Polygon',coordinates:[[[1,1],[2,1],[2,3],[1,1]]]};
  const short={type:'Polygon',coordinates:[[[1,1],[4,1],[4,3],[1,1]]]};
  const digest=buffer=>createHash('sha256').update(buffer).digest('hex');
  const asset=(id,geometry)=>{
    const decoded=Buffer.from(JSON.stringify(geometry)), bytes=gzipSync(decoded);
    return {bytes,spec:{id,version:1,file:id+'.json.gz',sha256:digest(bytes),
      contentSha256:digest(decoded),compressedBytes:bytes.length,decodedBytes:decoded.length}};
  };
  const current=asset('current',first),day=asset('day',short);
  const bounds=buildHistoryPreviewBounds({
    geometryAssets:[current.spec,day.spec],
    readIndex:{records:{geometryBindings:[binding('subject','1918-10-30',null,'current'),
      binding('subject','1918-10-29','1918-10-29','day')]}}
  },[{asset:current.spec,geometry:first}],files=>{
    assert.deepEqual(files,['day.json.gz']);
    return new Map([[day.spec.file,day.bytes]]);
  });
  assert.deepEqual(bounds.bounds[day.spec.contentSha256],[[1,1,4,3]]);
});

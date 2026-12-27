import {createInterface} from 'node:readline';
import {edition,channelHead,requireAncestor} from './library-editions.mjs';
import {contentHash} from './library-content.mjs';

function handle({op,revision,path,record}){
  if(op==='reports')return channelHead('reports');
  if(op==='ancestor'){requireAncestor(record,revision);return true;}
  if(op==='head')return channelHead('work/active');
  const view=edition(revision);
  if(op==='prefetch'){
    view.prefetch(path.map(key=>view.index.files[key].stored));
    return true;
  }
  if(op==='stored')return view.read(path);
  if(op==='index')return view.index.files;
  if(op==='parent')return view.parent;
  if(op==='record')return view.reviewRecords?.includes(record)?revision:null;
  if(op==='catalog'){
    const files=view.index.files,prefix='assets/data/territories/';
    const shapes=Object.entries(files).filter(([key])=>key.startsWith(prefix+'faces/world/'))
      .map(([key,e])=>[key,e.sha256]).sort();
    if(!shapes.length)throw Error('Missing world topology');
    return [prefix,files[prefix+'index.json'].sha256,contentHash(Buffer.from(JSON.stringify(shapes)))];
  }
  if(op==='read'){
    if(!Object.hasOwn(view.index.files,path))throw Error('Missing edition resource: '+path);
    return view.decode(view.index.files[path]);
  }
  throw Error('Invalid remote operation');
}

for await(const line of createInterface({input:process.stdin})){
  try{
    const result=handle(JSON.parse(line));
    const data=Buffer.isBuffer(result)?result:Buffer.from(JSON.stringify(result));
    process.stdout.write(JSON.stringify({size:data.length})+'\n');
    process.stdout.write(data);
  }catch(error){
    process.stdout.write(JSON.stringify({error:error.message.slice(0,500)})+'\n');
  }
}

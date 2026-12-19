import {createHash,randomUUID} from 'node:crypto';
import {closeSync,openSync,mkdirSync,readSync,fstatSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {serialize,deserialize} from 'node:v8';

// A single replaceable snapshot per development project. Never read by Pages.
const digest=bytes=>createHash('sha256').update(bytes).digest();
export function developmentMapDisk(root,progress){
  const directory=join(root,'.library-data','development-map');
  const pathFor=id=>join(directory,digest(id).toString('hex')+'.bin');
  return {
    read(id,key){
      try{
        const fd=openSync(pathFor(id),'r'),header=Buffer.alloc(64);
        let payload;
        try{
          if(readSync(fd,header)!==64||!header.subarray(0,32).equals(digest(key)))return;
          payload=Buffer.allocUnsafe(fstatSync(fd).size-64);
          for(let at=0;at<payload.length;){
            const n=readSync(fd,payload,at,payload.length-at,null);
            if(!n)throw Error('incomplete snapshot');
            at+=n;
          }
        }finally{closeSync(fd);}
        if(!header.subarray(32).equals(digest(payload)))throw Error('snapshot checksum mismatch');
        const entry=deserialize(payload);
        const {globe}=entry,packed=globe.landSurface;
        if(entry.key!==key||!(globe.assets instanceof Map)||!(entry.packs.assets instanceof Map)||!Buffer.isBuffer(packed))
          throw Error('invalid snapshot');
        // Only a cache miss for a related project needs the coast construction data.
        let surface;
        Object.defineProperty(globe,'landSurface',{get(){return surface??=deserialize(inflateRawSync(packed));}});
        return entry;
      }catch(error){
        if(error.code!=='ENOENT')progress(id+' cache rejected: '+error.message);
      }
    },
    write(id,entry){
      const file=pathFor(id),temp=file+'.'+randomUUID()+'.tmp';
      try{
        mkdirSync(directory,{recursive:true});
        const {globe}=entry;
        const landSurface=deflateRawSync(serialize({...globe.landSurface,prepare:undefined}),{level:1});
        const payload=serialize({...entry,globe:{...globe,landSurface}});
        const fd=openSync(temp,'wx');
        try{
          writeFileSync(fd,Buffer.concat([digest(entry.key),digest(payload)]));
          writeFileSync(fd,payload);
        }finally{closeSync(fd);}
        renameSync(temp,file);
        progress(id+' cache stored '+payload.length+' bytes');
      }catch(error){
        rmSync(temp,{force:true});
        progress(id+' cache write failed: '+error.message);
      }
    },
  };
}

import {createHash,randomUUID} from 'node:crypto';
import {closeSync,openSync,mkdirSync,readSync,fstatSync,renameSync,rmSync,writeFileSync,lstatSync,readdirSync,unlinkSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {cacheBytes} from './local-cache-budget.mjs';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {serialize,deserialize} from 'node:v8';

// A single replaceable snapshot per development project. Never read by Pages.
const digest=bytes=>createHash('sha256').update(bytes).digest();
export function developmentMapDisk(root,progress,budget=cacheBytes.snapshots){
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
        if(entry.key!==key||!(globe.assets instanceof Map)||!globe.preview||!entry.prepared||!Buffer.isBuffer(packed))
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
      let lock;
      try{
        mkdirSync(directory,{recursive:true});
        const {globe}=entry;
        const landSurface=deflateRawSync(serialize({...globe.landSurface,prepare:undefined}),{level:1});
        const payload=serialize({...entry,globe:{...globe,landSurface}});
        const cost=n=>4096*Math.ceil(n/4096);
        if(cost(payload.length+64)>budget)return;
        for(let p=resolve(directory);;p=dirname(p)){
          const info=lstatSync(p);
          if(!info.isDirectory()||info.isSymbolicLink())throw Error('Linked snapshot directory');
          if(p===dirname(p))break;
        }
        const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
        lock=new DatabaseSync(join(directory,'writer.sqlite'));
        lock.exec('BEGIN IMMEDIATE');
        const candidates=[];
        let total=cost(payload.length+64);
        for(const name of readdirSync(directory)){
          if(!/^[0-9a-f]{64}\.bin$/.test(name))continue;
          const path=join(directory,name),s=lstatSync(path,{bigint:true});
          if(!s.isFile()||s.nlink!==1n)throw Error('Unowned snapshot');
          if(path===file)continue;
          total+=cost(Number(s.size));candidates.push({path,s});
        }
        for(const {path,s} of candidates.sort((a,b)=>Number(a.s.mtimeNs-b.s.mtimeNs))){
          if(total<=budget)break;
          const now=lstatSync(path,{bigint:true});
          if(now.ino!==s.ino||now.dev!==s.dev||now.ctimeNs!==s.ctimeNs||now.nlink!==1n)return;
          unlinkSync(path);total-=cost(Number(s.size));
        }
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
      }finally{lock?.close();}
    },
  };
}

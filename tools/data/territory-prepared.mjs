import {contentHash} from './library-content.mjs';
import {recoveryPack} from './library-editions.mjs';

// Reassemble only the sealed remainder. The existing reader interleaves
// prepared_slice and checks the final object's SHA before a retry can publish.
export function readPreparedPack(db,edition,object,body,load=recoveryPack){
 if(body.length||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retained_pack_span'").get())return body;
 const rows=db.prepare(`SELECT s.ordinal,s.digest,p.body,p.source,p.object,p.offset,p.length
  FROM retained_pack_span s LEFT JOIN retained_pack_piece p ON p.digest=s.digest
  WHERE s.edition=? AND s.object=? ORDER BY s.ordinal`).all(edition,object);
 if(!rows.length)return body;
 let key,pack;
 const parts=new Array(rows.length);
 // Group requests after reading rows to avoid sorting large BLOBs in SQLite.
 for(const row of rows.sort((a,b)=>String(a.object).localeCompare(String(b.object)))){
  let bytes=row.body;
  if(bytes===null){
   if(!row.source||!row.object||!Number.isSafeInteger(row.offset)||row.offset<0||
      !Number.isSafeInteger(row.length)||row.length<1)throw Error('Missing prepared pack span');
   if(key!==row.object){
    pack=load(row.source,row.object);
    key=row.object;
   }
   bytes=Buffer.from(pack.subarray(row.offset,row.offset+row.length));
  }
  if(row.ordinal<0||row.ordinal>=rows.length||contentHash(bytes)!==row.digest)
   throw Error('Damaged prepared pack span');
  parts[row.ordinal]=bytes;
 }
 return Buffer.concat(parts);
}

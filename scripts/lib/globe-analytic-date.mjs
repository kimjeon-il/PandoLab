// Native positive civil-day contract shared by source and review readers.
export function validDay(day) {
 if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||day<'0001-01-01'||day>'9999-12-31')return false;
 const date=new Date(day+'T00:00:00Z');
 return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===day;
}
export function nextDay(day){
 if(!validDay(day))throw Error('Invalid day '+day);
 if(day==='9999-12-31')return null;
 const date=new Date(day+'T00:00:00Z');date.setUTCDate(date.getUTCDate()+1);return date.toISOString().slice(0,10);
}

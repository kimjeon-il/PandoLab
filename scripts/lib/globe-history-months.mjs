import {compareTemporalKeys,parseTemporal,temporalFollowingDay} from '../../src/document/temporal.js';
export function globeHistoryMonths(current,...recordSets){
  const months=new Set(['-999999-01',current]);
  const add=([year,month])=>{
    if(year>999999)return; // Core's exclusive upper sentinel is outside the public calendar.
    const prefix=year<0?'-':year>9999?'+':'';
    months.add(`${prefix}${String(Math.abs(year)).padStart(4,'0')}-${String(month).padStart(2,'0')}`);
  };
  for(const records of recordSets)for(const {validFrom,validTo} of [...records.lifetimes,...records.geometryBindings,...(records.parentRelations??[])]){
    if(validFrom)add(parseTemporal(validFrom).startKey);
    if(validTo)add(temporalFollowingDay(parseTemporal(validTo).endKey));
  }
  return [...months].map(value=>parseTemporal(value)).sort((a,b)=>compareTemporalKeys(a.startKey,b.startKey)).map(row=>row.canonical);
}

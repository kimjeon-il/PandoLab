import { builtinGeometryKey } from '../data/builtin-world-catalog.js';
import { compareTemporalKeys, normalizeTemporalInterval, parseTemporal, temporalContains,
  temporalFollowingDay } from './temporal.js';

const compare = compareTemporalKeys;
const dateText = ([year,month,day]) => (year<0?'-':year>9999?'+':'')
  +String(Math.abs(year)).padStart(4,'0')+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');

export function createHistoryShapeInspection(index,bindings={}) {
  const {records,identities}=index.readIndex;
  const subjects = new Map(identities.map(identity => [identity.id,{
    id:identity.id,name:identity.properties.name, lifetimes:[],shapes:[],parents:[],names:[],
    reviews:identity.properties.metadata?.territorialReviews??[],
  }]));
  const sourceAliases=new Map(identities.flatMap(identity=>identity.properties.metadata?.legacyRuntimeId?[[identity.properties.metadata.legacyRuntimeId,identity.id]]:[]));
  const resolveId=id=>sourceAliases.get(id)??id;
  const assets = new Map(index.geometryAssets.map(asset => [builtinGeometryKey(asset),asset]));
  const append = (rows,field,select = row => row) => {
    for (const row of rows) {
      if (row.objectRef.domain!=='territorial') continue;
      const subject = subjects.get(row.objectRef.id);
      if (subject) subject[field].push({...select(row),...normalizeTemporalInterval(row.validFrom,row.validTo)});
    }
  };
  append(records.lifetimes,'lifetimes');
  append(records.geometryBindings,'shapes',row => {
    const asset=assets.get(builtinGeometryKey(row.geometryRef));
    const outline=asset&&bindings[JSON.stringify([row.objectRef.id,asset.id,asset.version])];
    return {asset:outline?{...asset,outline}:asset};
  });
  append(records.parentRelations,'parents');
  append(records.propertyBindings.filter(row => row.property==='name'),'names');

  function periods(id) {
    const subject = subjects.get(resolveId(id));
    if (!subject) return [];
    const rows = [];
    for (const binding of subject.shapes) for (const lifetime of subject.lifetimes) {
      const start = !binding.start||lifetime.start&&compare(lifetime.start.startKey,binding.start.startKey)>0
        ?lifetime.start:binding.start;
      const end = !binding.end||lifetime.end&&compare(lifetime.end.endKey,binding.end.endKey)<0
        ?lifetime.end:binding.end;
      if (start&&end&&compare(start.startKey,end.endKey)>0) continue;
      rows.push({start,end,validFrom:start?dateText(start.startKey):null,
        validTo:end?dateText(end.endKey):null,asset:binding.asset});
    }
    rows.sort((a,b) => !a.start?b.start?-1:0:!b.start?1:compare(a.start.startKey,b.start.startKey));
    const merged = [];
    for (const row of rows) {
      const last = merged.at(-1);
      if ((last?.asset?.outline??last?.asset?.contentSha256)===(row.asset?.outline??row.asset?.contentSha256)&&last?.end&&row.start
        &&compare(temporalFollowingDay(last.end.endKey),row.start.startKey)===0) {
        last.end=row.end;
        last.validTo=row.validTo;
      } else merged.push(row);
    }
    for(const row of merged){
      const reviews=subject.reviews.filter(r=>(!row.validTo||r.from<=row.validTo)&&(!row.validFrom||r.to>=row.validFrom));
      if(reviews.length)row.reviews=reviews.map(r=>{
        const name=owner=>at(subjects.get(owner)?.names??[],parseTemporal(r.from))?.value?.name||subjects.get(owner)?.name||owner;
        return {...r,parties:r.claims.map(name),controller:r.ids.length?name(r.ids.at(-1)):null};
      });
    }
    return merged;
  }

  const at = (rows,date) => rows.find(row => temporalContains(row,date));
  function ancestors(id,date) {
    const result = new Set();
    let parent = at(subjects.get(id)?.parents??[],date)?.parentId;
    while (parent&&!result.has(parent)) {
      result.add(parent);
      parent = at(subjects.get(parent)?.parents??[],date)?.parentId;
    }
    return result;
  }
  function candidates(id,value) {
    id=resolveId(id);
    const date = parseTemporal(value,{nullable:false});
    const excluded = ancestors(id,date);
    excluded.add(id);
    return [...subjects.values()].flatMap(subject => {
      if (excluded.has(subject.id)||!at(subject.lifetimes,date)) return [];
      const geometry = at(subject.shapes,date);
      if (!geometry||ancestors(subject.id,date).has(id)) return [];
      return [{id:subject.id,name:at(subject.names,date)?.value?.name||subject.name,asset:geometry.asset}];
    });
  }
  return Object.freeze({periods,candidates});
}

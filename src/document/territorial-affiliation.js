import { normalizeTemporalInterval, temporalContains, temporalIntervalsOverlap, temporalMonthEnd } from './temporal.js';

// A dated administration can have a distinct fill without changing its parent.
export function controlAt(metadata, month) {
  if (!metadata?.controlHistory?.length) return null;
  const day = temporalMonthEnd(month);
  return metadata.controlHistory.find(row => temporalContains(row, day)) ?? null;
}

export function occupationAt(metadata,month) {
  if (!metadata?.occupationHistory?.length||!month)return null;
  const date=/^\d{4}-\d{2}$/.test(month)?temporalMonthEnd(month).canonical:month;
  const active=row=>row.validFrom<=date&&(row.validTo===null||date<=row.validTo);
  const period=metadata.occupationHistory.find(active);
  if(!period?.regionalOwners)return period??null;
  return {...period,regionalOwners:period.regionalOwners.filter(active)};
}

// The scope is the intersection with the named owner's dated territory.
// Its face chain contains both identities, without a parent relationship.
export function validateRegionalOwners(period) {
  if(!Object.hasOwn(period,'regionalOwners'))return;
  const rows=period.regionalOwners;
  if(period.phase!=='wartime'||!Array.isArray(rows)||!rows.length)throw Error('Invalid regional occupation');
  for(const [i,row] of rows.entries()){
    if(!row?.territorialOwnerId||!row.owner?.name||!row.sourceId||
       [period.occupierId,period.territorialOwnerId].includes(row.territorialOwnerId)||
       ![row.validFrom,row.validTo].every(date=>typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&
         Number.isFinite(Date.parse(date))&&new Date(date).toISOString().slice(0,10)===date)||
       row.validFrom<period.validFrom||row.validFrom>row.validTo||period.validTo!==null&&row.validTo>period.validTo||
       rows.slice(0,i).some(other=>other.territorialOwnerId===row.territorialOwnerId&&other.validFrom<=row.validTo&&row.validFrom<=other.validTo))
      throw Error('Invalid regional occupation interval or owner');
  }
}

// Detail navigation only. Never add occupation edges to the territorial hierarchy.
export function detailRelations(repository, id, month, objectInfo) {
  const rows = new Map(repository.children(id).map(child => [child.id, child]));
  let mixed = false;
  for (const entity of repository.list()) {
    if (entity.id === id) continue;
    const metadata = entity.properties?.metadata;
    const occupier = metadata?.occupationHistory?.length
      ? occupationAt(metadata, month)?.occupierId
      : metadata?.historicalStatus === '군정' ? metadata.administeringEntityId : null;
    if (occupier !== id) continue;
    mixed = true;
    rows.set(entity.id, entity);
  }
  return Array.from(rows.values(), child => {
    const {name, flagUrl} = objectInfo(child.id);
    return {id:child.id, name, flagUrl, affiliationType:mixed ? '관계' : affiliationTypeAt(child.properties?.metadata, month)};
  });
}

// A child's free-text relationship label is source metadata, not a second parent graph.
// The Core's dated parent relations alone decide whether a child has a parent.
export function normalizeAffiliationMetadata(raw = {}) {
  if (!raw||typeof raw!=='object'||Array.isArray(raw))
    throw new TypeError('Affiliation metadata must be an object.');
  const result = structuredClone(raw);
  if (Object.hasOwn(result, 'controlHistory')) {
    const rows = result.controlHistory;
    if (!Array.isArray(rows) || !rows.length) throw new Error('Invalid control history');
    for (const [i, row] of rows.entries()) {
      const interval = normalizeTemporalInterval(row.validFrom, row.validTo);
      if (interval.start?.precision !== 'date' || interval.end?.precision !== 'date'
        || interval.validFrom !== row.validFrom || interval.validTo !== row.validTo
        || ![row.controllerId, row.sourceId].every(id => typeof id === 'string' && id && id.trim() === id)
        || typeof row.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(row.color)
        || (i && (rows[i-1].validFrom >= row.validFrom || temporalIntervalsOverlap(rows[i-1], row)))) {
        throw new Error('Invalid or overlapping control interval: ' + i);
      }
    }
  }
  const hasType = Object.hasOwn(result,'affiliationType');
  const hasHistory = Object.hasOwn(result,'affiliationTypeHistory');
  if (hasType&&hasHistory)throw new Error('Use either affiliationType or affiliationTypeHistory, not both.');
  if (hasType) {
    if (typeof result.affiliationType!=='string')throw new Error('Affiliation type must be a string.');
    result.affiliationType = result.affiliationType.trim();
  }
  if (hasHistory) {
    const history = result.affiliationTypeHistory;
    if (!Array.isArray(history)||!history.length)throw new Error('Affiliation type history must be nonempty.');
    result.affiliationTypeHistory = history.map((entry, i) => {
      if (!entry||typeof entry!=='object'||Array.isArray(entry)
        ||Object.keys(entry).length!==3
        ||!['validFrom','validTo','type'].every(key => Object.hasOwn(entry, key))
        ||typeof entry.type!=='string'||!entry.type.trim())
        throw new Error('Invalid affiliation type history entry: '+i);
      const {validFrom, validTo} = normalizeTemporalInterval(entry.validFrom, entry.validTo);
      return {validFrom, validTo, type:entry.type.trim()};
    });
    for (let i = 0; i<result.affiliationTypeHistory.length; i++)
      for (let j = i+1; j<result.affiliationTypeHistory.length; j++)
        if (temporalIntervalsOverlap(result.affiliationTypeHistory[i], result.affiliationTypeHistory[j]))
          throw new Error('Overlapping affiliation type history.');
  }
  if (Object.hasOwn(result,'occupationHistory')) {
    const rows=result.occupationHistory;
    if (!Array.isArray(rows))throw new TypeError('Invalid occupation history');
    for (const [index,row] of rows.entries()) {
      if (!['wartime','postwar','transition'].includes(row.phase)||!row.sourceId||!row.kind||
          !row.validFrom||!(row.validTo===null||(typeof row.validTo==='string'&&row.validFrom<=row.validTo))||
          (row.phase!=='transition'&&(!row.occupierId||!row.occupier?.name))||
          (row.phase==='wartime'&&(!row.territorialOwnerId||!row.owner?.name||!row.referenceDate))||
          rows.slice(0,index).some(other=>(row.validTo===null||other.validFrom<=row.validTo)&&
            (other.validTo===null||other.validTo>=row.validFrom)))
        throw new Error('Invalid occupation interval or administration');
      validateRegionalOwners(row);
    }
  }
  return result;
}

/** The month cursor means its last calendar day; history gaps are intentionally unclassified. */
export function affiliationTypeAt(metadata, month) {
  if (!metadata||typeof metadata!=='object')return '';
  const history = metadata.affiliationTypeHistory;
  if (Array.isArray(history)) {
    if (!month)return '';
    const date = temporalMonthEnd(month);
    const found = history.find(row => temporalContains(row, date));
    return typeof found?.type==='string'?found.type.trim():'';
  }
  return typeof metadata.affiliationType==='string'?metadata.affiliationType.trim():'';
}

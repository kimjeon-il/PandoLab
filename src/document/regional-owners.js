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

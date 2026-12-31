import { CAPITAL_FUNCTIONS, capitalActiveAtDate, placeNamePeriodBoundary } from '../document/place-contract.js';
import { shiftTemporalMonth, temporalMonthEnd } from '../document/temporal.js';
import { resolvePlaceLabelRows } from '../data/place-name-policy.js';

const titles = {capital:'수도', joint:'공동 수도', secondary:'부수도', temporary:'임시수도'};
const functions = {administrative:'행정', legislative:'입법', judicial:'사법', royal:'왕실', constitutional:'헌법상'};

function roleName(period) {
  if (period.role === 'temporary' && period.functions.length === 1
      && period.functions[0] === 'legislative') return '의회 소재지';
  const duties = period.functions.map(key => functions[key]);
  return titles[period.role] + (duties.length ? ' (' + duties.join('·') + ')' : '');
}

function previousDay(date) {
  const month = date.slice(0, 7);
  const day = Number(date.slice(8));
  return day === 1 ? temporalMonthEnd(shiftTemporalMonth(month, -1)).canonical
    : month + '-' + String(day - 1).padStart(2, '0');
}

function transferDirection(name) {
  const syllable = name.at(-1)?.charCodeAt(0);
  if (syllable >= 0xAC00 && syllable <= 0xD7A3) {
    const ending = (syllable - 0xAC00) % 28;
    if (ending !== 0 && ending !== 8) return '으로';
  }
  return '로';
}

function capitalTransfers(periods) {
  const primary = periods.filter(({role}) => role === 'capital' || role === 'joint')
    .map(period => ({period, start:placeNamePeriodBoundary(period),
      end:placeNamePeriodBoundary(period, true)}));
  const starts = [...new Set(primary.map(row => row.start))].sort();
  const active = date => primary.filter(row => row.start <= date && (!row.end || date < row.end));
  const result = [];
  for (const start of starts) {
    const before = previousDay(start);
    const [old, ...otherOld] = active(before);
    const [next, ...otherNext] = active(start);
    // A gap, a joint seat, or a role-only change does not establish a relocation.
    if (!old || !next || otherOld.length || otherNext.length || old.end !== start ||
        next.start !== start || old.period.role !== 'capital' || next.period.role !== 'capital') continue;
    const origin = cityName(old.period, before), destination = cityName(next.period, start);
    if ((old.period.placeId && old.period.placeId === next.period.placeId) ||
        old.period.name === next.period.name || origin === destination) continue;
    const precision = (old.period.untilYear != null || next.period.fromYear != null) ? 4
      : (old.period.untilMonthExclusive || next.period.fromMonth) ? 7 : 10;
    result.push({label:start.slice(0, precision),
      value:origin + '에서 ' + destination + transferDirection(destination) + ' 천도함'});
  }
  return result;
}

function cityName(period, date) {
  if (!period.placeId) return period.name;
  return resolvePlaceLabelRows(period, {ko:true}, date)[0]?.text ?? '(현)' + period.name;
}

export function capitalPresentation({periods, status}, month) {
  if (status === 'unlisted') return {current:[], history:[], empty:'수도 자료 미수록'};
  const date = temporalMonthEnd(month).canonical;
  const seats = new Map();
  for (const period of periods) {
    if (!capitalActiveAtDate(period, date)) continue;
    const key = period.role + ':' + (period.placeId ?? period.name);
    if (!seats.has(key)) seats.set(key, {period, duties:new Set()});
    for (const duty of period.functions) seats.get(key).duties.add(duty);
  }
  const current = Array.from(seats.values(), ({period, duties}) => ({
    label:roleName({role:period.role, functions:CAPITAL_FUNCTIONS.filter(key => duties.has(key))}),
    value:cityName(period, date),
  }));
  return {current, history:capitalTransfers(periods), empty:status === 'none' ? '공식 수도 없음' : '이 시기의 공식 수도 미확인'};
}

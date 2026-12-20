import { capitalActiveAtDate, placeNamePeriodBoundary } from '../document/place-contract.js';
import { shiftTemporalMonth, temporalMonthEnd } from '../document/temporal.js';
import { resolvePlaceLabelRows } from '../data/place-name-policy.js';

const titles = {capital:'수도', joint:'공동 수도', secondary:'부수도', temporary:'임시수도'};
const functions = {administrative:'행정', legislative:'입법', judicial:'사법', royal:'왕실', constitutional:'헌법상'};

function roleName(period) {
  const duties = period.functions.map(key => functions[key]);
  return titles[period.role] + (duties.length ? ' (' + duties.join('·') + ')' : '');
}

function dateRange(period) {
  const start = period.fromDate ?? period.fromMonth ?? period.fromYear;
  const end = period.untilMonthExclusive ?? period.untilYear;
  if (end) return start + ' ~ ' + end + ' 중 변경';
  if (!period.untilDateExclusive) return start + ' ~';
  const month = period.untilDateExclusive.slice(0, 7);
  const day = Number(period.untilDateExclusive.slice(8));
  const last = day === 1 ? temporalMonthEnd(shiftTemporalMonth(month, -1)).canonical
    : month + '-' + String(day - 1).padStart(2, '0');
  return start + ' ~ ' + last;
}

function cityName(period, date) {
  if (!period.placeId) return period.name;
  return resolvePlaceLabelRows(period, {ko:true}, date)[0]?.text ?? '(현)' + period.name;
}

export function capitalPresentation({periods, status}, month) {
  if (status === 'unlisted') return {current:[], history:[], empty:'수도 자료 미수록'};
  const date = temporalMonthEnd(month).canonical;
  const current = [], history = [];
  for (const period of periods) {
    const start = placeNamePeriodBoundary(period);
    const active = capitalActiveAtDate(period, date);
    const label = roleName(period);
    const name = cityName(period, active ? date : start);
    if (active) current.push({label, value:name});
    history.push({label:dateRange(period), value:name + ' · ' + label});
  }
  return {current, history, empty:status === 'none' ? '공식 수도 없음' : '이 시기의 공식 수도 미확인'};
}

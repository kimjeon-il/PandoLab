const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const stripEnd = value => normalize(value).replace(/[.!?…]+$/u, '');

const COPY_REPLACEMENTS = Object.freeze([
  [/무손실 편집 데이터/gu, '편집 데이터'],
  [/영토를 가져올 국가/gu, '원본 국가'],
  [/현재 프로젝트/gu, '프로젝트'],
  [/파일 형식과 구성을 확인하세요/gu, '파일을 확인하세요'],
  [/페이지를 새로고침하거나 잠시 후 다시 시도하세요/gu, '새로고침하세요'],
  [/다시 시도해도 문제가 계속되면 오류 코드 (PL-[A-Z0-9-]+)를 확인하세요/gu, '오류 $1'],
  [/지도에 표시된 다른 국가/gu, '다른 국가'],
  [/선택 영역의 반대쪽 경계/gu, '반대쪽 경계'],
]);

function firstSentence(value) {
  return normalize(value).split(/(?<=[.!?])\s+/u)[0] || '';
}

function fallbackCopy(value, tone) {
  if (tone === 'working') {
    if (/저장/u.test(value)) return '저장 중…';
    if (/내보|GeoJSON|GeoPackage/u.test(value)) return '파일 생성 중…';
    if (/불러|파일.*검사|레이어.*검사/u.test(value)) return '파일 확인 중…';
    if (/미리보기/u.test(value)) return '미리보기 계산 중…';
    if (/지도|렌더/u.test(value)) return '지도 준비 중…';
    return '작업 중…';
  }
  if (/저장/u.test(value)) return '저장했습니다.';
  if (/(?:하위단위|행정구역|권역).*가져|가져.*(?:하위단위|행정구역|권역)/u.test(value)) return '하위단위를 가져왔습니다.';
  if (/(?:지방|지역).*가져|가져.*(?:지방|지역)/u.test(value)) return '지방을 가져왔습니다.';
  if (/불러|가져/u.test(value)) return '가져왔습니다.';
  if (/내보|GeoJSON|GeoPackage|다운로드|파일.*만들/u.test(value)) return '파일을 만들었습니다.';
  if (/삭제/u.test(value)) return '삭제했습니다.';
  if (/추가/u.test(value)) return '추가했습니다.';
  if (/변경|수정|조정|이동/u.test(value)) return '변경했습니다.';
  if (/취소/u.test(value)) return '취소했습니다.';
  if (/복원/u.test(value)) return '복원했습니다.';
  return '완료했습니다.';
}

function errorFallback(value) {
  if (/추가 지도|지도 상세|지도 형상/u.test(value)) return '추가 지도 자료 불러오기 실패';
  if (/지도.*(?:실패|못|열 수 없)/u.test(value)) return '지도 불러오기 실패';
  if (/잠금.*해제/u.test(value)) return '잠금 해제 후 다시 시도하세요';
  if (/자동저장.*(?:실패|못)/u.test(value)) return '자동저장 실패';
  if (/파일.*(?:불러오지 못|열 수 없|형식)/u.test(value)) return '파일을 불러오지 못했습니다';
  if (/GIS|GeoJSON|GeoPackage/u.test(value)) return 'GIS 작업 오류';
  if (/강·호수|수계/u.test(value)) return '강·호수 작업 오류';
  if (/영토 조각/u.test(value)) return '영토 조각 오류';
  if (/선택 영역|선택 범위/u.test(value)) return '선택 영역 오류';
  if (/국경/u.test(value)) return '국경 편집 오류';
  if (/미리보기/u.test(value)) return '미리보기 오류';
  if (/라이브러리/u.test(value)) return '라이브러리 오류';
  return '작업 오류';
}

function withErrorCode(value, code) {
  if (!code) return value;
  const title = stripEnd(value);
  return title.includes(code) ? title : `${title} · ${code}`;
}

export function compactNotificationMessage(message, { tone = 'success', maxLength = 22 } = {}) {
  const full = normalize(message);
  if (!full || full.length <= maxLength) return full;
  const code = full.match(/PL-[A-Z0-9-]+/u)?.[0] || '';
  let compact = full;
  for (const [pattern, replacement] of COPY_REPLACEMENTS) compact = compact.replace(pattern, replacement);
  compact = normalize(compact);
  // A toast has one visual line. Preserve the full error in its accessible
  // label/tooltip, while rendering a complete short title and diagnostic code.
  if (tone === 'error' || tone === 'warning') {
    const candidates = [compact, firstSentence(compact)];
    for (const candidate of candidates) {
      const labeled = withErrorCode(candidate, code);
      if (labeled.length <= maxLength) return labeled;
    }
    const fallback = withErrorCode(errorFallback(compact), code);
    if (fallback.length <= maxLength) return fallback;
    return code ? `오류 · ${code}` : errorFallback(compact);
  }
  if (compact.length <= maxLength) return compact;

  const first = firstSentence(compact);
  if (code) {
    const withCode = `${stripEnd(first)} · ${code}`;
    if (withCode.length <= maxLength) return withCode;
    const fallback = fallbackCopy(compact, tone, code);
    if (fallback.length <= maxLength) return fallback;
    return `오류 ${code}`;
  }
  if (first.length <= maxLength) return first;
  return fallbackCopy(compact, tone, code);
}

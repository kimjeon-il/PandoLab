// Shorten repeated wording without inferring an error from unrelated keywords.
// Notifications wrap, so retain the operation, cause, recovery advice and code.
export function compactNotificationMessage(message) {
  return String(message ?? '').replace(/\s+/gu, ' ').trim()
    .replace(/파일 형식과 구성을 확인하세요/gu, '파일 형식 확인')
    .replace(/페이지를 새로고침하거나 잠시 후 다시 시도하세요/gu, '새로고침 또는 다시 시도')
    .replace(/다시 시도해도 문제가 계속되면 오류 코드 (PL-[A-Z0-9-]+)를 확인하세요/gu, '오류 $1');
}

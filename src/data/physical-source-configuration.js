export const HYDRO_CATEGORY_STYLES = Object.freeze({
            lake: Object.freeze({ geometry: 'Polygon', category: 'lake', label: '호수', color: '#5aa9d6', prefix: 'lake' }),
        });

export const HYDRO_LAYER_META = Object.freeze({
            lakes_natural_earth: Object.freeze({ label: '호수', shortLabel: '호수', sourceLabel: 'Natural Earth · 핀란드 국토측량청', category: 'lake', color: '#5aa9d6' }),
        });


export const PHYSICAL_DATASET = 'Natural Earth 5.0.0 호수 · 핀란드 국토측량청 지형도 2025-06 (CC BY 4.0)';

/** The canonical land/hydro resources share a stable data root. */
export function createPhysicalSourceConfiguration({assetBaseUrl, mapProject} = {}) {
  if (!mapProject)throw new Error('프로젝트 지형 카탈로그가 필요합니다.');
  return Object.freeze({PHYSICAL_DATA_BASE_URL:new URL('../data/', assetBaseUrl)});
}

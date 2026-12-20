import { controlAt } from '../document/territorial-affiliation.js';

export const DEFAULT_DISTRIBUTION_COLOR = '#8c68d8';
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const validColor = value => typeof value==='string'&&HEX_COLOR.test(value)?value.toLowerCase():'';

export function distributionColor(layer) {
  return validColor(layer?.color)||DEFAULT_DISTRIBUTION_COLOR;
}

export function territorialIntrinsicColor(feature, fallback) {
  return validColor(feature?.properties?.style?.color)||validColor(feature?.properties?.metadata?.defaultColor)||fallback;
}

/** The closest active controller takes precedence over ordinary color inheritance. */
export function resolveTerritorialColor(feature, {entityRepository, fallback, month}) {
  let current = feature;
  const seen = new Set();
  while (current) {
    const id = String(current.id);
    if (seen.has(id))throw new Error('영역 색상 상위 관계가 순환합니다: '+id);
    seen.add(id);
    const control = controlAt(current.properties?.metadata, month);
    if (control) return control.color;
    if (!current.properties?.parentId)return territorialIntrinsicColor(current,fallback);
    current = entityRepository.parent(id);
    if (!current)throw new Error('색상을 상속할 상위 객체가 없습니다: '+id);
  }
  return fallback;
}

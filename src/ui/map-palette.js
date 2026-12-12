import { layerStyle } from './layer-presentation.js';
import { resolveMapStrokeStyle } from '../map/map-interaction-style.js';

// The map's color mode is independent of the surrounding application theme.
export function resolveMapPalette({state} = {}) {
  const country = layerStyle(state?.layerPresentation,'objects');
  const lakes = layerStyle(state?.layerPresentation,'lakes');
  const base = {
    defaultLand:'#f1f1f1', baseLandAlpha:1,
    background:'#ffffff', ocean:country.colorVisible?'#c8dde6':'#ffffff',
    border:'#515151', borderGpu:[81/255,81/255,81/255],
    borderAlpha:country.boundaryVisible?1:0, borderWidth:country.boundaryWidth,
    lakeBoundaryVisible:lakes.boundaryVisible, lakeBoundaryWidth:lakes.boundaryWidth,
    labels:Object.freeze({text:'#1c2631', halo:'#ffffff', point:'#373b42', selection:'#315e9d'}),
  };
  const strokes = Object.fromEntries(['country','country-internal','hydro-boundary']
    .map(role => [role, resolveMapStrokeStyle({theme:base}, role)]));
  delete base.borderWidth; delete base.lakeBoundaryWidth;
  return Object.freeze({...base, strokes:Object.freeze(strokes)});
}

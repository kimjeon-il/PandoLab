import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { createGlobePresentationInputReader, globeChangedHiddenIds } from './globe-style-state.js';

export function createGlobePresentationSync({state,readPreferences,readActiveSlots,paint,labelContent}){
  const readPresentationInputs=createGlobePresentationInputReader();
  let presentationInputs=null,hydroKey='';
  function sync(force = false) {
    const next = readPresentationInputs(state, readPreferences(), {force}), old = presentationInputs;
    if(next===old)return false;
    presentationInputs = next;
    if(!old||old.hydroItems!==next.hydroItems||old.hydroLayers!==next.hydroLayers||old.builtinHydro!==next.builtinHydro)
      hydroKey=JSON.stringify([next.hydroItems,next.hydroLayers,next.builtinHydro]);
    if (!old||old.objects!==next.objects||old.colors!==next.colors||old.objectStyles!==next.objectStyles) {
      paint.markCountryInputs(); labelContent.invalidate({places:false});
    }else if (old.objectItems!==next.objectItems) {
      for (const id of globeChangedHiddenIds(old.objectItems, next.objectItems)) {
        const slot = readActiveSlots().get(normalizeObjectRef({domain:'territorial', type:'entity', id})?.key);
        if (slot!==undefined) {paint.markCountrySlot(slot); labelContent.markCountrySlot(slot);}
      }
      paint.markCountryRoles(); labelContent.invalidate({countries:false, places:false});
    }
    if (!old||old.lakes!==next.lakes||old.hydroItems!==next.hydroItems||old.hydroLayers!==next.hydroLayers||old.builtinHydro!==next.builtinHydro)paint.markHydroInputs();
    const layersChanged=!old||old.borders!==next.borders||old.lakes!==next.lakes||old.objects!==next.objects;
    if (layersChanged)paint.markLayers();
    if (layersChanged||old.colors!==next.colors)paint.markPalette();
    if (!old||old.names!==next.names||old.nameItems!==next.nameItems||old.countryLabelSettings!==next.countryLabelSettings||old.nativeNames!==next.nativeNames)
      labelContent.invalidate({places:false});
    const placesChanged = !old||old.places!==next.places||old.placeItems!==next.placeItems||old.builtinPlaces!==next.builtinPlaces||old.nativeNames!==next.nativeNames||old.placeLabelSettings!==next.placeLabelSettings;
    if (placesChanged)labelContent.invalidate({countries:false});
    return placesChanged;
  }
  return {sync,reset:()=>{presentationInputs=null;hydroKey='';},hydroVisibilityKey:()=>hydroKey};
}

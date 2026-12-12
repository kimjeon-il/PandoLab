import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { territorialNamesVisible } from '../ui/layer-presentation.js';
import { PLACE_DISPLAY_ZOOM_FLOOR } from '../map/map-display-zoom.js';
import { territorialNativeLabelRows } from '../ui/territorial-native-label.js';
import { COUNTRY_LABEL_MIN_ZOOM, automaticLabelSettings, labelKey } from './label-layout.js';
import { temporalMonthEnd } from '../document/temporal.js';
import { capitalActiveAtDate, isBuiltinPlaceId } from '../document/place-contract.js';

function placeMarker(place, monthEnd) {
  if (!['capital','city','town'].includes(place.kind))return '';
  if (!isBuiltinPlaceId(place.id))return place.kind;
  let marker = place.kind==='capital'?'city':place.kind;
  if (monthEnd) for (const period of place.capitalPeriods) {
    if (!capitalActiveAtDate(period, monthEnd)) continue;
    if (period.role !== 'secondary') return 'capital';
    marker = 'secondary';
  }
  return marker;
}

// Candidate lists are a presentation cache, not a second source of map labels.
export function createGlobeLabelContent({
  state, refs, labelsBySlot, territorialName, readPreferences, objectRefVisible, isLayerItemVisible, placeLabelCandidates,
}) {
  const dirtyCountryLabels = new Set(), countryLabels = new Map();
  let allCountryLabelsDirty = true, labelContentDirty = true, placeLabelContentDirty = true;
  let countryLabelList=[],placeLabelList=[],selection=null,placeCandidateUpdates=0,placeCandidateHits=0;
  let placeSourcesDirty=true,priorPlaceRows=null;
  let lastPlaceCamera=null,lastPlaceZoom=null,lastPlaceUpdate=-Infinity,lastNamesVisible=null,lastPlacesVisible=null;
  let lastPlaceLimit=null;
  function invalidate({countries = true, places = true} = {}) {
    labelContentDirty = true;
    if (countries)allCountryLabelsDirty = true;
    if (places){placeLabelContentDirty=true;placeSourcesDirty=true;}
  }
  function markCountrySlot(slot) {dirtyCountryLabels.add(slot); labelContentDirty = true;}
  function setSelection(value) {
    const prior = (selection?.selection?.items??[]).filter(ref => ref.domain==='label').map(ref => ref.key);
    const next = (value?.selection?.items??[]).filter(ref => ref.domain==='label').map(ref => ref.key);
    if (prior.length!==next.length||prior.some((key, i) => key!==next[i]))invalidate({countries:false});
    selection = value;
  }
  function refreshView({camera,view,moving=false,now=performance.now(),limit}){
    const names=territorialNamesVisible(state)&&view.zoom>=COUNTRY_LABEL_MIN_ZOOM;
    const places=state.layerVisibility.labels!==false&&view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR;
    if(names!==lastNamesVisible||places!==lastPlacesVisible){
      lastNamesVisible=names;lastPlacesVisible=places;invalidate({countries:names,places:true});
    }
    if(places&&(lastPlaceLimit!==limit||camera!==lastPlaceCamera&&(!moving||now-lastPlaceUpdate>=100||lastPlaceZoom===null||Math.abs(view.zoom-lastPlaceZoom)>=.5))){
      labelContentDirty=placeLabelContentDirty=true;
    }
  }
  function update({surface, camera, view, features, activeSlots, fontReady, needed, limit}) {
    if (!needed||!fontReady) {surface.labels.setCandidateGroups([], []); labelContentDirty = false; return;}
    const namesVisible = territorialNamesVisible(state)&&view.zoom>=COUNTRY_LABEL_MIN_ZOOM;
    if (namesVisible) {
      const changed = allCountryLabelsDirty?new Set([...countryLabels.keys(), ...activeSlots]):dirtyCountryLabels;
      for (const slot of changed) {
        if (!activeSlots.has(slot)) {countryLabels.delete(slot); continue;}
        const ref = refs[slot], metadata = labelsBySlot[slot];
        if (!metadata) {countryLabels.delete(slot); continue;}
        const row = features.get(ref.id), primaryName = territorialName(row, {fallback:''});
        const settings = automaticLabelSettings('country', state.labelSettings[labelKey('territorial', ref.id)]||{});
        const lines = territorialNativeLabelRows(row, state.timelineCursor, {
          enabled:readPreferences().labels.place.showNativeNames===true, primaryName,
        }).map(label => label.text);
        if (lines.length)countryLabels.set(slot, {ref, key:ref.key, area:metadata.area,
          groupAreaKm2:metadata.groupAreaKm2, groupWidthKm:metadata.groupWidthKm,
          fitKey:metadata.fitKey, fitProfile:settings.pinned&&settings.manualPosition?null:metadata.fitProfile,
          coordinate:settings.pinned&&settings.manualPosition?settings.manualPosition:metadata.coordinate,
          minZoom:settings.minZoom, maxZoom:settings.maxZoom, lines, visible:objectRefVisible(ref)
              &&isLayerItemVisible('objectLabels', ref.id)});
        else countryLabels.delete(slot);
      }
      if (changed.size||allCountryLabelsDirty)countryLabelList = [...countryLabels.values()];
      allCountryLabelsDirty = false; dirtyCountryLabels.clear();
    }
    if (placeLabelContentDirty) {
      const placeCandidates = view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR&&state.layerVisibility.labels!==false?
        placeLabelCandidates({zoom:view.zoom,geographicBounds:camera.geographicBounds(),reuseViewport:!placeSourcesDirty,limit}).rows:[];
      if(placeSourcesDirty||placeCandidates!==priorPlaceRows){
        const monthEnd = /^\d{4}-\d{2}$/u.test(state.timelineCursor) ? temporalMonthEnd(state.timelineCursor).canonical : null;
        placeLabelList = placeCandidates.flatMap(row => {
          const ref = normalizeObjectRef({domain:'label', type:row.source.kind, id:row.source.id});
          if (!ref||!objectRefVisible(ref))return [];
          return [{ref, key:ref.key, place:true, coordinate:row.coordinate, selected:row.selected, priority:row.priority,
            marker:placeMarker(row.source, monthEnd),
            minZoom:row.minZoom, maxZoom:row.maxZoom, lines:row.rows.map(label => label.text)}];
        });
        priorPlaceRows=placeCandidates;placeCandidateUpdates++;
      }else placeCandidateHits++;
      placeSourcesDirty=false;placeLabelContentDirty=false;lastPlaceCamera=camera;lastPlaceZoom=view.zoom;lastPlaceLimit=limit;lastPlaceUpdate=performance.now();
    }
    surface.labels.setCandidateGroups(namesVisible?countryLabelList:[], view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR&&state.layerVisibility.labels!==false?placeLabelList:[]); labelContentDirty = false;
  }
  function clear() {countryLabels.clear(); countryLabelList = []; dirtyCountryLabels.clear(); placeLabelList = [];priorPlaceRows=null;placeSourcesDirty=true;lastPlaceCamera=null;lastPlaceZoom=null;lastPlaceUpdate=-Infinity;lastNamesVisible=lastPlacesVisible=null;}
  function resetProject() {clear(); invalidate();}
  return Object.freeze({
    invalidate, markCountrySlot, setSelection, refreshView, update, resetProject,
    needsUpdate:() => labelContentDirty, pendingCountrySlots:() => dirtyCountryLabels.size,
    stats:() => ({placeCandidateUpdates,placeCandidateHits}), dispose:clear,
  });
}

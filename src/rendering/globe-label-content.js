import { activeGlobeParent } from './globe-temporal-presentation.js';
import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { territorialNamesVisible } from '../ui/layer-presentation.js';
import { PLACE_DISPLAY_ZOOM_FLOOR } from '../map/map-display-zoom.js';
import { territorialNativeLabelRows } from '../ui/territorial-native-label.js';
import { COUNTRY_LABEL_MIN_ZOOM, automaticLabelSettings, labelKey } from './label-layout.js';

// Candidate lists are a presentation cache, not a second source of map labels.
export function createGlobeLabelContent({
  state, refs, labelsBySlot, territorialName, readPreferences, objectRefVisible, isLayerItemVisible, placeLabelCandidates,
}) {
  const dirtyCountryLabels = new Set(), countryLabels = new Map();
  let allCountryLabelsDirty = true, labelContentDirty = true, placeLabelContentDirty = true;
  let countryLabelList=[],placeLabelList=[],selection=null,placeCandidateUpdates=0,placeCandidateHits=0;
  let placeSourcesDirty=true,priorPlaceRows=null;
  let renderedPlaces=new WeakMap();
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
    const changed = prior.length!==next.length||prior.some((key, i) => key!==next[i]);
    if (changed)invalidate({countries:false});
    selection = value;
    return changed;
  }
  function visibility(view){
    return {names:territorialNamesVisible(state)&&view.zoom>=COUNTRY_LABEL_MIN_ZOOM,
      places:state.layerVisibility.labels!==false&&view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR};
  }
  function refreshView({camera,view,moving=false,now=performance.now(),limit}){
    const flags=visibility(view),{names,places}=flags;
    if(names!==lastNamesVisible||places!==lastPlacesVisible){
      labelContentDirty=true;
      if(places!==lastPlacesVisible)placeLabelContentDirty=true;
      lastNamesVisible=names;lastPlacesVisible=places;
    }
    if(places&&(lastPlaceLimit!==limit||camera!==lastPlaceCamera&&(!moving||now-lastPlaceUpdate>=100||lastPlaceZoom===null||Math.abs(view.zoom-lastPlaceZoom)>=.5))){
      labelContentDirty=placeLabelContentDirty=true;
    }
    return flags;
  }
  function update({surface, camera, view, features, activeSlots, fontReady, flags=visibility(view), limit}) {
    const {names:namesVisible,places}=flags;
    if ((!namesVisible&&!places)||!fontReady) {surface.labels.setCandidateGroups([], []); labelContentDirty = false; return;}
    if (namesVisible) {
      const changed = allCountryLabelsDirty?new Set([...countryLabels.keys(), ...activeSlots]):dirtyCountryLabels;
      for (const slot of changed) {
        if (!activeSlots.has(slot)) {countryLabels.delete(slot); continue;}
        const ref = refs[slot], metadata = labelsBySlot[slot];
        if (!metadata) {countryLabels.delete(slot); continue;}
        const row = features.get(ref.id);
        // Use the displayed month's membership, independent of the parent's label visibility.
        if (activeGlobeParent(features,ref.id)) {countryLabels.delete(slot); continue;}
        const primaryName = territorialName(row, {fallback:''});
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
      const placeCandidates = places?
        placeLabelCandidates({zoom:view.zoom,geographicBounds:camera.geographicBounds(),reuseViewport:!placeSourcesDirty,limit}).rows:[];
      if(placeSourcesDirty||placeCandidates!==priorPlaceRows){
        if(placeSourcesDirty)renderedPlaces=new WeakMap();
        // A pan often inserts or removes a few ranked rows. Reuse both
        // unchanged ends when no hidden rows shifted the previous indices.
        const previous=placeLabelList;
        let start=0,end=placeCandidates.length,tail=previous.length;
        if(!placeSourcesDirty&&priorPlaceRows&&previous.length===priorPlaceRows.length){
          while(start<end&&start<tail&&placeCandidates[start]===priorPlaceRows[start])start++;
          while(end>start&&tail>start&&placeCandidates[end-1]===priorPlaceRows[tail-1]){end--;tail--;}
        }
        placeLabelList=previous.slice(0,start);
        for(let i=start;i<end;i++){
          const row=placeCandidates[i];
          let symbol=renderedPlaces.get(row);
          if(symbol===undefined){
            const ref=normalizeObjectRef({domain:'label', type:row.source.kind, id:row.source.id});
            // The overlay already resolved this builtin's lifetime and names.
            // Avoid a second search, retention and Core query on every pan.
            const visible=ref&&(row.activeBuiltin
              ? state.resourceCapabilities?.builtinPlaces!==false&&isLayerItemVisible('labels',ref.id)
              : objectRefVisible(ref));
            symbol=visible?{ref,key:ref.key,place:true,coordinate:row.coordinate,selected:row.selected,priority:row.priority,
              marker:row.marker,minZoom:row.minZoom,maxZoom:row.maxZoom,lines:row.rows.map(label=>label.text)}:null;
            renderedPlaces.set(row,symbol);
          }
          if(symbol)placeLabelList.push(symbol);
        }
        for(let i=tail;i<previous.length;i++)placeLabelList.push(previous[i]);
        priorPlaceRows=placeCandidates;placeCandidateUpdates++;
      }else placeCandidateHits++;
      placeSourcesDirty=false;placeLabelContentDirty=false;lastPlaceCamera=camera;lastPlaceZoom=view.zoom;lastPlaceLimit=limit;lastPlaceUpdate=performance.now();
    }
    surface.labels.setCandidateGroups(namesVisible?countryLabelList:[], places?placeLabelList:[]); labelContentDirty = false;
  }
  function clear() {countryLabels.clear(); countryLabelList = []; dirtyCountryLabels.clear(); placeLabelList = [];priorPlaceRows=null;placeSourcesDirty=true;lastPlaceCamera=null;lastPlaceZoom=null;lastPlaceUpdate=-Infinity;lastNamesVisible=lastPlacesVisible=null;}
  function resetProject() {clear(); invalidate();}
  return Object.freeze({
    invalidate, markCountrySlot, setSelection, refreshView, update, resetProject,
    needsUpdate:() => labelContentDirty, pendingCountrySlots:() => dirtyCountryLabels.size,
    stats:() => ({placeCandidateUpdates,placeCandidateHits}), dispose:clear,
  });
}

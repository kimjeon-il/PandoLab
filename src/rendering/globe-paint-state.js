import { occupationAt } from '../document/territorial-affiliation.js';
import { activeGlobeParent } from './globe-temporal-presentation.js';
import { normalizeObjectRef } from '../document/object-ref-identity.js';
import { INTERACTION_ROLE_PRIORITY, layerStyle } from '../ui/layer-presentation.js';
import { globeInteractionStyles, globeRoleStyleKey, globeInteractionRoles, sameGlobeRoleInputs, emptyRoleStyles } from './globe-style-state.js';

// Own the mutable country/hydro/material presentation cache and its invalidation.
// The frame coordinator reads snapshots and announces changes, not individual flags.
export function createGlobePaintState({
  state, refs, hydroSlots, readPalette, territorialColor, territorialReferenceColor, objectRefVisible, highlightCandidates,
  onPickingChanged,
}) {
  let countryPaintInputsDirty = true, paintDirty = true, fullPaintDirty = true;
  let countryRolesDirty = true, countryEmphasisDirty = true, hydroRolesDirty = true, hydroStyleDirty = true;
  let layerPaintDirty = true, paletteDirty = true, renderPalette = null;
  const basePaint = new Map(), dirtyPaintSlots = new Set();
  let occupied=new Set(), visiblePaintSlots = new Set(), fillRoles = new Map(), hydroRoles = new Map(), waterRoles = new Map();
  let style = null, roleStyles = emptyRoleStyles, interactionRefs = globeInteractionRoles(null);
  const paintStats = {countrySlots:0, countryRoleUpdates:0, hydroRoleUpdates:0, paletteUpdates:0};
  function markCountryInputs() {countryPaintInputsDirty = countryRolesDirty = paintDirty = true;}
  function markHydroInputs() {hydroRolesDirty = hydroStyleDirty = paintDirty = true; onPickingChanged();}
  function markCountryBase() {countryPaintInputsDirty = paintDirty = true;}
  function markCountrySlot(slot) {dirtyPaintSlots.add(slot); paintDirty = true;}
  function markCountryRoles() {countryRolesDirty = paintDirty = true;}
  function markHydroRoles() {hydroRolesDirty = paintDirty = true;}
  function markHydroStyle() {hydroStyleDirty = paintDirty = true;}
  function markPhysicalStyle() {paletteDirty = hydroStyleDirty = paintDirty = true;}
  function markPalette() {paletteDirty = paintDirty = true;}
  function markLayers() {layerPaintDirty = paintDirty = true;}
  function setSelection(value) {
    const roles = globeInteractionRoles(value, highlightCandidates());
    const country = !sameGlobeRoleInputs(interactionRefs.territorial, roles.territorial);
    const hydro = !sameGlobeRoleInputs(interactionRefs.hydro, roles.hydro);
    if (country)markCountryRoles();
    if (hydro)markHydroRoles();
    interactionRefs = roles;
    return country || hydro;
  }
  function setInteractionStyle(value) {
    const next = globeInteractionStyles(value);
    const fill = globeRoleStyleKey(roleStyles,'fill')!==globeRoleStyleKey(next,'fill');
    const outline = globeRoleStyleKey(roleStyles,'outline')!==globeRoleStyleKey(next,'outline');
    const water = style?.selection.color!==value?.selection.color;
    if (!fill && !outline && !water && Boolean(style)===Boolean(value))return false;
    if (water)markHydroStyle();
    if (fill) {
      countryEmphasisDirty = true;
      markHydroStyle();
    }
    if (outline)markCountryRoles();
    if (Boolean(style)!==Boolean(value)) {markCountryRoles(); markHydroRoles();}
    style = value; roleStyles = next;
    return true;
  }
  function refreshPalette(surface) {
    if (paletteDirty) {
      const next = readPalette();
      if (!renderPalette||renderPalette.defaultLand!==next.defaultLand) {fullPaintDirty = true; markCountryInputs();}
      if (!renderPalette||renderPalette.ocean!==next.ocean)hydroStyleDirty = true;
      renderPalette = next; surface?.setPalette(next); paletteDirty = false; paintStats.paletteUpdates++;
    }
  }
  function updatePaint(surface, {activeSlots, activeSlotByKey, features, descendantsOf, bordersNeeded}) {
    refreshPalette(surface);
    const changed = new Set();
    if (fullPaintDirty||countryPaintInputsDirty||dirtyPaintSlots.size) {
      const colors = layerStyle(state.layerPresentation,'objects').colorVisible!==false;
      const pendingSlots = fullPaintDirty||countryPaintInputsDirty?new Set([...basePaint.keys(), ...activeSlots]):dirtyPaintSlots;
      let nextVisible = null, nextOccupied=null;
      for (const slot of pendingSlots) {
        paintStats.countrySlots++;
        const previous = basePaint.get(slot);
        const ref=refs[slot], feature=activeSlots.has(slot)?features.get(ref.id):null;
        const relation=occupationAt(feature?.properties?.metadata,state.timelineCursor);
        const visible=activeSlots.has(slot)&&Boolean(objectRefVisible(ref)), wartime=visible&&relation?.phase==='wartime';
        if(wartime!==occupied.has(slot)){
          nextOccupied??=new Set(occupied);
          if(wartime)nextOccupied.add(slot);else nextOccupied.delete(slot);
        }
        if (!activeSlots.has(slot)) {
          if (previous) {basePaint.delete(slot); changed.add(slot);}
          if (visiblePaintSlots.has(slot)) {nextVisible??=new Set(visiblePaintSlots); nextVisible.delete(slot);}
          continue;
        }
        const color=colors?(wartime?territorialReferenceColor(relation.territorialOwnerId):territorialColor(feature)):null;
        const stripeColor=wartime&&colors?territorialReferenceColor(relation.occupierId):undefined, ownerId=wartime?relation.territorialOwnerId:undefined;
        const regionIds=wartime&&relation.regionalOwners?.length?relation.regionalOwners.map(r=>r.territorialOwnerId):undefined;
        const regionChange=regionIds?.length!==previous?.regionIds?.length||regionIds?.some((id,i)=>id!==previous.regionIds[i]);
        if(regionChange){onPickingChanged();countryRolesDirty=true;}
        if(previous&&previous.ownerId!==ownerId)countryRolesDirty=true;
        if(fullPaintDirty||!previous||previous.color!==color||previous.visible!==visible||previous.stripeColor!==stripeColor||previous.ownerId!==ownerId||regionChange){
          basePaint.set(slot,wartime?{color,visible,stripeColor,ownerId,regionIds}:{color,visible});changed.add(slot);
        }
        if (visible!==visiblePaintSlots.has(slot)) {
          nextVisible??=new Set(visiblePaintSlots); if (visible)nextVisible.add(slot); else nextVisible.delete(slot);
        }
      }
      if(nextOccupied){occupied=nextOccupied;nextVisible??=new Set(visiblePaintSlots);}
      if (nextVisible) {visiblePaintSlots = nextVisible; countryRolesDirty = true; onPickingChanged();}
      countryPaintInputsDirty = false; dirtyPaintSlots.clear();
    }
    if (countryRolesDirty) {
      const nextRoles = new Map();
      if (style)for (const [key, {code}] of interactionRefs.territorial) {
        const slot = activeSlotByKey.get(key); if (slot!==undefined&&visiblePaintSlots.has(slot))nextRoles.set(slot, code);
      }
      // Only direct targets own outlines. Resolve fills from the current
      // temporal hierarchy, without adding descendants to the selection.
      const fills=new Map(nextRoles);
      for(const [slot,code] of nextRoles){
        if(code<INTERACTION_ROLE_PRIORITY.hover)continue;
        const id=refs[slot].id;
        for(const target of occupied)if(basePaint.get(target).ownerId===id&&code>(fills.get(target)??0))fills.set(target,code);
        if(activeGlobeParent(features,id))continue;
        for(const child of descendantsOf(id)){
          const key=normalizeObjectRef({domain:'territorial',type:'entity',id:child}).key;
          const childSlot=activeSlotByKey.get(key);
          if(visiblePaintSlots.has(childSlot)&&code>(fills.get(childSlot)??0))fills.set(childSlot,code);
        }
      }
      for(const slot of new Set([...fillRoles.keys(),...fills.keys()]))if(fillRoles.get(slot)!==fills.get(slot))changed.add(slot);
      fillRoles=fills;
      // A neighboring hover stroke can look like an extension of the
      // persistent selection along the coast. Keep hover fill and picking,
      // but reserve the emphasized outlines for the selection and candidates.
      const hasSelection=[...nextRoles.values()].some(code=>code>=INTERACTION_ROLE_PRIORITY.secondary);
      const outlineRoles=hasSelection
        ? new Map([...nextRoles].filter(([,code])=>code!==INTERACTION_ROLE_PRIORITY.hover))
        : nextRoles;
      surface.setBorderRoles(outlineRoles,roleStyles);
      countryRolesDirty = false; paintStats.countryRoleUpdates++;
    }
    if (countryEmphasisDirty)for (const slot of fillRoles.keys())changed.add(slot);
    if (changed.size)surface.setCountryPaint([...changed].map(slot => {
      const base = basePaint.get(slot)??{color:null, visible:false}, role = fillRoles.get(slot), appearance = roleStyles[role];
      return [slot, {...base, highlight:appearance?{color:appearance.color, alpha:appearance.fillAlpha, priority:role}:null}];
    }), {full:changed.size>Math.max(64, activeSlots.size/2)});
    if (hydroRolesDirty) {
      hydroRoles = new Map(); waterRoles = new Map();
      if (style)for (const {ref, code} of interactionRefs.hydro.values()) {
        if (!objectRefVisible(ref))continue;
        const slot = hydroSlots.get(ref.id); if (slot!==undefined)hydroRoles.set(slot, code);
        waterRoles.set(ref.id, code);
      }
      hydroRolesDirty = false; hydroStyleDirty = true; paintStats.hydroRoleUpdates++;
    }
    if (hydroStyleDirty) {surface.setHydroPaint(hydroRoles, waterRoles, roleStyles, style?.selection.color); hydroStyleDirty = false;}
    if (layerPaintDirty) {
      surface.setLayerVisibility('lakes',state.layerVisibility.lakes!==false);
      surface.setLayerVisibility('borders', bordersNeeded()&&layerStyle(state.layerPresentation,'objects').boundaryVisible!==false); layerPaintDirty = false;
    }
    paintDirty = fullPaintDirty = countryEmphasisDirty = false;
  }
  function resetProject() {
    dirtyPaintSlots.clear();
    countryPaintInputsDirty = paintDirty = countryRolesDirty = hydroRolesDirty = hydroStyleDirty = layerPaintDirty = true;
  }
  return Object.freeze({
    initializePalette:() => {renderPalette = readPalette(); return renderPalette;},
    currentPalette:() => renderPalette??readPalette(), roleStyles:() => roleStyles,
    visibleSlots:() => visiblePaintSlots, occupationSlots:()=>occupied,
    pendingCountrySlots:() => dirtyPaintSlots.size, needsUpdate:() => paintDirty,
    markCountryInputs, markCountryBase, markCountrySlot, markCountryRoles, markHydroInputs,
    markHydroRoles, markHydroStyle, markPhysicalStyle, markPalette, markLayers,
    setSelection, setInteractionStyle, refreshPalette, updatePaint, resetProject,
    stats:() => ({...paintStats}), dispose:() => {basePaint.clear(); dirtyPaintSlots.clear();},
  });
}

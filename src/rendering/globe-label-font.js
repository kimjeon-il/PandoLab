import { GLOBE_LABEL_FONT_FAMILY, GLOBE_LABEL_FONT_PATH, GLOBE_LABEL_WEIGHT_RANGE } from './globe-label-raster.js';
import { territorialNamesVisible } from '../ui/layer-presentation.js';
import { COUNTRY_LABEL_MIN_ZOOM } from './label-layout.js';
import { PLACE_DISPLAY_ZOOM_FLOOR } from '../map/map-display-zoom.js';

export function createGlobeLabelFont({state,readView,isDisposed,labelContent,invalidate,reportError}){
  let face, fontReady=false,fontPending=null,fontFailed=false,lastLabelsNeeded=false;
  function needed(view=readView()) {
    return view.zoom>=COUNTRY_LABEL_MIN_ZOOM&&territorialNamesVisible(state)||view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR&&state.layerVisibility.labels!==false;
  }
  function ensure(wanted = needed()) {
    if (wanted!==lastLabelsNeeded) {lastLabelsNeeded = wanted; labelContent.invalidate({countries:wanted});}
    if (!wanted||fontReady)return true;
    if (fontPending||fontFailed)return false;
    const url=new URL(GLOBE_LABEL_FONT_PATH,document.baseURI);
    face=new FontFace(GLOBE_LABEL_FONT_FAMILY,'url("'+url.href+'")',{weight:GLOBE_LABEL_WEIGHT_RANGE});
    fontPending = face.load().then(() => {
      if (isDisposed())return;
      document.fonts.add(face);
      fontReady = true; labelContent.invalidate({countries:false}); invalidate('three-label-font-ready');
    }).catch (error => {
      if (isDisposed())return;
      fontFailed = true;
      reportError(error,'지도 글꼴을 불러오지 못했습니다.','PL-THREE-FONT-001');
    }).finally(() => {fontPending = null;});
    return false;
  }
  return {needed,ensure,dispose(){if(fontReady)document.fonts.delete(face);},ready:()=>fontReady,retry:()=>{fontFailed=false;}};
}

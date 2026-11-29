import { territorialNamesVisible } from '../ui/layer-presentation.js';
import { COUNTRY_LABEL_MIN_ZOOM } from './three-globe-labels.js';
import { PLACE_DISPLAY_ZOOM_FLOOR } from '../map/map-display-zoom.js';

export function createGlobeLabelFont({state,readView,isDisposed,labelContent,invalidate,reportError}){
  let fontReady=false,fontPending=null,fontFailed=false,lastLabelsNeeded=false;
  function needed() {
    const view=readView();
    return view.zoom>=COUNTRY_LABEL_MIN_ZOOM&&territorialNamesVisible(state)||view.zoom>=PLACE_DISPLAY_ZOOM_FLOOR&&state.layerVisibility.labels!==false;
  }
  function ensure(wanted = needed()) {
    if (wanted!==lastLabelsNeeded) {lastLabelsNeeded = wanted; labelContent.invalidate({countries:wanted});}
    if (!wanted||fontReady)return true;
    if (fontPending||fontFailed)return false;
    fontPending = Promise.all([document.fonts.load('800 56px "Pretendard Variable"','대한민국'), document.fonts.load('600 56px "Pretendard Variable"','대한민국')]).then(() => {
      if (isDisposed())return;
      fontReady = true; labelContent.invalidate({countries:false}); invalidate('three-label-font-ready');
    }).catch (error => {
      if (isDisposed())return;
      fontFailed = true;
      reportError(error,'지도 글꼴을 불러오지 못했습니다.','PL-THREE-FONT-001');
    }).finally(() => {fontPending = null;});
    return false;
  }
  return {needed,ensure,ready:()=>fontReady,retry:()=>{fontFailed=false;}};
}

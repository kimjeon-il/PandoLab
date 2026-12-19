import { GLOBE_LABEL_FONT_FAMILY, GLOBE_LABEL_FONT_PATH, GLOBE_LABEL_WEIGHT_RANGE } from './globe-label-raster.js';

export function createGlobeLabelFont({isDisposed,labelContent,invalidate,reportError}){
  let face, fontReady=false,fontPending=null,fontFailed=false;
  function ensure(wanted) {
    if (!wanted||fontReady)return true;
    if (fontPending||fontFailed)return false;
    const url=new URL(GLOBE_LABEL_FONT_PATH,document.baseURI);
    face=new globalThis.FontFace(GLOBE_LABEL_FONT_FAMILY,'url("'+url.href+'")',{weight:GLOBE_LABEL_WEIGHT_RANGE});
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
  return {ensure,dispose(){if(fontReady)document.fonts.delete(face);},ready:()=>fontReady,retry:()=>{fontFailed=false;}};
}

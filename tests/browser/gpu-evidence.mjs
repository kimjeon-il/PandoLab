const softwareRenderer=/swiftshader|llvmpipe|softpipe|software raster|software renderer|microsoft basic render|\bwarp\b|swrast|lavapipe/i;
const knownHardware=/nvidia|geforce|quadro|radeon|amd|intel|apple|adreno|mali|powervr|vivante|arc graphics/i;
const evidence=(classification,reason)=>({classification,hardware:classification==='hardware',reason});
export function classifyGpuEvidence(info,system){
  if(!info?.unmasked||!info.renderer||info.webgl2===false)return evidence('unverified','Unmasked WebGL2 renderer unavailable');
  const adapter=info.renderer+' '+(info.vendor??'');
  if(softwareRenderer.test(adapter)||softwareRenderer.test(system?.gpu?.auxAttributes?.glRenderer??'')||system?.gpu?.auxAttributes?.softwareRendering===true)
    return evidence('software','Software WebGL renderer: '+info.renderer);
  const status=system?.gpu?.featureStatus??{};
  if(!/^enabled/.test(String(status.webgl2??status.webgl??'')))return evidence('unverified','CDP does not confirm enabled WebGL2');
  if(!knownHardware.test(adapter))return evidence('unverified','Unverified physical GPU adapter: '+info.renderer);
  return evidence('hardware','Unmasked hardware adapter and enabled WebGL2 confirmed');
}
export async function browserGpuInfo(browser){
  const session=await browser.newBrowserCDPSession();
  try{
    const {gpu}=await session.send('SystemInfo.getInfo');
    return {gpu:{devices:gpu.devices,featureStatus:gpu.featureStatus,auxAttributes:{
      glRenderer:gpu.auxAttributes?.glRenderer,glVendor:gpu.auxAttributes?.glVendor,
      softwareRendering:gpu.auxAttributes?.softwareRendering}}};
  }finally{await session.detach();}
}

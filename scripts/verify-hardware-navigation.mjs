// Explicit local diagnostic: a real adapter cannot be certified by a
// hosted software-rendered CI runner. Reuse installed dependencies, the
// current committed data pin and the standard scoped browser runner.
import {spawnSync,execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {mkdir,writeFile} from 'node:fs/promises';
import {classifyGpuEvidence,browserGpuInfo} from '../tests/browser/gpu-evidence.mjs';

const root=resolve(process.cwd());
if(execFileSync('git',['status','--porcelain','--untracked-files=no'],{cwd:root,encoding:'utf8'}).trim())
  throw Error('Commit tracked source changes before taking a comparable measurement');
const env={...process.env,PANDOLAB_GPU_MODE:'hardware',PANDOLAB_BENCHMARK_CAPTURE:'1',PANDOLAB_HARDWARE_HEADED:'1',
  PANDOLAB_BROWSER_CHANNEL:process.env.PANDOLAB_BROWSER_CHANNEL||(process.env.PANDOLAB_BROWSER_EXECUTABLE?'':process.platform==='win32'?'msedge':'chrome')};
delete env.PANDO_PUBLIC_URL;delete env.PANDOLAB_TEST_BASE_URL;
const mode=process.argv[2]??'navigation';
if(process.argv.length>3||!['navigation','spatial'].includes(mode))throw Error('Usage: node scripts/verify-hardware-navigation.mjs [navigation|spatial]');
const run=args=>{
  const result=spawnSync(process.execPath,args,{cwd:root,env,stdio:'inherit',windowsHide:true});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error('Hardware diagnostic blocked or failed (exit '+result.status+')');
};
const {chromium}=await import('@playwright/test');
const browser=await chromium.launch({headless:false,channel:env.PANDOLAB_BROWSER_CHANNEL||undefined,
  executablePath:env.PANDOLAB_BROWSER_EXECUTABLE||undefined,args:process.platform==='win32'?['--use-angle=d3d11']:[]});
try{
  const page=await browser.newPage();
  const info=await page.evaluate(()=>{
    const gl=document.createElement('canvas').getContext('webgl2');
    if(!gl)return {unmasked:false,renderer:null,webgl2:false};
    const debug=gl.getExtension('WEBGL_debug_renderer_info');
    return {unmasked:!!debug,renderer:debug?gl.getParameter(debug.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER),
      vendor:debug?gl.getParameter(debug.UNMASKED_VENDOR_WEBGL):gl.getParameter(gl.VENDOR),webgl2:true};
  });
  const system=await browserGpuInfo(browser),gpu=classifyGpuEvidence(info,system);
  await mkdir('test-results',{recursive:true});
  await writeFile('test-results/hardware-gpu-evidence.json',JSON.stringify({info,system,gpu},null,2)+'\n');
  console.log('[hardware-preflight]',JSON.stringify({info,system,gpu}));
  if(!gpu.hardware)throw Error('HARDWARE VERIFICATION BLOCKED: '+gpu.reason);
}finally{await browser.close();}
run(['tools/data/library-data.mjs','--prepare-metadata']);
run(['scripts/run-application-checks.mjs','--group=browser','--file=tests/browser/viewer.spec.mjs',
  '--test-name-pattern='+(mode==='spatial'?'Viewer A/B visible geometry submission benchmark':'Viewer A/B frame benchmark')]);

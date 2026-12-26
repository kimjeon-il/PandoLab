import {defineConfig} from '@playwright/test';
const external=process.env.PANDO_PUBLIC_URL||process.env.PANDOLAB_TEST_BASE_URL;
const baseURL=external||`http://127.0.0.1:${Number(process.env.PANDOLAB_TEST_PORT||4187)}`;
const isolatedAnalyticSoftware=(external==='http://127.0.0.1:1'||process.env.PANDOLAB_ANALYTIC_PREVIEW_SMOKE==='1')&&process.env.PANDOLAB_GPU_MODE==='software-diagnostic';
export default defineConfig({
  outputDir:'test-results/viewer',
  testDir:'./tests/browser',testMatch:'viewer.spec.mjs',fullyParallel:false,workers:1,
  timeout:120_000,expect:{timeout:15_000},reporter:[['list'],['./tests/browser/nonempty-reporter.mjs']],
  use:{baseURL,browserName:'chromium',channel:process.env.PANDOLAB_BROWSER_CHANNEL||undefined,
    headless:process.env.PANDOLAB_HARDWARE_HEADED!=='1',
    launchOptions:{executablePath:process.env.PANDOLAB_BROWSER_EXECUTABLE||undefined,
      args:isolatedAnalyticSoftware?['--use-angle=swiftshader','--enable-unsafe-swiftshader']:process.platform==='win32'?['--use-angle=d3d11']:[]},
    trace:'retain-on-failure',screenshot:'only-on-failure'},
  webServer:external?undefined:{command:`"${process.execPath}" tests/browser/server.mjs`,url:baseURL,
    reuseExistingServer:false,timeout:1_200_000},
});

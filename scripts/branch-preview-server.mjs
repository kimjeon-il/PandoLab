// Read-only, branch-local HTTP preview for GitHub Codespaces.
// Nothing outside index.html and assets/ is exposed by the forwarded port.
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportPath } from "../tools/data/report-paths.mjs";
import {libraryConfig,libraryMaterializedRoot} from "../tools/data/library-context.mjs";

const sourceRoot=fileURLToPath(new URL('../', import.meta.url));
const MIME=Object.freeze({
  '.html':'text/html; charset=utf-8',
  '.css':'text/css; charset=utf-8',
  '.js':'text/javascript; charset=utf-8',
  '.mjs':'text/javascript; charset=utf-8',
  '.json':'application/json; charset=utf-8',
  '.svg':'image/svg+xml',
  '.png':'image/png',
  '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg',
  '.webp':'image/webp',
  '.ico':'image/x-icon',
  '.woff':'font/woff',
  '.woff2':'font/woff2',
  '.ttf':'font/ttf',
  '.wasm':'application/wasm',
  '.bin':'application/octet-stream',
  '.gz':'application/gzip',
});
export const previewFileIdentity = stats => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`;
function contained(root,file) {
  const rel=relative(root,file);
  return rel!=='' && rel!=='..' && !rel.startsWith('..'+sep) && !rel.startsWith('/') && !rel.startsWith('\\');
}
function readOnlyResponse(req,res,root,options,runtime) {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET' && req.method!=='HEAD') {
    res.writeHead(405,{'Allow':'GET, HEAD'}).end('Method not allowed');
    return;
  }
  let pathname;
  try { pathname=decodeURIComponent(new URL(req.url||'/', 'http://localhost').pathname); }
  catch { res.writeHead(400).end('Invalid URL'); return; }
  if (options.handleRequest?.(req, res, pathname)) return;
  if(pathname==='/__preview_health') {
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
    if(req.method==='HEAD')res.end();
    else res.end('{"ok":true,"preview":"pando-branch-preview"}');
    return;
  }
  const filename=pathname==='/'?'index.html':pathname.slice(1);
  const isReport = options.reports === true && filename.startsWith('reports/');
  if (options.assets || isReport) {
    let asset;
    try { asset = isReport ? { file: reportPath(filename, { root, access: 'read' }) } : options.assets().get(filename); }
    catch { res.writeHead(404).end('Report not found'); return; }
    if (!asset) { res.writeHead(404).end('Not found'); return; }
    let bytes = asset.bytes, file = asset.file, size;
    try {
      const stats = bytes ? null : statSync(file, { bigint: true });
      if (asset.identity && previewFileIdentity(stats) !== asset.identity) { res.writeHead(503).end('Asset changed; wait for a validated refresh.'); return; }
      size = bytes ? bytes.length : Number(stats.size);
    }
    catch { res.writeHead(404).end('Not found'); return; }
    let start = 0, end = size - 1, status = 200;
    if (req.headers.range) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      if (!range || (start = Number(range[1])) >= size || (end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1) < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return;
      }
      status = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.writeHead(status, { 'Content-Type': MIME[extname(filename)] || 'application/octet-stream', 'Content-Length': Math.max(0, end - start + 1), 'Accept-Ranges': 'bytes' });
    if (req.method === 'HEAD' || size === 0) { res.end(); return; }
    if (bytes) { res.end(bytes.subarray(start, end + 1)); return; }
    const stream = createReadStream(file, { start, end });
    stream.on('error', () => res.destroy()); res.on('close', () => stream.destroy()); stream.pipe(res); return;
  }
  if(filename!=='index.html' && !/^assets\/[A-Za-z0-9._/-]+$/.test(filename)) {
    res.writeHead(404).end('Not found');return;
  }
  if(filename.split('/').some(part=>part==='.'||part==='..'||!part)) {
    res.writeHead(403).end('Forbidden');return;
  }
  let file,stats;
  try {
    file=realpathSync(resolve(root,filename));
    const mounted=runtime&&runtime.mounts.some(mount=>filename.startsWith(mount+'/'))&&file===resolve(runtime.path,filename);
    if(!contained(root,file)&&!mounted) {res.writeHead(403).end('Forbidden');return;}
    stats=statSync(file);
    if(!stats.isFile()) {res.writeHead(404).end('Not found');return;}
  } catch {res.writeHead(404).end('Not found');return;}
  res.writeHead(200,{
    'Content-Type':MIME[extname(file).toLowerCase()]||'application/octet-stream',
    'Content-Length':stats.size,
  });
  if(req.method==='HEAD'){res.end();return;}
  const stream=createReadStream(file);
  stream.on('error',()=>{if(!res.headersSent)res.writeHead(500).end('Read error');else res.destroy();});
  res.on('close',()=>stream.destroy());
  stream.pipe(res);
}

export function createBranchPreviewServer(root=sourceRoot, options={}) {
  const resolved=realpathSync(resolve(root));
  const runtime=!options.pinnedAssetsOnly&&existsSync(resolve(resolved,'config/library-data.json'))?{path:libraryMaterializedRoot(resolved),mounts:libraryConfig(resolved).mounts.filter(path=>path!=='geography')}:null;
  return createServer((req,res)=>readOnlyResponse(req,res,resolved,options,runtime));
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const port=Number(process.env.PANDOLAB_PREVIEW_PORT||4173);
  if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid PANDOLAB_PREVIEW_PORT');
  // frontend-dev-server imports this module. A top-level await import back
  // into frontend-dev-server deadlocks module evaluation (Node exit code 13).
  // Defer the reverse import until this module has finished evaluating.
  setImmediate(async()=>{
    try{
      const {startDevelopmentServer}=await import('./frontend-dev-server.mjs');
      const app=await startDevelopmentServer({product:'viewer',port});
      for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>app.close().then(()=>process.exit(0),error=>{console.error(error);process.exit(1);}));
      console.log('Branch preview ready at http://127.0.0.1:'+port+'/');
    }catch(error){
      console.error('PANDO_PREVIEW_BOOTSTRAP_FAILED:',error);
      process.exitCode=1;
    }
  });
}

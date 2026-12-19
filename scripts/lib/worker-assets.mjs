import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { bundleFrontendModules, dynamicExpressions } from './product-assets.mjs';

/** Worker modules have a content-addressed root. Only the depth of the
 * prefix matters for URLs that target the outer deployment (WASM and data). */
export async function buildWorkerAsset({ root, entry, readSource = path => readFileSync(resolve(root, path), 'utf8') }) {
  const entries = new Set([entry]);
  function prepare(path) {
    const source = readSource(path).replace(/\r\n?/g, '\n');
    const directory = posix.dirname(path);
    const output = 'assets/worker-runtime/version/' + directory;
    const local = specifier => posix.join(directory, specifier);
    const deployed = specifier => posix.relative(output, local(specifier)) + (specifier.endsWith('/') ? '/' : '');
    if (/\bimportScripts\s*\(/.test(source)) throw Error('Unsupported classic Worker dependency in ' + path);
    for (const match of source.matchAll(/\bimport\s*\(\s*(?!['"`\s])([^)]*)\)/g)) {
      const expression = match[1].trim();
      if (!dynamicExpressions[path]?.includes(expression)) throw Error(`Uncatalogued dynamic Worker dependency in ${path}: ${expression}`);
    }
    // A versioned metadata import belongs to the invoking deployment. Avoid
    // treating its version as a filesystem glob while bundling.
    const code = source.replace(/\bimport\s*\(\s*`([./\w-]+\.js)\?([^`]+)`\s*\)/g,
      (_call, specifier, query) => {
        if (local(specifier) !== 'assets/js/build-meta.js') throw Error('Uncatalogued Worker metadata URL: ' + specifier);
        return `import(new URL(\`${deployed(specifier)}?${query}\`,import.meta.url).href)`;
      });
    if (/\bimport\s*\(\s*`/.test(code)) throw Error('Uncatalogued dynamic Worker import in ' + path);
    return code.replace(/new URL\((['"])([^'"]+)\1,\s*(import\.meta\.url|self\.location\.href)\)/g,
      (call, _quote, specifier, base) => {
        if (!specifier.startsWith('.')) return call;
        if (specifier.endsWith('.js')) {
          // The place store is loaded after RPC registration, with a runtime
          // revision. Keep its actual entry URL even when its imports split.
          const target = local(specifier);
          if (path !== entry && !entries.has(target)) throw Error('Unknown Worker module URL: ' + target);
          entries.add(target);
          return call;
        }
        return `new URL(${JSON.stringify(deployed(specifier))}, ${base})`;
      });
  }
  const main = prepare(entry);
  const bundled = await bundleFrontendModules({root,entries:[...entries],
    accept:path=>/^assets\/js\/(?:modules|workers)\/[\w-]+\.js$/.test(path),
    readSource:path=>path===entry?main:prepare(path)});
  const digest = createHash('sha256').update('pando-worker-esm-v1\0').update(entry);
  const output = [...bundled.files].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [path, source] of output) digest.update('\0' + path + '\0' + source);
  const prefix = `assets/worker-runtime/${digest.digest('hex').slice(0, 32)}/`;
  const files = new Map(output.map(([path,source])=>[prefix+path,source]));
  return { url: prefix + entry, files };
}

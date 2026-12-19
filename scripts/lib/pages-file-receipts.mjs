import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The workflow supplies evidence only from a main run whose public check
// passed. Without both receipts, every staged file needs verification.
export function publishedPagesFiles(directory, repository, projectId) {
  if (!directory) return null;
  try {
    const previous = JSON.parse(readFileSync(resolve(directory, 'pages-evidence.json'), 'utf8'));
    const live = JSON.parse(readFileSync(resolve(directory, 'live.json'), 'utf8'));
    if (previous.schema !== 'pando-web-pages-staging' || previous.productMode !== 'viewer'
        || previous.dataRepository !== repository || previous.projectId !== projectId
        || !/^[a-f0-9]{40}$/.test(previous.sourceCommit) || !/^[a-f0-9]{40}$/.test(previous.dataCommit)
        || live.sourceCommit !== previous.sourceCommit || live.dataCommit !== previous.dataCommit
        || !Number.isSafeInteger(live.checkedFiles) || live.checkedFiles < 1
        || !Array.isArray(previous.files) || previous.fileCount !== previous.files.length) return null;
    const files = new Map();
    for (const file of previous.files) {
      if (typeof file.path !== 'string' || files.has(file.path)
          || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 0) return null;
      files.set(file.path, file);
    }
    return { sourceCommit: previous.sourceCommit, files };
  } catch {
    return null;
  }
}

// An unchanged file is still written into the new Pages artifact. Keep a
// local write receipt so the finalizer can detect later stage mutations
// without reopening and rehashing the same bytes.
export function stagedFileIdentity(location) {
  const stat = lstatSync(location, { bigint: true });
  if (!stat.isFile()) throw Error('Invalid Pages artifact file: ' + location);
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export function pagesFileNeedsByteCheck(evidence, file) {
  return !(evidence.transferScope?.previousCommit && file?.stagedIdentity);
}

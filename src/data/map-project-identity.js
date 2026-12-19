import { validateMapProjectManifest } from './map-project-manifest.js';

const fail = (code, message) => {throw Object.assign(new TypeError(message), {code});};
const sha = value => typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const revision = value => typeof value==='string'&&/^data-[0-9a-f]{32}$/.test(value);

export function mapProjectDocumentIdentity(meta) {
  const project = validateMapProjectManifest(meta?.mapProject);
  const manifestSha256 = meta?.mapProjectManifest?.sha256, dataRevision = meta?.dataRevision;
  if (!sha(manifestSha256)||!revision(dataRevision))
      fail('PL-PROJECT-IDENTITY','Project requires a verified manifest digest and data revision');
  return Object.freeze({projectId:project.projectId, manifestSha256, dataRevision});
}

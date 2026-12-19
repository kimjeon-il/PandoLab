// Map content belongs to the selected project; Viewer owns only resource roles
// and safe loading rules. A project can select catalog IDs without copying their dates or shapes.
export const MAP_PROJECT_ROLES = Object.freeze([
  'world','territorial','lakes','places','placeLifetimes',
  'physicalLand','preparedMeshes',
]);
export const regionalLandLayout = 'regional-land-v1';
const ROLES = new Set(MAP_PROJECT_ROLES);
const CATALOG_PATH = /^assets\/data\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const isRecord = value => value!==null&&typeof value==='object'&&!Array.isArray(value);
function requireOnly(value, allowed, label) {
  if (!isRecord(value)||Object.keys(value).some(key => !allowed.includes(key)))
    throw new TypeError('Invalid '+label+' fields');
}
export function mapProjectManifestSourcePath(projectId) {
  if (typeof projectId!=='string'||!/^[a-z][a-z0-9-]{0,63}$/.test(projectId))
    throw new TypeError('Invalid map project ID');
  return 'projects/'+projectId+'/manifest.json';
}
export function validateMapProjectManifest(input) {
  requireOnly(input, ['format','schemaVersion','projectId','name','documentFormat','resources','relatedProjects','initialView'],
    'map project manifest');
  if (input.format!=='pandolab-map-project-manifest'||input.schemaVersion!==1||
    input.documentFormat!=='pandolab-project-state'||typeof input.projectId!=='string'||
    !/^[a-z][a-z0-9-]{0,63}$/.test(input.projectId))
    throw new TypeError('Unsupported map project manifest identity or format');
  if (typeof input.name!=='string'||!input.name.trim())
    throw new TypeError('Map project requires a name');
  if (!isRecord(input.resources)||Object.keys(input.resources).length!==ROLES.size||
    Object.keys(input.resources).some(key => !ROLES.has(key)))
    throw new TypeError('Map project requires each supported resource role exactly once');
  const resources = {};
  for (const role of MAP_PROJECT_ROLES) {
    const entry = input.resources[role];
    requireOnly(entry, role==='territorial'?['catalog','selection']:['catalog'],'map project resource');
    const path = entry.catalog;
    if (typeof path!=='string'||!CATALOG_PATH.test(path)||
      path.split('/').some(part => !part||part==='.'||part==='..')||
      /[?#\\]/.test(path))
      throw new TypeError('Unsafe map project resource path: '+role);
    let selection;
    if (entry.selection!==undefined) {
      requireOnly(entry.selection,['include','exclude'],'territorial selection');
      const [key]=Object.keys(entry.selection), ids=entry.selection[key];
      if(Object.keys(entry.selection).length!==1||!Array.isArray(ids)||!ids.length||
        new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!id.trim()))
        throw new TypeError('Invalid territorial selection');
      selection=Object.freeze({[key]:Object.freeze([...ids])});
    }
    resources[role] = Object.freeze({catalog:path,...selection?{selection}:{}});
  }
  const options={};
  if(input.relatedProjects!==undefined){
    const ids=input.relatedProjects;
    if(!Array.isArray(ids)||ids.includes(input.projectId)||new Set(ids).size!==ids.length)
      throw new TypeError('Invalid related map projects');
    ids.forEach(mapProjectManifestSourcePath);
    options.relatedProjects=Object.freeze([...ids]);
  }
  if(input.initialView!==undefined){
    requireOnly(input.initialView,['center','zoom','month'],'map initial view');
    const {center,zoom,month}=input.initialView;
    if(!Array.isArray(center)||center.length!==2||!center.every(Number.isFinite)||
      Math.abs(center[0])>180||Math.abs(center[1])>90||!Number.isFinite(zoom)||
      typeof month!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw new TypeError('Invalid initial map view');
    options.initialView=Object.freeze({month,center:Object.freeze([...center]),zoom});
  }
  return Object.freeze({format:input.format, schemaVersion:input.schemaVersion,
    projectId:input.projectId, name:input.name.trim(), documentFormat:input.documentFormat,
    resources:Object.freeze(resources),...options});
}
export function mapProjectResourcePath(project, role) {
  if (!ROLES.has(role))throw new TypeError('Unknown map resource role');
  return validateMapProjectManifest(project).resources[role].catalog;
}
export function mapProjectResourcePaths(project) {
  const {resources} = validateMapProjectManifest(project);
  return Object.freeze([...new Set(MAP_PROJECT_ROLES.map(role => resources[role].catalog))]);
}

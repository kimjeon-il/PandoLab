import {createHash} from 'node:crypto';
import {readLocalModuleClosure} from './frontend-layout.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const lib=name=>'scripts/lib/'+name+'.mjs';

// Include the actual producer and its transitive imports. An assembled packet
// also depends on each calculation whose result it embeds, even when those
// owners are supplied by the caller rather than imported by the producer.
export function createMapRecordRecipe(readSourceBytes,{calculation,zlib=process.versions.zlib,dependencyCache}={}) {
  const source=[lib('globe-source')];
  const mesh=[lib('globe-mesh-preparation'),...source];
  const packet=[lib('globe-packet-writer')];
  const meshWriter=[lib('globe-mesh-writer')];
  const border=[lib('globe-border-geometry')];
  const pairs=[lib('globe-contact-pairs')];
  const contact=[lib('globe-border-contacts'),...pairs];
  const coast=[lib('globe-coast'),...border];
  const label=[lib('country-label-anchor')];
  let d3;
  const physicalChunks=[lib('globe-physical-chunks'),...mesh,...meshWriter];
  const physical=[lib('globe-physical-assets'),lib('globe-history-months'),...physicalChunks];
  const lakes=[lib('globe-lake-assets'),...mesh,...meshWriter];
  const territory=[lib('globe-territorial-assets'),...mesh,...packet,...label,...physicalChunks];
  const operations=new Map(),parsed=new Map(),sourceBytes=new Map();
  const content=path=>{
    if(!sourceBytes.has(path))sourceBytes.set(path,readSourceBytes(path));
    return sourceBytes.get(path);
  };
  function declare(kinds,roots,{native=false,compression=false,labels=false}={}) {
    let identity;
    const recipe=()=>{
      if(identity)return identity;
      const files=[...new Set(roots)].sort();
      // A short-lived tool can verify the exact same closure by file content
      // without running the JS parser over unrelated modules on every launch.
      const prior=dependencyCache?.get('analytic-source-index',files);
      let inputs;
      function unchanged([path,digest]){
        if(!/^(src|scripts|tools)\/[\w./-]+$/.test(path)||path.includes('..'))return false;
        try{return hash(content(path))===digest;}
        catch(error){if(error.code==='ENOENT')return false;throw error;}
      }
      if(prior?.length&&prior.every(unchanged))inputs=prior;
      else{
        const modules=readLocalModuleClosure(files,content,parsed);
        inputs=[...modules].sort(([a],[b])=>a.localeCompare(b)).map(([path,bytes])=>[path,hash(bytes)]);
        dependencyCache?.put('analytic-source-index',files,inputs);
      }
      if(labels)d3??=hash(content('assets/js-vendor/d3.min.js'));
      identity=hash(JSON.stringify([inputs,
        native?calculation:null,compression?zlib:null,labels?d3:null]));
      return identity;
    };
    for(const kind of kinds)operations.set(kind,recipe);
  }
  declare(['physical-mesh','lake-mesh'],mesh,{native:true});
  declare(['border-contact'],pairs,{native:true});
  declare(['border-view','border-lines'],contact,{native:true});
  declare(['border-slices','border-membership','border-phase'],border,{native:true});
  declare(['coast-parts','coast-group','coast-view'],coast,{native:true});
  declare(['land-alignment'],[lib('globe-land-alignment'),...source],{native:true});
  declare(['label-anchor'],label,{labels:true});
  declare(['analytic-label-anchor'],[...label,lib('globe-analytic-build')],{labels:true});
  declare(['analytic-input'],[lib('globe-analytic-source')]);
  declare(['analytic-topology'], [...label,lib('globe-analytic-topology'),lib('globe-analytic-outlines'),lib('globe-analytic-build')],{compression:true,labels:true});
  declare(['analytic-source-index','analytic-topology-page'],[lib('globe-analytic-topology')]);
  declare(['analytic-inspection-part'],[lib('globe-analytic-inspection')],{compression:true});
  declare(['stroke-gzip','core-read-gzip'],[lib('map-record-gzip')],{compression:true});
  declare(['country-cell'],meshWriter,{compression:true});
  declare(['stroke-chunks'],packet,{compression:true});
  declare(['border-packets','bound-strokes'],[...packet,...border],{native:true,compression:true});
  declare(['physical-chunks'],physicalChunks,{native:true,compression:true});
  declare(['globe-physical'],physical,{native:true,compression:true});
  declare(['physical-geometry'],[lib('globe-physical-geometry'),...source]);
  declare(['lake-chunks','globe-lakes'],lakes,{native:true,compression:true});
  declare(['globe-base'],territory,{native:true,compression:true,labels:true});
  declare(['face-mesh'],[lib('globe-territorial-faces')]);
  declare(['analytic-band-manifest','analytic-band-chunk'],[lib('globe-analytic-build'),lib('globe-analytic-source'),lib('globe-analytic-band-archive')],{compression:true});
  declare(['analytic-vector-band','analytic-vector-dependencies'],[lib('globe-analytic-vector-world'),lib('globe-analytic-vector-band-worker')],{compression:true});
  declare(['historical-vector-role-v1','historical-vector-role-content-v1'],[lib('globe-analytic-vector-world')],{compression:true});
  declare(['historical-role-coarse-v1','historical-role-coarse-content-v1'],[lib('globe-analytic-role-coarse-cache')],{compression:true});
  declare(['historical-role-plan-v1'],[lib('globe-analytic-role-plan-cache'),lib('globe-analytic-role-spatial-epochs'),lib('globe-analytic-vector-world')],{compression:true});
  declare(['analytic-display-atlas'],[lib('globe-analytic-display-atlas')],{compression:true});
  declare(['analytic-detail-atlas'],[lib('globe-analytic-detail-atlas')],{compression:true});
  declare(['analytic-physical-manifest','analytic-physical-chunk'],[lib('globe-analytic-build'),lib('globe-analytic-physical-band'),lib('globe-analytic-physical')],{native:true,compression:true});
  return kind=>{
    const recipe=operations.get(kind);
    if(!recipe)throw Error('Unknown map artifact recipe: '+kind);
    return recipe();
  };
}

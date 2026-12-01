import {execFileSync} from 'node:child_process';
import {readFileSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {resolve,posix} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Linter} from 'eslint';
import {loadNodeCore} from '../build/load-node-core.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:64*1024*1024});
const validSymbol=/^[A-Za-z_$][A-Za-z0-9_$]*$/;
const requested=new Set();
let inspectWasm=false;
for(const arg of process.argv.slice(2)){
  if(arg==='--wasm'){inspectWasm=true;continue;}
  if(!arg.startsWith('--symbol=')||!validSymbol.test(arg.slice(9)))
    throw Error('Use --symbol=Identifier (repeatable) and optional --wasm');
  requested.add(arg.slice(9));
}
const paths=git('ls-files','-z').split('\0').filter(Boolean);
const own=paths.filter(path=>!path.startsWith('assets/')&&!path.includes('/native/vendor/')&&
  path!=='tools/checks/audit-references.mjs'&&path!=='tools/checks/audit-native-symbols.py');
const native=own.filter(path=>/\.(?:cpp|cc|cxx|h|hpp|hxx)$/.test(path));
const scripts=own.filter(path=>/\.(?:js|mjs|cjs|jsx)$/.test(path));
const source=path=>readFileSync(resolve(root,path),'utf8');
const bindings=[],missing=own.filter(path=>!existsSync(resolve(root,path)));
const line=(s,i)=>s.slice(0,i).split('\n').length;
for(const path of native.filter(path=>path.includes('/native/bindings/')&&!missing.includes(path))){
  const text=source(path);
  for(const [kind,pattern] of [
    ['function',/\bemscripten::function\s*\(\s*"([A-Za-z_$][\w$]*)"/g],
    ['class',/\bemscripten::class_<[^>]+>\s*\(\s*"([A-Za-z_$][\w$]*)"/g],
    ['constant',/\bemscripten::constant\s*\(\s*"([A-Za-z_$][\w$]*)"/g],
    ['method',/\.function\s*\(\s*"([A-Za-z_$][\w$]*)"/g],
    ['static-method',/\.class_function\s*\(\s*"([A-Za-z_$][\w$]*)"/g],
    ['property',/\.property\s*\(\s*"([A-Za-z_$][\w$]*)"/g],
  ])for(const match of text.matchAll(pattern))bindings.push({kind,name:match[1],path,line:line(text,match.index)});
}
const names=requested.size?requested:new Set(bindings.map(b=>b.name));
if(!names.size)throw Error('No requested or discovered binding names');
const references=Object.fromEntries([...names].sort().map(name=>[name,[]]));
const nativeMentions=Object.fromEntries([...names].sort().map(name=>[name,[]]));
const parseErrors=[],edges=[],dynamic=[],linter=new Linter(),inventory=new Set(paths);
const scope=path=>path.startsWith('src/')?'runtime':path.startsWith('tests/')?'test':'tool';
function record(name,node,path,kind){
  if(typeof name==='string'&&names.has(name))
    references[name].push({path,line:node.loc.start.line,kind,scope:scope(path)});
}
function edge(node,path,kind){
  if(node?.type!=='Literal'||typeof node.value!=='string'){
    if(node)dynamic.push({path,line:node.loc.start.line,kind});
    return;
  }
  if(!node.value.startsWith('.'))return;
  const candidate=posix.normalize(posix.join(posix.dirname(path),node.value.split(/[?#]/,1)[0]));
  const target=[candidate,candidate+'.js',candidate+'.mjs',candidate+'/index.js'].find(p=>inventory.has(p));
  edges.push({from:path,to:target??candidate,kind,line:node.loc.start.line,resolved:!!target});
}
for(const path of scripts.filter(path=>!missing.includes(path))){
  const text=source(path);
  let ast=null,keys=null,last=null;
  for(const sourceType of ['module','script']){
    const messages=linter.verify(text,{languageOptions:{ecmaVersion:'latest',sourceType,parserOptions:{ecmaFeatures:{jsx:true},range:true}}});
    last=messages.find(m=>m.fatal);
    if(!last){const code=linter.getSourceCode();ast=code.ast;keys=code.visitorKeys;break;}
  }
  if(!ast){parseErrors.push({path,message:last?.message??'AST unavailable'});continue;}
  function visit(node,parent){
    if(!node)return;
    if(node.type==='Identifier')record(node.name,node,path,parent?.type==='MemberExpression'&&parent.property===node?'member':'identifier');
    if(node.type==='Literal'&&typeof node.value==='string')
      record(node.value,node,path,parent?.type==='CallExpression'?'dispatch-or-argument':'string');
    if(node.type==='MemberExpression'&&node.computed&&node.property.type!=='Literal'&&
      (parent?.type==='CallExpression'||parent?.type==='NewExpression')&&parent.callee===node)
      dynamic.push({path,line:node.loc.start.line,kind:'computed-call'});
    if(['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration','ImportExpression'].includes(node.type)&&node.source)
      edge(node.source,path,'module');
    if(node.type==='NewExpression'&&node.callee?.name==='URL'&&node.arguments[1]?.object?.type==='MetaProperty')
      edge(node.arguments[0],path,'module-url');
    if(node.type==='CallExpression'&&node.callee?.name==='importScripts')
      for(const arg of node.arguments)edge(arg,path,'worker-import');
    for(const key of keys[node.type]??[]){
      const children=Array.isArray(node[key])?node[key]:[node[key]];
      for(const child of children)if(child?.type)visit(child,node);
    }
  }
  visit(ast,null);
}
const token=/[A-Za-z_$][A-Za-z0-9_$]*/g;
for(const path of native.filter(path=>!missing.includes(path))){
  // Lexical evidence includes definitions/declarations; not a linker result.
  const text=source(path).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,m=>m.replace(/[^\n]/g,' '));
  const lines=text.split('\n');
  for(let i=0;i<lines.length;i++){
    const seen=new Set();
    for(const m of lines[i].matchAll(token))if(names.has(m[0])&&!seen.has(m[0])){
      seen.add(m[0]);nativeMentions[m[0]].push({path,line:i+1});
    }
  }
}
const graph=new Map();
for(const e of edges.filter(e=>e.resolved)){
  if(!graph.has(e.from))graph.set(e.from,[]);
  graph.get(e.from).push(e.to);
}
const reachable=new Set(),queue=['src/app/viewer.js'];
while(queue.length){
  const path=queue.pop();
  if(reachable.has(path))continue;
  reachable.add(path);queue.push(...(graph.get(path)??[]));
}
let wasm=null,wasmFailure=null;
if(inspectWasm){
  try{
    const core=await loadNodeCore({root});
    const objects=[['core',core]];
    for(const b of bindings.filter(b=>b.kind==='class'))
      if(typeof core[b.name]==='function'&&core[b.name].prototype)objects.push([b.name+'.prototype',core[b.name].prototype],[b.name,core[b.name]]);
    wasm={source:core.coreSourceSha256,abi:core.coreAbiVersion,compiler:core.coreCompilerVersion,
      symbols:Object.fromEntries([...names].sort().map(name=>[name,objects.filter(([,owner])=>name in owner).map(([owner])=>owner)]))};
  }catch(error){wasmFailure=String(error.message??error);}
}
const unique=rows=>[...new Set(rows.map(row=>row.path+':'+row.line))].length;
const summaries=[...names].sort().map(name=>({
  name,bindingKinds:[...new Set(bindings.filter(b=>b.name===name).map(b=>b.kind))],
  runtimeMentions:unique(references[name].filter(r=>r.scope==='runtime')),
  testMentions:unique(references[name].filter(r=>r.scope==='test')),
  toolMentions:unique(references[name].filter(r=>r.scope==='tool')),
  nativeLexicalMentions:unique(nativeMentions[name]),wasmOwners:wasm?.symbols[name]??null,
}));
const complete=!missing.length&&!parseErrors.length&&!wasmFailure;
const report={schema:'pando-reference-audit-v2',commit:git('rev-parse','HEAD').trim(),
  trackedSourceChanges:git('status','--porcelain','--untracked-files=no').trim(),complete,
  limitations:'Static identifier/string and C++ lexical mentions are not proof of use or non-use. Dynamic dispatch, generated bindings, external consumers and native link-time optimization may change reachability. Candidates require manual review.',
  requested:[...requested],bindings,summary:summaries,missing,parseErrors,dynamic,edges,viewerStaticallyReachable:[...reachable].sort(),references,nativeMentions,wasm,wasmFailure,
  reviewCandidates:complete?summaries.filter(row=>row.runtimeMentions===0).map(row=>row.name):[]};
const output=resolve(root,'test-results/reference-audit');
mkdirSync(output,{recursive:true});
writeFileSync(resolve(output,'references.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({complete,commit:report.commit,bindings:bindings.length,symbols:names.size,
  parseErrors:parseErrors.length,missing:missing.length,wasmFailure,reviewCandidates:report.reviewCandidates,output},null,2));
if(!complete)process.exitCode=1;

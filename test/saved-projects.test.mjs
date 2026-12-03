import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn,spawnSync,execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';
import {fixtureRoot,dataRoot,createSession} from '../src/session.mjs';
import {projectStorage} from '../src/storage.mjs';
import {normalizeScope} from '../src/scope.mjs';

const moduleUrl=new URL('../src/saved-projects.mjs',import.meta.url);
const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
function fixture(t) {
  const root=fixtureRoot('saved-project-test-'),source=path.join(root,'source'),storage=path.join(root,'bookmarks');
  fs.mkdirSync(source);
  t.after(()=>{
    assert.equal(path.dirname(root),path.join(dataRoot,'fixtures'));assert.ok(path.basename(root).startsWith('saved-project-test-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  return {root,source,storage};
}
const ok=result=>{assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};

test('saved project CRUD preserves normalized defaults, original Git work, sessions, and safety records',async t=>{
  const f=fixture(t),{listProjects,saveProject,removeProject}=await import(moduleUrl);
  assert.deepEqual(listProjects(f.storage),{projects:[]});assert.equal(fs.existsSync(f.storage),false);
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',f.source,...args]);
  const note=path.join(f.source,'note.txt');fs.writeFileSync(note,'HEAD');git('init','-q','--template=');git('add','note.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');
  const session=createSession(f.source,path.join(f.root,'sessions'));
  session.execute('fixture-edit',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  const index=fs.readFileSync(path.join(f.source,'.git','index')),audit=fs.readFileSync(session.auditPath);
  const stat=fs.statSync(f.source,{bigint:true});
  const key=createHash('sha256').update(JSON.stringify([String(stat.dev),String(stat.ino)])).digest('hex');
  const safetyFile=path.join(projectStorage,key,'sessions',session.id+'.json'),safety=fs.readFileSync(safetyFile);
  const saved=saveProject(f.source,{storage:f.storage});
  assert.match(saved.id,/^[a-f0-9]{64}$/);assert.equal(saved.source,fs.realpathSync.native(f.source));
  assert.deepEqual(saved.scope,normalizeScope());assert.equal(listProjects(f.storage).projects.length,1);
  const scope={protectedPaths:['Config'],excludePaths:['vendor'],contextPaths:['Docs/Guide.md']};
  const updated=saveProject(f.source,{scope,storage:f.storage});
  assert.equal(updated.id,saved.id);assert.equal(updated.createdAt,saved.createdAt);assert.deepEqual(updated.scope,normalizeScope(scope));
  assert.deepEqual(saveProject(f.source,{storage:f.storage}).scope,normalizeScope(scope));
  assert.deepEqual(removeProject(saved.id,{storage:f.storage}),{id:saved.id,removed:true});
  assert.deepEqual(listProjects(f.storage),{projects:[]});
  assert.deepEqual(fs.readFileSync(path.join(f.source,'.git','index')),index);assert.equal(git('show',':note.txt').toString(),'STAGED');
  assert.equal(fs.readFileSync(note,'utf8'),'USER DRAFT');assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'AI DRAFT');
  assert.deepEqual(fs.readFileSync(session.auditPath),audit);assert.deepEqual(fs.readFileSync(safetyFile),safety);
});

test('registry rejects unsafe scope, aliases and source overlap without rewriting existing metadata',async t=>{
  const f=fixture(t),{listProjects,saveProject,removeProject}=await import(moduleUrl);
  saveProject(f.source,{storage:f.storage});
  const file=path.join(f.storage,'registry.json'),before=fs.readFileSync(file);
  assert.throws(()=>saveProject(f.source,{scope:{protectedPaths:['../escape']},storage:f.storage}),/scope|path/i);
  assert.throws(()=>saveProject(f.source,{storage:path.join(f.source,'bookmarks')}),/overlap|source/i);
  assert.equal(fs.existsSync(path.join(f.source,'bookmarks')),false);
  const alias=path.join(f.root,'source-alias');fs.symlinkSync(f.source,alias,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>saveProject(alias,{storage:f.storage}),/alias|link|canonical/i);
  assert.throws(()=>removeProject('../bad',{storage:f.storage}),/ID|id/i);
  assert.deepEqual(fs.readFileSync(file),before);
  fs.writeFileSync(file,'{"unfinished":');
  assert.throws(()=>listProjects(f.storage),/registry|metadata|corrupt/i);
  assert.throws(()=>saveProject(f.source,{storage:f.storage}),/registry|metadata|corrupt/i);
  assert.equal(fs.readFileSync(file,'utf8'),'{"unfinished":');
});

test('failed registry publication leaves the previous complete catalog readable',async t=>{
  const f=fixture(t),{listProjects,saveProject}=await import(moduleUrl);
  const saved=saveProject(f.source,{storage:f.storage}),file=path.join(f.storage,'registry.json'),before=fs.readFileSync(file);
  const preload=path.join(f.root,'fail-publish.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(to===${JSON.stringify(file)})throw Object.assign(new Error('fixture publication failure'),{code:'EIO'});return rename(from,to);};`);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,'--input-type=module','-e',
    `import {saveProject} from ${JSON.stringify(moduleUrl.href)};saveProject(${JSON.stringify(f.source)},{scope:{protectedPaths:['docs']},storage:${JSON.stringify(f.storage)}});`],
  {encoding:'utf8',windowsHide:true});
  assert.notEqual(result.status,0);assert.match(result.stderr,/publication failure/);
  assert.deepEqual(fs.readFileSync(file),before);assert.deepEqual(listProjects(f.storage).projects,[saved]);
});

test('project CLI saves and removes defaults in isolated app data and serializes simultaneous saves',async t=>{
  const f=fixture(t),env={...process.env,LOCALAPPDATA:path.join(f.root,'local')};
  const run=(...args)=>spawnSync(process.execPath,[cli,'project',...args],{env,encoding:'utf8',windowsHide:true});
  const scopeFile=path.join(f.root,'scope.json');fs.writeFileSync(scopeFile,JSON.stringify({protectedPaths:['Config']}));
  const saved=ok(run('save',f.source,'--scope-file',scopeFile));assert.deepEqual(saved.scope,normalizeScope({protectedPaths:['Config']}));
  assert.deepEqual(ok(run('list')).projects.map(project=>project.id),[saved.id]);
  const sources=['second','third'].map(name=>path.join(f.root,name));for(const source of sources)fs.mkdirSync(source);
  const calls=sources.map(source=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'project','save',source],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    child.once('error',reject);child.once('close',status=>resolve({status,stdout,stderr}));
  }));
  for(const result of await Promise.all(calls))ok(result);
  assert.equal(ok(run('list')).projects.length,3);
  assert.deepEqual(ok(run('remove',saved.id)),{id:saved.id,removed:true});
  assert.equal(ok(run('list')).projects.length,2);assert.equal(run('remove','bad-id').status,1);
  assert.equal(fs.existsSync(path.join(f.source,'registry.json')),false);
});

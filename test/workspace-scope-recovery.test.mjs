import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot,snapshot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const windows={skip:process.platform!=='win32'};

function fixture(t) {
  const root=fixtureRoot('workspace-scope-recovery-'),source=path.join(root,'source');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.mkdirSync(path.join(source,'empty-directory'));
  const write=(name,content)=>fs.writeFileSync(path.join(source,name),content);
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  write('src/note.txt','HEAD note');write('src/missing.txt','HEAD missing');
  git('init','-q','--template=');git('add','src');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  write('src/note.txt','STAGED note');git('add','src/note.txt');
  write('src/note.txt','USER note');write('user.txt','UNRELATED USER WORK');
  write('.env','ORIGINAL EXCLUDED ENV');
  const index=fs.readFileSync(path.join(source,'.git','index')),head=git('rev-parse','HEAD');
  const session=createSession(source,path.join(root,'sessions'),{
    policyVersion:'file-policy/3',scope:{version:'scope/1',excludePaths:['vendor']}
  });
  const baseline=fs.readFileSync(session.baselinePath),junctions=[];
  t.after(()=>{
    // Remove only our junction objects before recursive fixture cleanup.
    for(const target of junctions) if(fs.lstatSync(target,{throwIfNoEntry:false})?.isSymbolicLink()) fs.unlinkSync(target);
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  // Scoped recovery can start several Windows helper processes before returning.
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8',timeout:90000});
  const restore=()=>{
    const result=invoke('restore',session.directory);
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).status,'restored');
  };
  const preserved=()=>{
    assert.deepEqual(fs.readFileSync(session.baselinePath),baseline,'Baseline bytes must be immutable');
    assert.deepEqual(fs.readFileSync(path.join(source,'.git','index')),index,'Original Git index bytes must be unchanged');
    assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':src/note.txt').toString(),'STAGED note');
    assert.equal(fs.readFileSync(path.join(source,'src/note.txt'),'utf8'),'USER note');
    assert.equal(fs.readFileSync(path.join(source,'src/missing.txt'),'utf8'),'HEAD missing');
    assert.equal(fs.readFileSync(path.join(source,'user.txt'),'utf8'),'UNRELATED USER WORK');
    assert.equal(fs.readFileSync(path.join(source,'.env'),'utf8'),'ORIGINAL EXCLUDED ENV');
  };
  const changeIncluded=()=>{
    assert.equal(session.execute('included-write',{operation:'write',path:'src/note.txt',content:'AI note'}).status,'executed');
    fs.unlinkSync(path.join(session.workspace,'src/missing.txt'));
    fs.rmdirSync(path.join(session.workspace,'empty-directory'));
    fs.writeFileSync(path.join(session.workspace,'ordinary-extra.txt'),'UNREVIEWED EXTRA');
  };
  const restoredIncluded=()=>{
    assert.equal(fs.readFileSync(path.join(session.workspace,'src/note.txt'),'utf8'),'USER note');
    assert.equal(fs.readFileSync(path.join(session.workspace,'src/missing.txt'),'utf8'),'HEAD missing');
    assert.equal(fs.readFileSync(path.join(session.workspace,'user.txt'),'utf8'),'UNRELATED USER WORK');
    assert.deepEqual(fs.readdirSync(path.join(session.workspace,'empty-directory')),[]);
    assert.equal(fs.existsSync(path.join(session.workspace,'ordinary-extra.txt')),false);
    preserved();
  };
  const rescueExcludes=(names,payloads=[])=>{
    const rescues=fs.readdirSync(session.directory).filter(name=>/^rescue-.*\.json$/.test(name));
    assert.ok(rescues.length,'Recovery retains its included-file rescue evidence');
    for(const rescue of rescues) {
      const text=fs.readFileSync(path.join(session.directory,rescue),'utf8'),entries=JSON.parse(text);
      for(const name of names) assert.ok(!entries.some(entry=>entry.path===name||entry.path.startsWith(name+'/')),`${name} leaked into ${rescue}`);
      for(const payload of payloads) {
        assert.ok(!text.includes(payload),'Excluded plaintext leaked into rescue');
        assert.ok(!text.includes(Buffer.from(payload).toString('base64')),'Excluded bytes leaked into rescue');
      }
    }
  };
  return {root,source,session,junctions,invoke,restore,preserved,changeIncluded,restoredIncluded,rescueExcludes};
}

test('fresh CLI restore preserves an externally added excluded regular file without rescuing its contents',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const excluded=path.join(f.session.workspace,'.env'),secret='EXTERNAL_ENV_UNSHARED_7a2c';
  fs.writeFileSync(excluded,secret);
  try {
    f.restore();
    assert.equal(fs.existsSync(excluded),true,'Restore deleted an excluded external file');
    assert.equal(fs.readFileSync(excluded,'utf8'),secret);
    f.rescueExcludes(['.env'],[secret]);f.restoredIncluded();
    f.restore();
    assert.equal(fs.readFileSync(excluded,'utf8'),secret);f.restoredIncluded();
  } finally { f.preserved(); }
});

test('restore retains new ancestors needed by an excluded nested file and removes other included extras',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const nested=path.join(f.session.workspace,'fresh','nested');fs.mkdirSync(nested,{recursive:true});
  const secret='NESTED_EXTERNAL_ENV_UNSHARED_6bb0';
  fs.writeFileSync(path.join(nested,'.env'),secret);
  fs.writeFileSync(path.join(nested,'remove.txt'),'INCLUDED EXTRA');
  fs.writeFileSync(path.join(f.session.workspace,'fresh','remove-too.txt'),'INCLUDED EXTRA');
  try {
    f.restore();
    assert.equal(fs.existsSync(path.join(nested,'.env')),true,'Excluded file needs its baseline-absent ancestors');
    assert.equal(fs.readFileSync(path.join(nested,'.env'),'utf8'),secret);
    assert.deepEqual(fs.readdirSync(nested),['.env']);
    assert.deepEqual(fs.readdirSync(path.join(f.session.workspace,'fresh')),['nested']);
    f.rescueExcludes(['fresh/nested/.env'],[secret]);f.restoredIncluded();
  } finally { f.preserved(); }
});

test('restore treats an excluded junction as opaque and leaves its object and target unchanged',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const outside=path.join(f.root,'outside');fs.mkdirSync(outside);
  const marker=path.join(outside,'outside.txt'),secret='OPAQUE_JUNCTION_TARGET_9d3e';fs.writeFileSync(marker,secret);
  const junction=path.join(f.session.workspace,'vendor');fs.symlinkSync(outside,junction,'junction');f.junctions.push(junction);
  const before=fs.lstatSync(junction,{bigint:true}),link=fs.readlinkSync(junction);
  try {
    f.restore();
    const after=fs.lstatSync(junction,{bigint:true});
    assert.equal(after.isSymbolicLink(),true);assert.equal(after.dev,before.dev);assert.equal(after.ino,before.ino);
    assert.equal(fs.readlinkSync(junction),link);assert.equal(fs.readFileSync(marker,'utf8'),secret);
    assert.deepEqual(fs.readdirSync(outside),['outside.txt']);
    f.rescueExcludes(['vendor'],[secret]);f.restoredIncluded();
  } finally { f.preserved(); }
});

test('restore stops before writes when a checkpoint file would displace a directory with excluded data',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const target=path.join(f.session.workspace,'src','missing.txt');fs.mkdirSync(target);
  const excluded=path.join(target,'.env'),secret='EXCLUDED_AT_CHECKPOINT_FILE_PATH';fs.writeFileSync(excluded,secret);
  const result=f.invoke('restore',f.session.directory);
  assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/conflicts with a directory holding an excluded path/i);
  assert.equal(fs.readFileSync(excluded,'utf8'),secret);
  assert.equal(fs.readFileSync(path.join(f.session.workspace,'src/note.txt'),'utf8'),'AI note');
  assert.equal(fs.readdirSync(f.session.directory).some(name=>name.startsWith('rescue-')),false);
  f.preserved();
});

test('a fresh CLI resumes interrupted scoped recovery without deleting or rescuing excluded data',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const excluded=path.join(f.session.workspace,'.env'),secret='RESTART_EXTERNAL_ENV_0f84';fs.writeFileSync(excluded,secret);
  const preload=path.join(f.root,'kill-after-recovery-started.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const append=fs.appendFileSync;
fs.appendFileSync=function(file,bytes,...options){const value=append(file,bytes,...options);
if(String(file)===${JSON.stringify(f.session.auditPath)} && String(bytes).includes('"type":"recovery.started"'))process.kill(process.pid,'SIGKILL');return value;};
syncBuiltinESMExports();`);
  try {
    const interrupted=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','restore',f.session.directory],{windowsHide:true,encoding:'utf8',timeout:30000});
    assert.ifError(interrupted.error);
    assert.notEqual(interrupted.status,0,'Fixture must terminate after publishing recovery state');
    assert.equal(fs.existsSync(path.join(f.session.directory,'recovery.json')),true,interrupted.stderr);
    assert.equal(fs.readFileSync(excluded,'utf8'),secret);
    f.restore();
    assert.equal(fs.existsSync(excluded),true,'Resumed recovery deleted the excluded external file');
    assert.equal(fs.readFileSync(excluded,'utf8'),secret);
    assert.equal(fs.existsSync(path.join(f.session.directory,'recovery.json')),false);
    f.rescueExcludes(['.env'],[secret]);f.restoredIncluded();
  } finally { f.preserved(); }
});

test('directory removal refuses an excluded file created just before the native write',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const extra=path.join(f.session.workspace,'z-extra');fs.mkdirSync(extra);
  const excluded=path.join(extra,'.env'),secret='ARRIVED_BEFORE_DIRECTORY_WRITE';
  const preload=path.join(f.root,'plant-before-helper.mjs');
  fs.writeFileSync(preload,`import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
const run=cp.spawnSync;
cp.spawnSync=function(program,args,options){
  if(typeof options?.input==='string'&&args?.some(arg=>String(arg).endsWith('restore-reviewed.ps1'))){
    const request=JSON.parse(options.input);
    if(request.protocol===5&&request.identity!==null&&request.file===${JSON.stringify(path.toNamespacedPath(extra))}){
      const written=run(process.execPath,['-e','require("node:fs").writeFileSync(process.argv[1],process.argv[2])',${JSON.stringify(excluded)},${JSON.stringify(secret)}]);
      if(written.status!==0) throw new Error('External fixture save failed');
    }
  }
  return run(program,args,options);
};syncBuiltinESMExports();`);
  const interrupted=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','restore',f.session.directory],
    {windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(interrupted.status,1,interrupted.stderr);
  assert.equal(fs.readFileSync(excluded,'utf8'),secret);
  assert.equal(JSON.parse(f.invoke('status',f.session.directory).stdout).status,'recovery-pending');
  f.restore();
  assert.equal(fs.readFileSync(excluded,'utf8'),secret);
  f.rescueExcludes(['z-extra/.env'],[secret]);f.restoredIncluded();
});

function legacyJournal(session) {
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  const rescue=`rescue-${randomUUID()}.json`,rescueText=JSON.stringify(snapshot(session.workspace));
  const journal={version:2,id:session.id,baselineHash:digest(fs.readFileSync(session.baselinePath)),rescue,rescueHash:digest(rescueText)};
  fs.writeFileSync(path.join(session.directory,rescue),rescueText,{flag:'wx'});
  fs.writeFileSync(path.join(session.directory,'recovery.json'),JSON.stringify(journal),{flag:'wx'});
  return {rescue,rescueText};
}

test('earlier scoped journal without captured exclusions resumes using the current checkpoint scope',windows,t=>{
  const f=fixture(t);f.changeIncluded();legacyJournal(f.session);
  const excluded=path.join(f.session.workspace,'.env'),secret='ARRIVED_AFTER_LEGACY_RESCUE';
  fs.writeFileSync(excluded,secret);
  f.restore();
  assert.equal(fs.readFileSync(excluded,'utf8'),secret);
  f.rescueExcludes(['.env'],[secret]);f.restoredIncluded();
});

test('earlier journal that captured excluded content stays pending and retains its rescue',windows,t=>{
  const f=fixture(t);f.changeIncluded();
  const excluded=path.join(f.session.workspace,'.env');fs.writeFileSync(excluded,'LEGACY_ONLY_RESCUE');
  const {rescue,rescueText}=legacyJournal(f.session);
  fs.unlinkSync(excluded);
  const result=f.invoke('restore',f.session.directory);
  assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/earlier recovery captured excluded paths/i);
  assert.equal(JSON.parse(f.invoke('status',f.session.directory).stdout).status,'recovery-pending');
  assert.equal(fs.readFileSync(path.join(f.session.directory,rescue),'utf8'),rescueText);
  assert.equal(fs.readFileSync(path.join(f.session.workspace,'src/note.txt'),'utf8'),'AI note');
  f.preserved();
});

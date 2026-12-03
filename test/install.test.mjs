import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';
import {fixtureRoot,dataRoot} from '../src/session.mjs';

const repository=fileURLToPath(new URL('../',import.meta.url));
const installer=path.join(repository,'scripts','install.mjs');
const scripts=['install.mjs','launch-installed.mjs','dashboard.mjs','hook-ai.mjs','session-git.mjs','audit.mjs','resume-recovery.mjs','publish-write-helpers.mjs'];
const windows={skip:process.platform!=='win32'};
// Full package hashing and durable copies can exceed 30s under parallel
// Windows filesystem load; this bounds fixture setup, not a runtime policy.
const installationTimeout=90000;
function fixture(t) {
  const root=fixtureRoot('install-test-');
  const source=path.join(root,'package'),local=path.join(root,'local'),app=path.join(local,'Programs','HookAI');
  fs.mkdirSync(path.join(source,'scripts'),{recursive:true});
  fs.cpSync(path.join(repository,'src'),path.join(source,'src'),{recursive:true});
  fs.copyFileSync(path.join(repository,'package.json'),path.join(source,'package.json'));
  for(const name of scripts) if(fs.existsSync(path.join(repository,'scripts',name))) {
    fs.copyFileSync(path.join(repository,'scripts',name),path.join(source,'scripts',name));
  }
  const env={...process.env,LOCALAPPDATA:local};
  const run=(...args)=>spawnSync(process.execPath,[installer,'--root',app,'--source',source,...args],{env,encoding:'utf8',windowsHide:true,timeout:installationTimeout});
  const verify=()=>spawnSync(process.execPath,[path.join(app,'launch-installed.mjs'),'--root',app,'--verify-only'],{env,encoding:'utf8',windowsHide:true,timeout:installationTimeout});
  t.after(()=>{
    assert.equal(path.dirname(root),path.join(dataRoot,'fixtures'));assert.ok(path.basename(root).startsWith('install-test-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  });
  return {root,source,local,app,env,run,verify};
}
function ok(result) { assert.ifError(result.error);assert.equal(result.status,0,result.stderr||'Unexpected subprocess signal: '+result.signal);return JSON.parse(result.stdout); }
function upgrade(f) {
  const pkg=JSON.parse(fs.readFileSync(path.join(f.source,'package.json')));pkg.version='0.2.0';
  fs.writeFileSync(path.join(f.source,'package.json'),JSON.stringify(pkg));
}

test('installation verifies every runtime/helper and installed launcher serves the same per-user store',windows,async t=>{
  const f=fixture(t),installed=ok(spawnSync(process.execPath,[installer,'--source',f.source],{
    env:f.env,encoding:'utf8',windowsHide:true,timeout:installationTimeout})),pointer=JSON.parse(fs.readFileSync(path.join(f.app,'active.json')));
  assert.equal(installed.root,f.app);
  assert.equal(installed.releaseId,pointer.releaseId);
  const directory=path.join(f.app,'releases',pointer.releaseId),manifest=JSON.parse(fs.readFileSync(path.join(directory,'manifest.json')));
  const versions=Object.keys(JSON.parse(fs.readFileSync(path.join(f.source,'src','write-helpers.json'))).releases);
  for(const name of ['src/dashboard/index.html','src/external-access/PermissionProbe.cs','src/process-job/ProcessJob.cs',
    ...versions.flatMap(version=>['ReviewedRestore.cs','restore-reviewed.ps1'].map(name=>'src/helpers/'+version+'/'+name))]) {
    assert.ok(manifest.files.some(file=>file.path===name),'Manifest must cover '+name);
  }
  const verified=ok(f.verify());assert.equal(verified.releaseId,pointer.releaseId);
  assert.equal(verified.storage,path.join(f.local,'HookAI','sessions'));
  const child=spawn(process.execPath,[path.join(f.app,'launch-installed.mjs'),'--root',f.app,'--port','0'],{
    env:f.env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='',error='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>error+=b);
  const ended=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  try {
    const deadline=Date.now()+15000;
    while(!/^http:\/\/127\.0\.0\.1:\d+$/m.test(output)) {
      assert.equal(child.exitCode,null,error);assert.ok(Date.now()<deadline,'Installed launcher did not report its URL');
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    const url=output.trim().split('\n').find(line=>line.startsWith('http:'));
    assert.equal((await fetch(url+'/')).status,200);
    assert.deepEqual(await (await fetch(url+'/api/sessions')).json(),{sessions:[]});
    assert.equal(fs.existsSync(path.join(f.local,'HookAI','sessions')),false);
  } finally { if(child.exitCode===null) child.kill('SIGTERM');await ended; }
});

test('failed pointer activation preserves previous release and upgrade retains all old helpers',windows,t=>{
  const f=fixture(t),first=ok(f.run()),active=path.join(f.app,'active.json'),before=fs.readFileSync(active);
  const oldManifest=fs.readFileSync(path.join(first.directory,'manifest.json'));
  upgrade(f);
  const preload=path.join(f.root,'activation-failure.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';const rename=fs.renameSync;
fs.renameSync=(from,to)=>{if(to===${JSON.stringify(active)})throw Object.assign(new Error('fixture activation I/O failure'),{code:'EIO'});return rename(from,to);};`);
  const failed=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,installer,'--root',f.app,'--source',f.source],{
    env:f.env,encoding:'utf8',windowsHide:true,timeout:installationTimeout});
  assert.equal(failed.status,1);assert.match(failed.stderr,/activation I\/O failure/);
  assert.deepEqual(fs.readFileSync(active),before);assert.equal(ok(f.verify()).releaseId,first.releaseId);
  const next=ok(f.run());assert.notEqual(next.releaseId,first.releaseId);assert.equal(ok(f.verify()).releaseId,next.releaseId);
  assert.deepEqual(fs.readFileSync(path.join(first.directory,'manifest.json')),oldManifest);
  const versions=Object.keys(JSON.parse(fs.readFileSync(path.join(first.directory,'src','write-helpers.json'))).releases);
  for(const version of versions) for(const name of ['ReviewedRestore.cs','restore-reviewed.ps1']) {
    assert.deepEqual(fs.readFileSync(path.join(first.directory,'src','helpers',version,name)),
      fs.readFileSync(path.join(next.directory,'src','helpers',version,name)));
  }
});

test('tampered immutable releases are rejected by both launch and repeated installation',windows,t=>{
  const f=fixture(t),first=ok(f.run()),active=fs.readFileSync(path.join(f.app,'active.json'));
  const changed=path.join(first.directory,'src','storage.mjs');fs.appendFileSync(changed,'\n// fixture mismatch\n');
  const bytes=fs.readFileSync(changed);
  assert.equal(f.verify().status,1);assert.equal(f.run().status,1);
  assert.deepEqual(fs.readFileSync(changed),bytes);assert.deepEqual(fs.readFileSync(path.join(f.app,'active.json')),active);
});

test('installation rejects aliases, data overlap, and updates that discard a journal helper',windows,t=>{
  const f=fixture(t),overlap=path.join(f.local,'HookAI','application');
  const blocked=spawnSync(process.execPath,[installer,'--root',overlap,'--source',f.source],{env:f.env,encoding:'utf8',windowsHide:true});
  assert.equal(blocked.status,1);assert.equal(fs.existsSync(overlap),false);
  const alias=path.join(f.root,'package-alias');fs.symlinkSync(f.source,alias,'junction');
  const aliased=spawnSync(process.execPath,[installer,'--root',f.app,'--source',alias],{env:f.env,encoding:'utf8',windowsHide:true});
  assert.equal(aliased.status,1);assert.equal(fs.existsSync(f.app),false);
  ok(f.run());const active=fs.readFileSync(path.join(f.app,'active.json'));
  upgrade(f);const catalogFile=path.join(f.source,'src','write-helpers.json');
  const catalog=JSON.parse(fs.readFileSync(catalogFile));delete catalog.releases['1'];fs.writeFileSync(catalogFile,JSON.stringify(catalog));
  const rejected=f.run();assert.equal(rejected.status,1);assert.match(rejected.stderr,/helper|discard|retain/i);
  assert.deepEqual(fs.readFileSync(path.join(f.app,'active.json')),active);
});

test('installer and launcher reject application roots overlapping known temporary write roots',windows,t=>{
  const f=fixture(t),unsafeRoot=path.join(os.tmpdir(),'hook-ai-install-reject-'+randomUUID());
  t.after(()=>{
    assert.equal(path.dirname(unsafeRoot),os.tmpdir());assert.ok(path.basename(unsafeRoot).startsWith('hook-ai-install-reject-'));
    fs.rmSync(unsafeRoot,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  });
  const blocked=spawnSync(process.execPath,[installer,'--root',unsafeRoot,'--source',f.source],{env:f.env,encoding:'utf8',windowsHide:true});
  assert.equal(blocked.status,1);assert.match(blocked.stderr,/temp|writ/i);assert.equal(fs.existsSync(unsafeRoot),false);
  ok(f.run());
  const alias=path.join(f.root,'temporary-alias');fs.symlinkSync(f.app,alias,'junction');
  for(const temporary of [path.join(f.app,'future-temp'),path.join(alias,'future-temp')]) {
    const launched=spawnSync(process.execPath,[path.join(f.app,'launch-installed.mjs'),'--root',f.app,'--verify-only'],{
      env:{...f.env,TMPDIR:temporary},encoding:'utf8',windowsHide:true});
    assert.equal(launched.status,1);assert.match(launched.stderr,/temp|writ/i);
  }
});

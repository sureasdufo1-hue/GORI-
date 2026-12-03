import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import test from 'node:test';
import {fixtureRoot,dataRoot} from '../src/session.mjs';
import {desktopOpenName,desktopSetupName,runtimeScripts,packageManifest,verifyRelease} from '../scripts/launch-installed.mjs';

const repository=fileURLToPath(new URL('../',import.meta.url)),builder=path.join(repository,'scripts','build-release.mjs');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const windows={skip:process.platform!=='win32'};
// Durable package copies can exceed 30s under parallel Windows filesystem
// load. This bounds isolated installation setup, not a runtime policy.
const installationTimeout=90000;
function fixture(t) {
  const root=fixtureRoot('release-test-'),source=path.join(root,'source');
  fs.mkdirSync(path.join(source,'scripts'),{recursive:true});
  fs.cpSync(path.join(repository,'src'),path.join(source,'src'),{recursive:true});
  fs.copyFileSync(path.join(repository,'package.json'),path.join(source,'package.json'));
  for(const name of [desktopSetupName,desktopOpenName]) fs.copyFileSync(path.join(repository,name),path.join(source,name));
  for(const name of runtimeScripts)fs.copyFileSync(path.join(repository,'scripts',name),path.join(source,'scripts',name));
  for(const name of ['.git','.local','fixtures']) {
    fs.mkdirSync(path.join(source,name));fs.writeFileSync(path.join(source,name,'USER_PRIVATE'),'DO NOT PACKAGE');
  }
  fs.writeFileSync(path.join(source,'audit.jsonl'),'DO NOT PACKAGE');
  const run=output=>spawnSync(process.execPath,[builder,'--source',source,'--output',output],{encoding:'utf8',windowsHide:true,timeout:90000});
  t.after(()=>{
    assert.equal(path.dirname(root),path.join(dataRoot,'fixtures'));assert.ok(path.basename(root).startsWith('release-test-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  });
  return {root,source,run};
}
const ok=result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr||'Unexpected subprocess signal: '+result.signal);return JSON.parse(result.stdout);};
function extract(archive,destination) {
  const code=`$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.UTF8Encoding]::new($false,$true);
Add-Type -AssemblyName System.IO.Compression.FileSystem;
$inputData=[Console]::In.ReadToEnd()|ConvertFrom-Json;
[IO.Compression.ZipFile]::ExtractToDirectory($inputData.archive,$inputData.destination);
$zip=[IO.Compression.ZipFile]::OpenRead($inputData.archive);
try {@($zip.Entries|ForEach-Object {$_.FullName})|ConvertTo-Json -Compress}finally{$zip.Dispose()}`;
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const result=spawnSync(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(code,'utf16le').toString('base64')],{
    input:JSON.stringify({archive,destination}),encoding:'utf8',windowsHide:true,timeout:30000});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr||'Unexpected subprocess signal: '+result.signal);return JSON.parse(result.stdout);
}

test('release ZIP is reproducible and extracts exactly the verified runtime plus setup guide',windows,t=>{
  const f=fixture(t),a=ok(f.run(path.join(f.root,'a.zip'))),b=ok(f.run(path.join(f.root,'b.zip')));
  assert.equal(a.sha256,b.sha256);assert.deepEqual(fs.readFileSync(a.file),fs.readFileSync(b.file));
  assert.equal(a.sha256,sha(fs.readFileSync(a.file)));assert.equal(a.verified,true);
  const extracted=path.join(f.root,'extracted'),names=extract(a.file,extracted);
  const manifest=packageManifest(extracted);verifyRelease(extracted,a.manifestSha256);
  assert.deepEqual(names.toSorted(),[...manifest.files.map(file=>file.path),'manifest.json','SETUP.md'].sort());
  assert.ok(names.includes('src/project-test-runner/ProjectTestRunner.cs'));
  assert.ok(names.includes('src/project-test-runner/index.mjs'));
  assert.ok(names.includes('src/dashboard-session-worker.mjs'));
  for(const pose of ['idle','working','approval','review','recovery','applied']) {
    assert.ok(names.includes('src/dashboard/mascot/'+pose+'.png'));
  }
  assert.ok(names.includes(desktopSetupName));
  assert.ok(names.includes(desktopOpenName));
  assert.ok(names.includes('src/windows-desktop.mjs'));
  const catalog=JSON.parse(fs.readFileSync(path.join(extracted,'src','write-helpers.json')));
  for(const version of Object.keys(catalog.releases)) for(const file of ['ReviewedRestore.cs','restore-reviewed.ps1']) {
    assert.ok(names.includes('src/helpers/'+version+'/'+file));
  }
  assert.ok(!names.some(name=>/^(?:\.git|\.local|fixtures)\//.test(name)||name==='audit.jsonl'));
  const guide=fs.readFileSync(path.join(extracted,'SETUP.md'),'utf8');
  assert.match(guide,/node \.\\scripts\\install\.mjs/);assert.match(guide,/launch-installed\.mjs/);
});

test('extracted offline package installs and launches under an isolated per-user profile',windows,async t=>{
  const f=fixture(t),release=ok(f.run(path.join(f.root,'install.zip'))),extracted=path.join(f.root,'extracted');
  extract(release.file,extracted);
  const env={...process.env,LOCALAPPDATA:path.join(f.root,'local')};
  const installed=ok(spawnSync(process.execPath,[path.join(extracted,'scripts','install.mjs')],{
    env,encoding:'utf8',windowsHide:true,timeout:installationTimeout}));
  assert.equal(installed.releaseId,release.releaseId);assert.equal(installed.root,path.join(env.LOCALAPPDATA,'Programs','HookAI'));
  const child=spawn(process.execPath,[installed.launcher,'--port','0'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  const ended=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  try {
    const deadline=Date.now()+15000;
    while(!/^http:\/\/127\.0\.0\.1:\d+$/m.test(stdout)) {
      assert.equal(child.exitCode,null,stderr);assert.ok(Date.now()<deadline,'Extracted package launcher did not report a URL');
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    const url=stdout.trim().split('\n').find(line=>line.startsWith('http:'));
    assert.equal((await fetch(url+'/')).status,200);
    const mascot=await fetch(url+'/mascot/idle.png');
    assert.equal(mascot.status,200);assert.equal(mascot.headers.get('content-type'),'image/png');
    await mascot.arrayBuffer();
    assert.deepEqual(await (await fetch(url+'/api/sessions')).json(),{sessions:[]});
    assert.deepEqual(await (await fetch(url+'/api/projects')).json(),{projects:[]});
    assert.equal(fs.existsSync(path.join(env.LOCALAPPDATA,'HookAI')),false);

    const project=path.join(f.root,'project');
    fs.mkdirSync(project);fs.writeFileSync(path.join(project,'note.txt'),'USER DRAFT');
    const sessionModule=pathToFileURL(path.join(installed.directory,'src','session.mjs')).href;
    const setup=`import {createSession} from ${JSON.stringify(sessionModule)};
const session=createSession(process.argv[1]);
session.execute('edit',{operation:'write',path:'note.txt',content:'INSTALLED AI EDIT'});
console.log(JSON.stringify({id:session.id,directory:session.directory}));`;
    const session=ok(spawnSync(process.execPath,['--input-type=module','-e',setup,project],{
      env,encoding:'utf8',windowsHide:true,timeout:30000}));
    const {csrfToken}=await (await fetch(url+'/api/bootstrap')).json();
    const post=async(action,body)=>{
      const response=await fetch(url+'/api/sessions/'+session.id+'/'+action,{method:'POST',
        headers:{origin:url,'x-hookai-token':csrfToken,'content-type':'application/json'},body:JSON.stringify(body)});
      const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));return result;
    };
    const review=await post('review',{}),commit=await post('commit',{reviewId:review.reviewId});
    assert.match(review.patch,/INSTALLED AI EDIT/);
    assert.equal(commit.diffSha256,sha(review.patch));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(session.directory,'commit-audit.json'))),commit);
    assert.equal(fs.readFileSync(path.join(project,'note.txt'),'utf8'),'USER DRAFT');
    const applied=await post('apply',{commitId:commit.commit});
    assert.deepEqual(applied.paths,['note.txt']);
    assert.equal(fs.readFileSync(path.join(project,'note.txt'),'utf8'),'INSTALLED AI EDIT');
  } finally { if(child.exitCode===null)child.kill('SIGTERM');await ended; }
});

test('release build refuses existing outputs and rejects an inconsistent helper before publication',windows,t=>{
  const f=fixture(t),output=path.join(f.root,'existing.zip');fs.writeFileSync(output,'EXISTING ARTIFACT');
  const result=f.run(output);assert.equal(result.status,1);assert.match(result.stderr,/exist|overwrite/i);
  assert.equal(fs.readFileSync(output,'utf8'),'EXISTING ARTIFACT');
  const catalog=JSON.parse(fs.readFileSync(path.join(f.source,'src','write-helpers.json'))),version=Object.keys(catalog.releases).at(-1);
  fs.appendFileSync(path.join(f.source,'src','helpers',version,'ReviewedRestore.cs'),'\n// fixture mismatch');
  const missing=path.join(f.root,'unpublished.zip'),rejected=f.run(missing);
  assert.equal(rejected.status,1);assert.match(rejected.stderr,/helper|integrity/i);assert.equal(fs.existsSync(missing),false);
});

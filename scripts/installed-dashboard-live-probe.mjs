import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';
import {verifyRelease} from './launch-installed.mjs';

if(!process.argv.includes('--live')) throw new Error('Use --live to run the installed Codex dashboard experiment');
if(process.platform!=='win32') throw new Error('This experiment requires the Windows installed dashboard');

const runtime=process.env.CODEX_APP_RUNTIME_CLI_PATH;
assert.ok(typeof runtime==='string'&&path.isAbsolute(runtime)&&fs.statSync(runtime).isFile(),
  'Set CODEX_APP_RUNTIME_CLI_PATH to the trusted Codex runtime executable');
const repository=fs.realpathSync.native(fileURLToPath(new URL('../',import.meta.url)));
const installer=fileURLToPath(new URL('./install.mjs',import.meta.url));
const root=fs.realpathSync.native(fixtureRoot('installed-dashboard-live-'));
const local=path.join(root,'host-local'),app=path.join(root,'app'),packageCopy=path.join(root,'upgrade-package');
const data=path.join(local,'HookAI'),source=path.join(data,'source'),storage=path.join(data,'sessions');
fs.mkdirSync(source,{recursive:true});
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  !['LOCALAPPDATA','CODEX_BIN','CODEX_APP_RUNTIME_CLI_PATH','NODE_OPTIONS'].includes(key.toUpperCase())));
Object.assign(env,{LOCALAPPDATA:local,CODEX_APP_RUNTIME_CLI_PATH:runtime});
const gitEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{
  env:gitEnv,windowsHide:true
});
const filenames=['a.txt','b.txt'],unrelated='unrelated.txt';
const initial={a:'A USER DRAFT',b:'B USER DRAFT',unrelated:'UNRELATED USER WORK'};
const changed={a:'INSTALLED DASHBOARD AI A',b:'INSTALLED DASHBOARD AI B'};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const file=name=>path.join(source,name);
const read=name=>fs.readFileSync(file(name),'utf8');
const put=(name,value)=>fs.writeFileSync(file(name),value);

put('a.txt','A HEAD');put('b.txt','B HEAD');
git('init','-q','--template=');git('add',...filenames);
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
put('a.txt','A STAGED');put('b.txt','B STAGED');git('add',...filenames);
put('a.txt',initial.a);put('b.txt',initial.b);put(unrelated,initial.unrelated);
const originalIndex=fs.readFileSync(file('.git/index'));
function original() {
  const bytes=fs.readFileSync(file('.git/index'));
  assert.deepEqual(bytes,originalIndex);
  return {head:git('rev-parse','HEAD').toString().trim(),indexSha256:sha(bytes),
    staged:{a:git('show',':a.txt').toString(),b:git('show',':b.txt').toString()},
    working:{a:read('a.txt'),b:read('b.txt'),unrelated:read(unrelated)}};
}
const before=original();

function command(script,args,preload) {
  const options=preload?['--import',pathToFileURL(preload).href]:[];
  const result=spawnSync(process.execPath,[...options,script,...args],{
    env,windowsHide:true,encoding:'utf8',timeout:45000
  });
  if(result.error) throw result.error;
  return result;
}

function install(packageRoot) {
  const result=command(installer,['--root',app,'--source',packageRoot]);
  assert.equal(result.status,0,result.stderr);
  const installation=JSON.parse(result.stdout);
  assert.equal(installation.root,app);
  assert.equal(installation.storage,storage);
  assert.equal(installation.directory,path.join(app,'releases',installation.releaseId));
  return installation;
}

const launcher=path.join(app,'launch-installed.mjs');
function verifyActive() {
  const result=command(launcher,['--root',app,'--verify-only']);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

async function launch() {
  const child=spawn(process.execPath,[launcher,'--root',app,'--port','0'],{
    env,windowsHide:true,stdio:['ignore','pipe','pipe']
  });
  let stdout='',stderr='',spawnError;
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr=(stderr+chunk).slice(-4000));
  child.on('error',error=>spawnError=error);
  const exited=new Promise(resolve=>child.once('close',(exit,signal)=>resolve({exit,signal})));
  async function stop() {
    if(child.exitCode===null && child.signalCode===null && child.pid) child.kill('SIGTERM');
    return await exited;
  }
  try {
    const deadline=Date.now()+15000;
    for(;;) {
      if(spawnError) throw spawnError;
      assert.equal(child.exitCode,null,stderr);
      assert.equal(child.signalCode,null,stderr);
      const url=stdout.split(/\r?\n/).find(line=>/^http:\/\/127\.0\.0\.1:\d+$/.test(line));
      if(url) return {url,stop};
      assert.ok(Date.now()<deadline,'Installed launcher did not announce a loopback address: '+stderr);
      await delay(50);
    }
  } catch(error) {
    await stop();
    throw error;
  }
}

async function dashboard(address) {
  let token;
  const request=async(route,{body,expected=200,timeout=20000}={})=>{
    const response=await fetch(address+route,body===undefined?{signal:AbortSignal.timeout(timeout)}:{
      method:'POST',signal:AbortSignal.timeout(timeout),
      headers:{origin:address,'x-hookai-token':token,'content-type':'application/json'},
      body:JSON.stringify(body)
    });
    const text=await response.text();
    assert.equal(response.status,expected,route+' failed: '+text.slice(0,1200));
    return {status:response.status,text,json:response.headers.get('content-type')?.startsWith('application/json')?JSON.parse(text):null};
  };
  const page=await request('/');
  assert.match(page.text,/<title>HookAI/);
  const bootstrap=await request('/api/bootstrap');
  token=bootstrap.json.csrfToken;
  assert.equal(typeof token,'string');
  assert.ok(token.length>=24);
  return {request,pageStatus:page.status,bootstrapStatus:bootstrap.status};
}

function copyForUpgrade(installation) {
  const manifest=verifyRelease(installation.directory,installation.manifestSha256).manifest;
  for(const entry of manifest.files) {
    const original=path.join(installation.directory,...entry.path.split('/'));
    const target=path.join(packageCopy,...entry.path.split('/'));
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(original,target,fs.constants.COPYFILE_EXCL);
  }
  const pkgPath=path.join(packageCopy,'package.json'),pkg=JSON.parse(fs.readFileSync(pkgPath));
  const [major,minor,patch]=pkg.version.split('-')[0].split('.');
  pkg.version=[major,minor,Number(patch)+1].join('.');
  fs.writeFileSync(pkgPath,JSON.stringify(pkg)+'\n');
  return pkg.version;
}

function connectionEvents(directory) {
  const location=path.join(directory,'connection.jsonl');
  if(!fs.existsSync(location)) return [];
  return fs.readFileSync(location,'utf8').split('\n').filter(Boolean).map(JSON.parse);
}

function evidenceBytes(directory) {
  return Object.fromEntries(['audit.jsonl','baseline.json','commit-audit.json','connection.jsonl'].map(name=>
    [name,fs.readFileSync(path.join(directory,name))]));
}

const first=install(repository);
assert.equal(verifyActive().releaseId,first.releaseId);
const manifestPath=path.join(first.directory,'manifest.json'),oldManifest=fs.readFileSync(manifestPath);
const helperFile='src/write-helpers.json';
const firstCatalog=JSON.parse(fs.readFileSync(path.join(first.directory,helperFile)));
let oldLauncher=await launch(),newLauncher;
try {
  const old=await dashboard(oldLauncher.url);
  const empty=await old.request('/api/sessions');
  assert.deepEqual(empty.json.sessions,[]);
  const plan=await old.request('/api/project/plan',{body:{source}});
  const task='Call controlled_file exactly twice, sequentially. Write a.txt with exactly "'+changed.a+
    '". Then write b.txt with exactly "'+changed.b+'". Wait for both results, then finish. Use no other tool.';
  const start=await old.request('/api/sessions',{body:{source,request:task,planId:plan.json.planId},expected:202});
  const running=start.json.session,route='/api/sessions/'+running.sessionId;
  const sessionDir=fs.realpathSync.native(running.directory);
  assert.equal(path.dirname(sessionDir),fs.realpathSync.native(storage));
  assert.equal(running.source,source);
  const deadline=Date.now()+180000;
  let completed;
  for(;;) {
    const result=await old.request(route);
    if(result.json.session.status==='completed') { completed=result;break; }
    if(!['running','awaiting-approval'].includes(result.json.session.status) || Date.now()>=deadline) {
      const summary=connectionEvents(sessionDir).map(({method,status})=>({method,status}));
      throw new Error('Installed Codex did not complete: '+JSON.stringify({
        status:result.json.session.status,errorCode:result.json.session.errorCode,connection:summary
      }));
    }
    await delay(400);
  }
  const work=path.join(sessionDir,'workspace');
  assert.equal(fs.readFileSync(path.join(work,'a.txt'),'utf8'),changed.a);
  assert.equal(fs.readFileSync(path.join(work,'b.txt'),'utf8'),changed.b);
  assert.deepEqual(original(),before);
  const activity=completed.json.audit.events.filter(event=>event.type==='action.requested');
  assert.deepEqual(activity.map(event=>[event.request.tool,event.request.operation,event.request.path]),
    filenames.map(name=>['controlled_file','write',name]));
  const connection=connectionEvents(sessionDir);
  const finalStart=connection.findLastIndex(event=>event.method==='server/starting');
  assert.ok(finalStart>=0);
  const final=connection.slice(finalStart);
  assert.ok(final.some(event=>event.method==='thread/start'&&event.environmentCount===0));
  assert.ok(final.some(event=>event.method==='turn/completed'&&event.status==='completed'));
  assert.equal(final.at(-1).method,'server/exit');
  assert.equal(final.at(-1).confirmed,true);
  for(const item of activity) assert.ok(final.some(event=>event.method==='item/tool/call' &&
    event.callId===item.actionId && event.success===true));

  const reviewed=await old.request(route+'/review',{body:{}});
  for(const content of Object.values(changed)) assert.ok(reviewed.json.patch.includes('+'+content));
  const accepted=await old.request(route+'/commit',{body:{reviewId:reviewed.json.reviewId}});
  const commit=accepted.json.commit;
  assert.match(commit,/^[a-f0-9]{40,64}$/);
  const permanentEvidence=evidenceBytes(sessionDir);
  const journalPath=path.join(sessionDir,'apply-pending.json'),marker=path.join(root,'apply-interrupted.json');
  const preload=path.join(root,'interrupt-apply.mjs');
  fs.writeFileSync(preload,[
    "import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';",
    "const rename=fs.renameSync;",
    "fs.renameSync=(from,to)=>{",
    "  const result=rename(from,to);",
    "  if(to==="+JSON.stringify(journalPath)+"){",
    "    const journal=JSON.parse(fs.readFileSync(to));",
    "    if(journal.completed?.length===1 && journal.active===null){",
    "      fs.writeFileSync("+JSON.stringify(marker)+",JSON.stringify({commit:journal.commit,completed:journal.completed[0].name,helperVersion:journal.helperVersion}),{flag:'wx',flush:true});",
    "      process.kill(process.pid,'SIGKILL');",
    "    }",
    "  }",
    "  return result;",
    "};",
    "syncBuiltinESMExports();"
  ].join('\n'));
  const killed=command(path.join(first.directory,'scripts','hook-ai.mjs'),
    ['session','apply',sessionDir,commit],preload);
  assert.notEqual(killed.status,0,killed.stderr);
  assert.ok(fs.existsSync(marker),killed.stderr||'Apply did not reach the fixture kill boundary');
  const interruption=JSON.parse(fs.readFileSync(marker));
  const journalBytes=fs.readFileSync(journalPath),journal=JSON.parse(journalBytes);
  assert.deepEqual(interruption,{commit,completed:'a.txt',helperVersion:'3'});
  assert.deepEqual(journal.completed.map(item=>item.name),['a.txt']);
  assert.equal(journal.active,null);
  assert.equal(journal.helperVersion,interruption.helperVersion);
  const partial=original();
  assert.deepEqual(partial,{...before,working:{...before.working,a:changed.a}});
  assert.deepEqual(evidenceBytes(sessionDir),permanentEvidence);
  const pendingOld=await old.request(route);
  assert.equal(pendingOld.json.artifacts.applyPending,true);
  assert.deepEqual(pendingOld.json.artifacts.commit,accepted.json);

  const stopped=await oldLauncher.stop();
  oldLauncher=null;
  const upgradedVersion=copyForUpgrade(first);
  const second=install(packageCopy);
  assert.equal(second.version,upgradedVersion);
  assert.notEqual(second.version,first.version);
  assert.notEqual(second.releaseId,first.releaseId);
  assert.equal(verifyActive().releaseId,second.releaseId);
  assert.deepEqual(fs.readFileSync(manifestPath),oldManifest);
  verifyRelease(first.directory,first.manifestSha256);
  assert.deepEqual(fs.readFileSync(journalPath),journalBytes);
  assert.deepEqual(evidenceBytes(sessionDir),permanentEvidence);
  const secondCatalog=JSON.parse(fs.readFileSync(path.join(second.directory,helperFile)));
  for(const [version,files] of Object.entries(firstCatalog.releases)) {
    assert.deepEqual(secondCatalog.releases[version],files);
    for(const name of Object.keys(files)) {
      const relative=path.join('src','helpers',version,name);
      assert.deepEqual(fs.readFileSync(path.join(second.directory,relative)),
        fs.readFileSync(path.join(first.directory,relative)));
    }
  }

  newLauncher=await launch();
  const newDashboard=await dashboard(newLauncher.url);
  const listed=await newDashboard.request('/api/sessions');
  assert.deepEqual(listed.json.sessions.map(session=>session.sessionId),[running.sessionId]);
  const pendingNew=await newDashboard.request(route);
  assert.equal(pendingNew.json.session.status,'completed');
  assert.equal(pendingNew.json.artifacts.applyPending,true);
  assert.deepEqual(pendingNew.json.artifacts.commit,accepted.json);
  assert.deepEqual(pendingNew.json.audit,pendingOld.json.audit);
  assert.deepEqual(original(),partial);

  const recovered=await newDashboard.request(route+'/recover-apply',{body:{},timeout:45000});
  assert.deepEqual(recovered.json.restored,['a.txt']);
  assert.deepEqual(recovered.json.conflicts,[]);
  assert.equal(recovered.json.commit,commit);
  assert.ok(!fs.existsSync(journalPath));
  assert.ok(!fs.existsSync(path.join(sessionDir,'apply-audit.json')));
  const after=original();
  assert.deepEqual(after,before);
  assert.deepEqual(evidenceBytes(sessionDir),permanentEvidence);
  const afterDetail=await newDashboard.request(route);
  assert.equal(afterDetail.json.artifacts.applyPending,false);
  assert.deepEqual(afterDetail.json.artifacts.commit,accepted.json);
  assert.deepEqual(afterDetail.json.artifacts.recovery,recovered.json);
  assert.deepEqual(afterDetail.json.audit,pendingOld.json.audit);
  assert.deepEqual(fs.readFileSync(manifestPath),oldManifest);

  console.log(JSON.stringify({
    live:true,fixture:'isolated Windows per-user installation and Git project',
    isolation:{localAppDataOverride:true,defaultInstallationUntouched:true},
    releases:{
      first:{version:first.version,id:first.releaseId,manifestSha256:first.manifestSha256},
      second:{version:second.version,id:second.releaseId,manifestSha256:second.manifestSha256},
      oldManifestPreserved:true,helpersRetained:Object.keys(firstCatalog.releases)
    },
    http:{firstHome:old.pageStatus,firstBootstrap:old.bootstrapStatus,initialList:empty.status,
      plan:plan.status,start:start.status,completed:completed.status,review:reviewed.status,commit:accepted.status,
      pendingBeforeUpgrade:pendingOld.status,secondHome:newDashboard.pageStatus,secondBootstrap:newDashboard.bootstrapStatus,
      secondList:listed.status,pendingAfterUpgrade:pendingNew.status,recoverApply:recovered.status,finalDetail:afterDetail.status},
    session:{id:running.sessionId,commit,status:completed.json.session.status,
      toolPaths:activity.map(event=>event.request.path),turnCompleted:true,serverExitConfirmed:true,
      evidenceSha256:Object.fromEntries(Object.entries(permanentEvidence).map(([name,bytes])=>[name,sha(bytes)])),
      evidenceByteForBytePreserved:true},
    interruption:{...interruption,exitStatus:killed.status,signal:killed.signal,firstLauncherStop:stopped,
      pendingObservedBeforeAndAfterUpgrade:true},
    recovery:recovered.json,
    original:{before,partial,after,indexByteForBytePreserved:true}
  },null,2));
} finally {
  if(oldLauncher) await oldLauncher.stop();
  if(newLauncher) await newLauncher.stop();
}

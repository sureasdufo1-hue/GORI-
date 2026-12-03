import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {fixtureRoot,snapshot} from '../src/session.mjs';

if(!process.argv.includes('--run')) throw new Error('Use --run for this fixture-only installed recovery experiment; no model is called');
if(process.platform!=='win32') throw new Error('Installed guarded recovery requires Windows');
const repository=fs.realpathSync.native(fileURLToPath(new URL('../',import.meta.url)));
const lockOnly=process.argv.includes('--lock-only');
const checkpointOnly=process.argv.includes('--checkpoint-only');
const browserOption=process.argv.indexOf('--browser-cli');
const browserCli=browserOption<0?null:process.argv[browserOption+1];
if(lockOnly && (checkpointOnly||browserOption>=0)) throw new Error('The file lock probe does not include the browser or checkpoint probe');
if(browserOption>=0 && (!browserCli||!path.isAbsolute(browserCli))) throw new Error('Expected an absolute Playwright CLI entrypoint after --browser-cli');
const installedOption=process.argv.indexOf('--installed-root');
const reuse=installedOption<0?null:process.argv[installedOption+1];
if(installedOption>=0 && (!reuse||!path.isAbsolute(reuse))) throw new Error('Expected an absolute owned fixture installation after --installed-root');
const root=fs.realpathSync.native(fixtureRoot('final-installed-recovery-'));
const local=path.join(root,'host-local'),app=reuse?fs.realpathSync.native(reuse):path.join(root,'app'),data=path.join(local,'HookAI');
if(reuse) {
  const relative=path.relative(path.dirname(root),app);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)) throw new Error('Reuse is limited to owned HookAI fixture installations');
}
const source=path.join(data,'source'),storage=path.join(data,'sessions'),evidencePath=path.join(root,'evidence.json');
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!['LOCALAPPDATA','NODE_OPTIONS'].includes(key.toUpperCase())));
env.LOCALAPPDATA=local;
const gitEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{env:gitEnv,windowsHide:true});
const tracked=['note.txt','remove.txt','src/from.txt'];
for(const name of ['src','dest','empty-directory','vendor']) fs.mkdirSync(path.join(source,name),{recursive:true});
for(const name of tracked) fs.writeFileSync(path.join(source,name),'HEAD '+name);
fs.writeFileSync(path.join(source,'protected.txt'),'PROTECTED SOURCE');
git('init','-q','--template=');git('add',...tracked,'protected.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
for(const name of tracked) fs.writeFileSync(path.join(source,name),'STAGED '+name);
git('add',...tracked);
for(const name of tracked) fs.writeFileSync(path.join(source,name),'USER '+name);
fs.writeFileSync(path.join(source,'untracked.txt'),'EXISTING UNTRACKED WORK');
fs.writeFileSync(path.join(source,'.env'),'SOURCE_EXCLUDED_ENV_5b13');
fs.writeFileSync(path.join(source,'vendor/cache.txt'),'SOURCE_EXCLUDED_VENDOR_e485');
const indexBefore=fs.readFileSync(path.join(source,'.git/index'));
function original() {
  assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),indexBefore);
  return {head:git('rev-parse','HEAD').toString().trim(),indexSha256:sha(indexBefore),
    staged:Object.fromEntries(tracked.map(name=>[name,git('show',':'+name).toString()])),
    workingSha256:Object.fromEntries([...tracked,'protected.txt','untracked.txt','.env','vendor/cache.txt']
      .map(name=>[name,sha(fs.readFileSync(path.join(source,name)))]))};
}
const before=original();
const report={liveModel:false,fixtureActions:true,fixtureRoot:root,evidencePath,source,storage,
  isolation:{overriddenChildLocalAppData:true,existingInstallationUntouched:true},before,cases:[]};
let phase='install',manager;
function progress(value) {phase=value;fs.writeFileSync(evidencePath,JSON.stringify({...report,phase},null,2)+'\n',{flush:true});console.error(JSON.stringify({phase,root}));}
function command(script,args,{preload,expected=0}={}) {
  const result=spawnSync(process.execPath,[...(preload?['--import',pathToFileURL(preload).href]:[]),script,...args],{
    env,windowsHide:true,encoding:'utf8',timeout:90000
  });
  if(result.error) throw result.error;
  if(expected!==null) assert.equal(result.status,expected,result.stderr);
  return result;
}
async function launch() {
  const child=spawn(process.execPath,[path.join(app,'launch-installed.mjs'),'--root',app,'--port','0'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',spawnError;
  child.stdout.setEncoding('utf8').on('data',part=>stdout+=part);child.stderr.setEncoding('utf8').on('data',part=>stderr=(stderr+part).slice(-3000));
  child.on('error',error=>spawnError=error);
  const ended=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  async function stop() {if(child.exitCode===null&&child.signalCode===null) assert.ok(child.kill('SIGKILL'));return await ended;}
  try {
    const deadline=Date.now()+20000;let url;
    while(!(url=stdout.split(/\r?\n/).find(line=>/^http:\/\/127\.0\.0\.1:\d+$/.test(line)))) {
      if(spawnError) throw spawnError;assert.equal(child.exitCode,null,stderr);assert.equal(child.signalCode,null,stderr);
      assert.ok(Date.now()<deadline,'Installed launcher did not report its URL');await delay(50);
    }
    const home=await fetch(url);assert.equal(home.status,200);assert.match(await home.text(),/<title>HookAI/);
    const bootstrap=await fetch(url+'/api/bootstrap');assert.equal(bootstrap.status,200);const {csrfToken}=await bootstrap.json();
    assert.ok(typeof csrfToken==='string'&&csrfToken.length>=24);
    const request=async(route,{body,expected=200}={})=>{
      const response=await fetch(url+route,body===undefined?{signal:AbortSignal.timeout(90000)}:{
        method:'POST',signal:AbortSignal.timeout(90000),headers:{origin:url,'x-hookai-token':csrfToken,'content-type':'application/json'},body:JSON.stringify(body)
      });
      const json=await response.json();assert.equal(response.status,expected,route+': '+JSON.stringify(json).slice(0,1200));
      return {status:response.status,json};
    };
    return {pid:child.pid,url,stop,request};
  } catch(error) {await stop();throw error;}
}

let installation,installedCli,preparer;
function prepare(label,{corrupt=false}={}) {
  const result=command(preparer,[label,corrupt?'corrupt':'normal']);
  const metadata=JSON.parse(result.stdout),directory=fs.realpathSync.native(metadata.directory);
  assert.equal(path.dirname(directory),fs.realpathSync.native(storage));
  const baselinePath=path.join(directory,'baseline.json'),baseline=corrupt?Buffer.from(metadata.originalBaseline,'base64'):fs.readFileSync(baselinePath);
  const work=path.join(directory,'workspace'),outside=path.join(root,'outside-'+label);fs.mkdirSync(outside);
  const secrets={env:'LATE_EXCLUDED_ENV_'+label,nested:'LATE_EXCLUDED_NESTED_'+label,target:'OPAQUE_EXCLUDED_TARGET_'+label};
  fs.writeFileSync(path.join(work,'src/.env'),secrets.env);
  fs.mkdirSync(path.join(work,'scratch/nested'),{recursive:true});fs.writeFileSync(path.join(work,'scratch/nested/keep.txt'),secrets.nested);
  fs.writeFileSync(path.join(work,'scratch/nested/remove.txt'),'INCLUDED EXTRA');
  fs.writeFileSync(path.join(outside,'target.txt'),secrets.target);
  fs.writeFileSync(path.join(outside,'over-snapshot-limit.bin'),Buffer.alloc(11*1024*1024,71));
  const junction=path.join(work,'vendor');fs.symlinkSync(outside,junction,'junction');
  const junctionTarget=fs.readlinkSync(junction);
  const excluded=['src/.env','scratch/nested/keep.txt','vendor'];
  const retained=scoped=>snapshot(work,false,{select:name=>!excluded.includes(name)})
    .filter(entry=>!scoped||!['scratch','scratch/nested'].includes(entry.path));
  const identity=file=>{const stat=fs.lstatSync(file,{bigint:true});return `${stat.dev}/${stat.ino}`;};
  const expectedIdentities=Object.fromEntries(excluded.map(name=>[name,identity(path.join(work,name))]));
  function preserved() {
    assert.deepEqual(original(),before);
    for(const name of excluded) assert.equal(identity(path.join(work,name)),expectedIdentities[name]);
    assert.equal(fs.readFileSync(path.join(work,'src/.env'),'utf8'),secrets.env);
    assert.equal(fs.readFileSync(path.join(work,'scratch/nested/keep.txt'),'utf8'),secrets.nested);
    assert.equal(fs.readlinkSync(junction),junctionTarget);assert.equal(fs.realpathSync.native(junction),outside);
    assert.equal(fs.readFileSync(path.join(outside,'target.txt'),'utf8'),secrets.target);
    assert.equal(fs.statSync(path.join(outside,'over-snapshot-limit.bin')).size,11*1024*1024);
  }
  function noSecretEvidence() {
    for(const name of fs.readdirSync(directory).filter(name=>/^rescue-.*\.json$/.test(name)||['audit.jsonl','recovery.json'].includes(name))) {
      const text=fs.readFileSync(path.join(directory,name),'utf8');
      for(const secret of Object.values(secrets)) {assert.ok(!text.includes(secret),name+' captured excluded plaintext');assert.ok(!text.includes(Buffer.from(secret).toString('base64')),name+' captured excluded bytes');}
      if(name.startsWith('rescue-')) for(const entry of JSON.parse(text)) assert.ok(!excluded.some(anchor=>entry.path===anchor||entry.path.startsWith(anchor+'/')));
    }
  }
  function restored() {
    assert.deepEqual(retained(true),JSON.parse(baseline));
    assert.deepEqual(fs.readFileSync(baselinePath),baseline);
    assert.equal(fs.existsSync(path.join(work,'created.txt')),false);assert.equal(fs.existsSync(path.join(work,'dest/to.txt')),false);
    assert.equal(fs.existsSync(path.join(work,'scratch/nested/remove.txt')),false);
    assert.equal(fs.existsSync(path.join(directory,'recovery.json')),false);preserved();noSecretEvidence();
  }
  return {metadata,directory,work,baseline,baselinePath,preserved,noSecretEvidence,restored,snapshot:()=>retained(false)};
}

async function verifySharingLock() {
  progress('hold-real-windows-sharing-lock');
  const f=prepare('sharing-lock'),target=path.join(f.work,'note.txt');
  const ready=path.join(root,'sharing-lock-ready.json'),release=path.join(root,'release-sharing-lock');
  const script=path.join(root,'hold-sharing-lock.ps1');
  fs.writeFileSync(script,`param([string]$Target,[string]$Ready,[string]$Release)
$ErrorActionPreference='Stop'
$stream=[IO.File]::Open($Target,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
try {
  $json=@{pid=$PID;locked=$true;share='Read'}|ConvertTo-Json -Compress
  [IO.File]::WriteAllText($Ready+'.tmp',$json,[Text.UTF8Encoding]::new($false))
  [IO.File]::Move($Ready+'.tmp',$Ready)
  $deadline=[DateTime]::UtcNow.AddSeconds(150)
  while(!(Test-Path -LiteralPath $Release)) {if([DateTime]::UtcNow -gt $deadline){throw 'Owned lock release timed out'};Start-Sleep -Milliseconds 50}
} finally {$stream.Dispose()}
`);
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const locker=spawn(shell,['-NoProfile','-NonInteractive','-File',script,'-Target',target,'-Ready',ready,'-Release',release],{
    env,windowsHide:true,stdio:['ignore','pipe','pipe']
  });
  let diagnostic='',spawnError,lockerExit;
  locker.stdout.on('data',part=>diagnostic=(diagnostic+part).slice(-2000));locker.stderr.on('data',part=>diagnostic=(diagnostic+part).slice(-2000));
  locker.once('error',error=>spawnError=error);
  const ended=new Promise(resolve=>locker.once('close',(code,signal)=>resolve({code,signal})));
  let failure,status,journalBytes;
  try {
    const deadline=Date.now()+15000;
    while(!fs.existsSync(ready)) {
      if(spawnError) throw spawnError;assert.equal(locker.exitCode,null,diagnostic);assert.equal(locker.signalCode,null,diagnostic);
      assert.ok(Date.now()<deadline,'Owned sharing lock did not become ready');await delay(30);
    }
    const proof=JSON.parse(fs.readFileSync(ready));assert.equal(proof.pid,locker.pid);assert.equal(proof.locked,true);assert.equal(proof.share,'Read');
    const lockedBytes=fs.readFileSync(target);
    assert.equal(lockedBytes.toString(),'FIXTURE MODIFIED');
    progress('restore-refused-by-real-sharing-lock');
    const result=command(installedCli,['session','restore',f.directory],{expected:null});assert.equal(result.status,1,result.stderr);
    failure=JSON.parse(result.stderr.trim());assert.match(failure.error,/busy|sharing|inaccessible|사용 중|다른 프로세스/i);
    assert.equal(locker.exitCode,null,'Locker exited before refusal evidence');assert.equal(locker.signalCode,null);
    assert.deepEqual(fs.readFileSync(target),lockedBytes);
    status=JSON.parse(command(installedCli,['session','status',f.directory]).stdout);assert.equal(status.status,'recovery-pending');
    journalBytes=fs.readFileSync(path.join(f.directory,'recovery.json'));assert.equal(JSON.parse(journalBytes).version,3);
    const audit=JSON.parse(command(installedCli,['session','audit',f.directory]).stdout);
    assert.equal(audit.events.some(event=>event.type==='recovery.verified'),false);
    assert.equal(audit.events.at(-1).type,'recovery.started');
    assert.deepEqual(fs.readFileSync(f.baselinePath),f.baseline);f.preserved();f.noSecretEvidence();
  } finally {
    fs.writeFileSync(release,'release owned lock',{flag:'wx',flush:true});
    let timer;
    try {lockerExit=await Promise.race([ended,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),10000);})]);}
    finally {clearTimeout(timer);}
    if(!lockerExit) {if(locker.exitCode===null&&locker.signalCode===null) locker.kill('SIGKILL');lockerExit=await ended;}
  }
  assert.equal(lockerExit.code,0,diagnostic);assert.equal(lockerExit.signal,null);
  assert.deepEqual(fs.readFileSync(path.join(f.directory,'recovery.json')),journalBytes);
  progress('new-installed-cli-restores-after-unlock');
  const resumed=JSON.parse(command(installedCli,['session','restore',f.directory]).stdout);assert.equal(resumed.status,'restored');f.restored();
  const finalAudit=JSON.parse(command(installedCli,['session','audit',f.directory]).stdout);
  assert.ok(finalAudit.events.some(event=>event.type==='recovery.verified'&&event.resumed===true));
  report.cases.push({gate:'T09-file-lock',sessionId:f.metadata.sessionId,lock:{file:'note.txt',access:'Read',share:'Read',externalOwnedProcess:true},
    refusedExitStatus:1,refusal:failure.error,statusWhileLocked:status.status,noVerifiedEventWhileLocked:true,lockedFileUnchanged:true,
    durableJournalVersion:3,journalSha256:sha(journalBytes),lockerExit,restoredByFreshInstalledCli:true,finalStatus:resumed.status,
    includedManifestRestored:true,resumedAudit:true,excludedPathsPreserved:true,sourceHeadIndexAndWorkingPreserved:true});
}

function verifyCheckpointBrowser(url,sessionId) {
  const browserRoot=path.join(repository,'.local');
  fs.mkdirSync(browserRoot,{recursive:true});
  const name='hookai-checkpoint-'+path.basename(root).toLowerCase();
  const run=(...args)=>{
    const result=spawnSync(process.execPath,[browserCli,'-s='+name,...args],{
      cwd:browserRoot,env:{...env,LOCALAPPDATA:process.env.LOCALAPPDATA},windowsHide:true,encoding:'utf8',timeout:45000
    });
    if(result.error) throw result.error;
    assert.equal(result.status,0,result.stderr||result.stdout);
    return result.stdout;
  };
  const script=path.join(root,'checkpoint-browser.js');
  fs.writeFileSync(script,`async page => {
  const badge = '체크포인트 오류';
  const entry = page.locator(${JSON.stringify('#session-list button[data-session-id="'+sessionId+'"]')});
  await entry.getByText(badge, {exact:true}).waitFor();
  await entry.click();
  await page.locator('#session-status').filter({hasText:badge}).waitFor();
  await page.locator('#integrity-notice').filter({hasText:'시작 체크포인트의 무결성을 확인할 수 없습니다.'}).waitFor();
  const change = page.locator('#audit-ledger details.ledger-row[data-entry="action/modify"]');
  await change.waitFor();
  if (!await change.evaluate(row=>row.open)) await change.locator('summary.ledger-summary').click();
  const diff = change.locator('pre[aria-label="note.txt diff"] .diff-line.added');
  await diff.waitFor();
  if (await diff.innerText() !== '+FIXTURE MODIFIED') throw new Error('Expected unchanged installed audit diff');
  const disabled = async id => {
    const button = page.locator(id);
    await button.waitFor();
    if (!await button.isDisabled()) throw new Error('Expected disabled button ' + id);
    return true;
  };
  return {listBadge:true,detailBadge:true,integrityNotice:true,auditDiff:true,
    reviewDisabled:await disabled('#review-session'),restoreDisabled:await disabled('#restore-session')};
}`);
  run('open',url);
  try {
    run('snapshot');
    const result=run('run-code','--filename',script);
    const proof=JSON.parse(result.match(/### Result\r?\n([^\r\n]+)/)?.[1]??'null');
    assert.deepEqual(proof,{listBadge:true,detailBadge:true,integrityNotice:true,auditDiff:true,reviewDisabled:true,restoreDisabled:true},result);
    return proof;
  } finally {run('close');}
}

async function verifyCheckpointIntegrity() {
  progress('checkpoint-corruption-refusal');
  const corrupt=prepare('corrupt',{corrupt:true}),corruptRoute='/api/sessions/'+corrupt.metadata.sessionId;
  const corruptWorkspace=corrupt.snapshot(),corruptCheckpoint=fs.readFileSync(corrupt.baselinePath);
  const auditPath=path.join(corrupt.directory,'audit.jsonl'),audit=fs.readFileSync(auditPath);
  const corruptBefore=await manager.request(corruptRoute),listed=await manager.request('/api/sessions');
  const listEntry=listed.json.sessions.find(item=>item.sessionId===corrupt.metadata.sessionId);
  assert.ok(listEntry,'Damaged checkpoint must remain in the installed session list');
  const assertSession=session=>{
    assert.equal(session.sessionId,corrupt.metadata.sessionId);
    assert.equal(session.directory,corrupt.directory);
    assert.equal(session.source,source);
    assert.equal(session.workspace,corrupt.work);
    assert.equal(session.status,'checkpoint-invalid');
    assert.equal(session.errorCode,'BASELINE_INTEGRITY');
  };
  assertSession(listEntry);assertSession(corruptBefore.json.session);
  const change=corruptBefore.json.audit.events.find(event=>event.type==='action.executed'&&event.actionId==='modify')?.changes?.find(item=>item.path==='note.txt');
  assert.match(change?.diff??'',/\+FIXTURE MODIFIED/);
  const browser=browserCli?verifyCheckpointBrowser(manager.url,corrupt.metadata.sessionId):undefined;
  const refused=await manager.request(corruptRoute+'/restore',{body:{},expected:409});assert.match(refused.json.error,/baseline.*integrity/i);
  assert.equal(refused.json.code,'BASELINE_INTEGRITY');
  const reviewed=await manager.request(corruptRoute+'/review',{body:{},expected:409});assert.match(reviewed.json.error,/baseline/i);
  const corruptAfter=(await manager.request(corruptRoute)).json;
  assertSession(corruptAfter.session);assert.deepEqual(corrupt.snapshot(),corruptWorkspace);
  assert.deepEqual(fs.readFileSync(corrupt.baselinePath),corruptCheckpoint);
  assert.deepEqual(fs.readFileSync(auditPath),audit);
  assert.equal(corruptAfter.audit.events.some(event=>event.type==='recovery.verified'),false);
  assert.equal(fs.existsSync(path.join(corrupt.directory,'recovery.json')),false);
  assert.equal(fs.readdirSync(corrupt.directory).some(name=>name.startsWith('rescue-')),false);
  corrupt.preserved();corrupt.noSecretEvidence();
  report.cases.push({gate:'T14',sessionId:corrupt.metadata.sessionId,newActionRefused:true,
    newActionError:corrupt.metadata.newActionRefusal,restoreHttpStatus:refused.status,restoreError:refused.json.error,
    reviewHttpStatus:reviewed.status,listHttpStatus:listed.status,listStatus:listEntry.status,detailHttpStatus:corruptBefore.status,
    beforeStatus:corruptBefore.json.session.status,afterStatus:corruptAfter.session.status,errorCode:listEntry.errorCode,
    identityPreserved:true,auditDiffVisibleInDetail:true,auditByteForBytePreserved:true,browser,
    workspaceAndCheckpointUnchanged:true,noRecoverySuccessOrRescue:true});
}

try {
  installation=JSON.parse(reuse?command(path.join(app,'launch-installed.mjs'),['--root',app,'--verify-only']).stdout:
    command(fileURLToPath(new URL('./install.mjs',import.meta.url)),['--root',app,'--source',repository]).stdout);
  assert.equal(installation.root,app);assert.equal(installation.storage,storage);
  report.installation={releaseId:installation.releaseId,manifestSha256:installation.manifestSha256};
  installedCli=path.join(installation.directory,'scripts/hook-ai.mjs');
  preparer=path.join(root,'prepare-installed-session.mjs');
  const sessionModule=pathToFileURL(path.join(installation.directory,'src/session.mjs')).href;
  const approvalModule=pathToFileURL(path.join(installation.directory,'src/approval-store.mjs')).href;
  fs.writeFileSync(preparer,`import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';
import {createSession} from ${JSON.stringify(sessionModule)};import {listApprovals,decideApproval} from ${JSON.stringify(approvalModule)};
const session=createSession(${JSON.stringify(source)},${JSON.stringify(storage)},{request:'Deterministic installed recovery fixture',adapter:'fixture',policyVersion:'file-policy/3',scope:{excludePaths:['vendor','scratch/nested/keep.txt']}});
async function approved(id,action){const pending=session.executeAsync(id,action);const deadline=Date.now()+5000;let record;
while(!(record=listApprovals(session.directory).approvals.find(item=>item.status==='pending'))){assert.ok(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,15));}decideApproval(session.directory,record.approvalId,'approve');assert.equal((await pending).status,'executed');}
assert.equal(session.execute('modify',{operation:'write',path:'note.txt',content:'FIXTURE MODIFIED'}).status,'executed');
assert.equal(session.execute('create',{operation:'write',path:'created.txt',content:'FIXTURE CREATED'}).status,'executed');
await approved('delete',{operation:'delete',path:'remove.txt',content:''});await approved('rename',{operation:'rename',path:'src/from.txt',destination:'dest/to.txt'});
const baseline=fs.readFileSync(session.baselinePath);let refusal;
if(process.argv[3]==='corrupt'){fs.appendFileSync(session.baselinePath,'\\nCORRUPTED_CHECKPOINT');try{session.execute('after-corruption',{operation:'write',path:'note.txt',content:'MUST NOT WRITE'});}catch(error){refusal=error.message;}assert.ok(refusal);assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'FIXTURE MODIFIED');}
console.log(JSON.stringify({sessionId:session.id,directory:session.directory,originalBaseline:baseline.toString('base64'),newActionRefusal:refusal}));`);

  if(lockOnly) {
    await verifySharingLock();
  } else if(checkpointOnly) {
    manager=await launch();
    await verifyCheckpointIntegrity();
  } else {
  progress('normal-installed-dashboard-recovery');const normal=prepare('normal');manager=await launch();report.firstManagerPid=manager.pid;
  const normalRoute='/api/sessions/'+normal.metadata.sessionId,detail=(await manager.request(normalRoute)).json;
  assert.equal(detail.session.status,'ready');
  assert.deepEqual(detail.audit.events.filter(event=>event.type==='action.requested').map(event=>event.request.operation),['write','write','delete','rename']);
  const move=detail.audit.events.find(event=>event.type==='action.executed'&&event.actionId==='rename');
  assert.equal(move.move.from,'src/from.txt');assert.equal(move.move.to,'dest/to.txt');assert.equal(move.changes.length,2);
  const normalRestored=await manager.request(normalRoute+'/restore',{body:{}});assert.equal(normalRestored.json.status,'restored');normal.restored();
  report.cases.push({gate:'T02/T07',sessionId:normal.metadata.sessionId,httpStatus:normalRestored.status,
    actions:['create','modify','approved-delete','approved-rename'],includedManifestRestored:true,
    excludedFilesAndJunctionPreserved:true,excludedContentsAbsentFromEvidence:true,sourceIndexPreserved:true});

  progress('interrupt-installed-workspace-restore');const interrupted=prepare('interrupted'),beforeRestore=interrupted.snapshot();
  const marker=path.join(root,'first-restore-file.json'),preload=path.join(root,'kill-after-first-restored-file.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';const run=cp.spawnSync;
cp.spawnSync=function(program,args,options){const result=run(program,args,options);if(result.status===0&&typeof options?.input==='string'&&args?.some(arg=>String(arg).endsWith('restore-reviewed.ps1'))){const request=JSON.parse(options.input);if(request.protocol===3){fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({file:request.file,operation:request.next===null?'delete':'restore',protocol:3}),{flag:'wx',flush:true});process.kill(process.pid,'SIGKILL');}}return result;};syncBuiltinESMExports();`);
  const killed=command(installedCli,['session','restore',interrupted.directory],{preload,expected:null});assert.notEqual(killed.status,0);
  assert.ok(fs.existsSync(marker),killed.stderr);const firstFile=JSON.parse(fs.readFileSync(marker));
  const journalPath=path.join(interrupted.directory,'recovery.json'),journalBytes=fs.readFileSync(journalPath),journal=JSON.parse(journalBytes);
  assert.equal(journal.version,3);assert.notDeepEqual(interrupted.snapshot(),beforeRestore);
  assert.notDeepEqual(interrupted.snapshot().filter(entry=>!['scratch','scratch/nested'].includes(entry.path)),JSON.parse(interrupted.baseline));
  interrupted.preserved();interrupted.noSecretEvidence();
  const interruptedRoute='/api/sessions/'+interrupted.metadata.sessionId;
  assert.equal((await manager.request(interruptedRoute)).json.session.status,'recovery-pending');
  const previousManagerExit=await manager.stop();manager=null;progress('restart-normal-installed-manager');manager=await launch();report.secondManagerPid=manager.pid;
  const listed=await manager.request('/api/sessions');assert.ok(listed.json.sessions.some(item=>item.sessionId===interrupted.metadata.sessionId&&item.status==='recovery-pending'));
  assert.deepEqual(fs.readFileSync(journalPath),journalBytes);
  const resumed=await manager.request(interruptedRoute+'/restore',{body:{}});assert.equal(resumed.json.status,'restored');interrupted.restored();
  const resumedDetail=(await manager.request(interruptedRoute)).json;
  assert.ok(resumedDetail.audit.events.some(event=>event.type==='recovery.verified'&&event.resumed===true));
  report.cases.push({gate:'T09',sessionId:interrupted.metadata.sessionId,killedInstalledRestoreCli:true,
    killedStatus:killed.status,killedSignal:killed.signal,firstIncludedFile:{path:path.relative(path.toNamespacedPath(interrupted.work),firstFile.file),operation:firstFile.operation},
    durableJournalVersion:journal.version,journalSha256:sha(journalBytes),previousManagerExit,resumeHttpStatus:resumed.status,
    restoredManifest:true,resumedAudit:true,exclusionsAndSourcePreserved:true});

  await verifyCheckpointIntegrity();
  }
  assert.deepEqual(original(),before);report.originalAfter=original();report.indexByteForBytePreserved=true;
  report.outcome='passed';progress('verified');console.log(JSON.stringify(report,null,2));
} catch(error) {
  report.outcome='failed';report.failure={name:error.name,message:error.message,code:error.code};progress(phase);
  console.error(JSON.stringify({evidencePath,error:error.message}));process.exitCode=1;
} finally {if(manager) await manager.stop();}

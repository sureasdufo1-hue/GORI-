import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {fixtureRoot,snapshot} from '../src/session.mjs';

if(!process.argv.includes('--live')) throw new Error('Use --live to run the installed producer interruption experiment');
if(process.platform!=='win32') throw new Error('This installed producer experiment requires Windows');
const runtime=process.env.CODEX_APP_RUNTIME_CLI_PATH;
assert.ok(typeof runtime==='string'&&path.isAbsolute(runtime)&&fs.statSync(runtime).isFile(),
  'Set CODEX_APP_RUNTIME_CLI_PATH to the trusted Codex executable');

const repository=fs.realpathSync.native(fileURLToPath(new URL('../',import.meta.url)));
const root=fs.realpathSync.native(fixtureRoot('installed-producer-restart-live-'));
const appIndex=process.argv.indexOf('--app-root');
const app=appIndex<0?path.join(root,'app'):process.argv[appIndex+1];
assert.ok(typeof app==='string'&&path.isAbsolute(app)&&!fs.lstatSync(app,{throwIfNoEntry:false}),
  'Use a new absolute installation directory for the experiment');
const local=path.join(root,'host-local'),data=path.join(local,'HookAI');
const source=path.join(data,'source'),storage=path.join(data,'sessions'),evidencePath=path.join(root,'evidence.json');
fs.mkdirSync(source,{recursive:true});
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  !['LOCALAPPDATA','CODEX_BIN','CODEX_APP_RUNTIME_CLI_PATH','NODE_OPTIONS'].includes(key.toUpperCase())));
Object.assign(env,{LOCALAPPDATA:local,CODEX_APP_RUNTIME_CLI_PATH:runtime});
const gitEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const file=name=>path.join(source,name);
const put=(name,text)=>fs.writeFileSync(file(name),text);
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{
  env:gitEnv,windowsHide:true
});
for(const name of ['note.txt','remove.txt']) put(name,'HEAD '+name);
git('init','-q','--template=');git('add','note.txt','remove.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
for(const name of ['note.txt','remove.txt']) put(name,'STAGED '+name);
git('add','note.txt','remove.txt');put('note.txt','USER NOTE DRAFT');put('remove.txt','USER REMOVE DRAFT');
put('untracked.txt','UNRELATED USER WORK');
const indexBefore=fs.readFileSync(file('.git/index'));
function original() {
  const index=fs.readFileSync(file('.git/index'));assert.deepEqual(index,indexBefore);
  return {head:git('rev-parse','HEAD').toString().trim(),indexSha256:sha(index),
    stagedNote:git('show',':note.txt').toString(),stagedRemove:git('show',':remove.txt').toString(),
    workingNote:fs.readFileSync(file('note.txt'),'utf8'),workingRemove:fs.readFileSync(file('remove.txt'),'utf8'),
    untracked:fs.readFileSync(file('untracked.txt'),'utf8')};
}
const before=original(),launcher=path.join(app,'launch-installed.mjs');
const report={live:true,fixtureRoot:root,evidencePath,source,storage,installationRoot:app,
  isolation:{localAppDataOverride:true,defaultInstallationUntouched:true},before};
let phase='install',first,second,directory;
function save() {fs.writeFileSync(evidencePath,JSON.stringify({...report,phase},null,2)+'\n',{flush:true});}
function progress(next) {phase=next;save();console.error(JSON.stringify({phase,fixtureRoot:root}));}
function command(script,args) {
  const result=spawnSync(process.execPath,[script,...args],{env,windowsHide:true,encoding:'utf8',timeout:45000});
  if(result.error) throw result.error;
  assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
}
function connection() {
  const file=path.join(directory,'connection.jsonl');if(!fs.existsSync(file)) return [];
  const text=fs.readFileSync(file,'utf8');assert.ok(!text||text.endsWith('\n'),'Connection final record must remain complete');
  return text.split('\n').filter(Boolean).map(JSON.parse);
}
function activeProcesses(lease) {
  assert.ok(lease.helperFile===undefined || lease.helperFile==='producer-job.exe');
  const executable=path.join(directory,lease.helperFile??'producer-supervisor.exe');
  assert.equal(sha(fs.readFileSync(executable)),lease.helperSha256);
  const output=execFileSync(executable,['query',lease.name],{env,windowsHide:true,encoding:'utf8',timeout:18000}).trim();
  assert.match(output,/^\d+$/);return Number(output);
}
async function launch() {
  const child=spawn(process.execPath,[launcher,'--root',app,'--port','0'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',spawnError;
  child.stdout.setEncoding('utf8').on('data',bytes=>stdout+=bytes);
  child.stderr.setEncoding('utf8').on('data',bytes=>stderr=(stderr+bytes).slice(-4000));
  child.on('error',error=>spawnError=error);
  const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  const closed=new Promise(resolve=>child.once('close',resolve));
  const handle={child,exited,closed,stderr:()=>stderr};
  async function stop(signal='SIGTERM') {
    if(child.exitCode===null&&child.signalCode===null&&child.pid) assert.ok(child.kill(signal));
    return await exited;
  }
  handle.stop=stop;
  try {
    const deadline=Date.now()+20000;
    for(;;) {
      if(spawnError) throw spawnError;
      assert.equal(child.exitCode,null,stderr);assert.equal(child.signalCode,null,stderr);
      const url=stdout.split(/\r?\n/).find(line=>/^http:\/\/127\.0\.0\.1:\d+$/.test(line));
      if(url) return {...handle,url};
      assert.ok(Date.now()<deadline,'Installed launcher did not announce its address: '+stderr);
      await delay(50);
    }
  } catch(error) {await stop('SIGKILL');throw error;}
}
async function dashboard(owner) {
  let token;
  const request=async(route,{body,expected=200,timeout=90000}={})=>{
    let response,text;
    try {
      response=await fetch(owner.url+route,body===undefined?{signal:AbortSignal.timeout(timeout)}:{
        method:'POST',signal:AbortSignal.timeout(timeout),headers:{origin:owner.url,'x-hookai-token':token,'content-type':'application/json'},
        body:JSON.stringify(body)
      });
      text=await response.text();
    } catch(error) {throw new Error(route+': '+error.message,{cause:error});}
    if(expected!==null) assert.equal(response.status,expected,route+': '+text.slice(0,1500));
    return {status:response.status,json:response.headers.get('content-type')?.startsWith('application/json')?JSON.parse(text):null,text};
  };
  assert.match((await request('/')).text,/<title>HookAI/);
  token=(await request('/api/bootstrap')).json.csrfToken;assert.ok(typeof token==='string'&&token.length>=24);
  return {request};
}

try {
  const installed=command(fileURLToPath(new URL('./install.mjs',import.meta.url)),['--root',app,'--source',repository]);
  assert.equal(installed.storage,storage);assert.equal(installed.root,app);
  report.installation={releaseId:installed.releaseId,version:installed.version,manifestSha256:installed.manifestSha256};
  assert.equal(command(launcher,['--root',app,'--verify-only']).releaseId,installed.releaseId);
  progress('start-installed-manager');first=await launch();
  report.firstManagerPid=first.child.pid;
  const initial=await dashboard(first);assert.deepEqual((await initial.request('/api/sessions')).json.sessions,[]);
  const plan=await initial.request('/api/project/plan',{body:{source}});
  const task='Call controlled_file exactly twice, sequentially. First request operation write, path note.txt, content INSTALLED_AI_BEFORE_MANAGER_CRASH. After its result request operation delete, path remove.txt, content an empty string. Wait for the deletion result. Use only these two controlled_file calls.';
  const started=await initial.request('/api/sessions',{body:{source,request:task,planId:plan.json.planId},expected:202});
  const session=started.json.session,route='/api/sessions/'+session.sessionId;
  directory=fs.realpathSync.native(session.directory);assert.equal(path.dirname(directory),fs.realpathSync.native(storage));
  report.sessionId=session.sessionId;report.directory=directory;
  progress('await-authentic-approval');
  const deadline=Date.now()+360000;let pendingDetail,pending;
  for(;;) {
    assert.equal(first.child.exitCode,null,first.stderr());assert.equal(first.child.signalCode,null,first.stderr());
    const detail=await initial.request(route);
    pending=detail.json.approvals.approvals.find(record=>record.status==='pending'&&record.request.operation==='delete'&&record.request.path==='remove.txt');
    if(pending&&detail.json.session.status==='awaiting-approval') {pendingDetail=detail.json;break;}
    assert.ok(['running','awaiting-approval'].includes(detail.json.session.status),'Codex exited before approval: '+JSON.stringify(detail.json.session));
    assert.ok(Date.now()<deadline,'Codex did not reach genuine pending deletion approval');await delay(300);
  }
  const workspace=path.join(directory,'workspace'),baseline=fs.readFileSync(path.join(directory,'baseline.json'));
  const auditBefore=fs.readFileSync(path.join(directory,'audit.jsonl'));
  const connectionFile=path.join(directory,'connection.jsonl');
  assert.equal(fs.readFileSync(path.join(workspace,'note.txt'),'utf8'),'INSTALLED_AI_BEFORE_MANAGER_CRASH');
  assert.equal(fs.readFileSync(path.join(workspace,'remove.txt'),'utf8'),'USER REMOVE DRAFT');
  const write=pendingDetail.audit.events.find(event=>event.type==='action.executed'&&event.changes?.some(change=>change.path==='note.txt'));
  assert.ok(write,'A genuine controlled write must precede approval');
  assert.ok(pendingDetail.audit.events.some(event=>event.type==='action.approval_required'&&event.approvalId===pending.approvalId));
  const lease=JSON.parse(fs.readFileSync(path.join(directory,'producer-job.json')));
  assert.equal(lease.sessionId,session.sessionId);const activeBefore=activeProcesses(lease);assert.ok(activeBefore>0);
  const connectionBefore=connection(),attemptStart=connectionBefore.findLastIndex(event=>event.method==='server/starting');
  const attempt=connectionBefore.slice(attemptStart);assert.ok(attemptStart>=0);
  assert.ok(attempt.some(event=>event.method==='thread/start'&&event.environmentCount===0));
  assert.ok(attempt.some(event=>event.method==='item/tool/call'&&event.callId===write.actionId&&event.success===true));
  assert.ok(!attempt.some(event=>event.method==='server/exit'||event.method==='turn/completed'));
  const connectionAtKill=fs.readFileSync(connectionFile);
  assert.deepEqual(original(),before);
  report.pending={approvalId:pending.approvalId,actionId:pending.actionId,path:pending.request.path,status:pending.status};
  report.producer={...lease,activeBefore};report.baselineSha256=sha(baseline);report.auditBeforeSha256=sha(auditBefore);
  progress('kill-only-installed-manager');
  report.managerExit=await first.stop('SIGKILL');
  report.connectionAfterKill=connection();assert.deepEqual(report.connectionAfterKill,connectionBefore);
  progress('restart-normal-installed-launcher');second=await launch();report.secondManagerPid=second.child.pid;
  const restarted=await dashboard(second),listed=await restarted.request('/api/sessions');
  assert.deepEqual(listed.json.sessions.map(item=>item.sessionId),[session.sessionId]);
  const interrupted=await restarted.request(route);assert.equal(interrupted.json.session.status,'interrupted');
  assert.equal(interrupted.json.session.directory,directory);report.afterRestartStatus=interrupted.json.session.status;
  assert.deepEqual(fs.readFileSync(connectionFile),connectionAtKill);
  assert.deepEqual(fs.readFileSync(path.join(directory,'audit.jsonl')),auditBefore);
  assert.deepEqual(fs.readFileSync(path.join(directory,'baseline.json')),baseline);
  assert.deepEqual(original(),before);
  progress('recover-same-session-through-api');
  const attempts=[],recoveryDeadline=Date.now()+90000;let recovered;
  for(;;) {
    const result=await restarted.request(route+'/restore',{body:{},expected:null,timeout:90000});
    attempts.push({httpStatus:result.status,...(result.status===200?{status:result.json.status}:{code:result.json.code,error:result.json.error})});
    if(result.status===200) {recovered=result.json;break;}
    assert.equal(result.status,409);assert.equal(result.json.code,'CODEX_STOP_UNCONFIRMED',JSON.stringify(result.json));
    assert.ok(Date.now()<recoveryDeadline,'Producer did not drain after exact manager death');await delay(200);
  }
  assert.equal(recovered.status,'restored');assert.equal(recovered.sessionId,session.sessionId);
  assert.deepEqual(snapshot(workspace),JSON.parse(baseline));
  assert.deepEqual(fs.readFileSync(path.join(directory,'baseline.json')),baseline);
  const after=await restarted.request(route),approval=after.json.approvals.approvals.find(item=>item.approvalId===pending.approvalId);
  assert.equal(after.json.session.status,'restored');assert.equal(approval?.status,'cancelled');assert.equal(approval.closedByRecovery,true);
  const rejected=await restarted.request(route+'/approve',{body:{approvalId:pending.approvalId},expected:409});
  assert.ok(rejected.json.error);assert.deepEqual(snapshot(workspace),JSON.parse(baseline));
  assert.equal(activeProcesses(lease),0);
  const finalAudit=fs.readFileSync(path.join(directory,'audit.jsonl'));assert.ok(finalAudit.subarray(0,auditBefore.length).equals(auditBefore));
  const appended=finalAudit.subarray(auditBefore.length).toString('utf8').trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(appended.map(event=>event.type),['recovery.started','recovery.verified']);
  const completedActions=after.json.audit.events.filter(event=>event.type==='action.executed');
  assert.deepEqual(completedActions.map(event=>event.actionId),[write.actionId]);
  assert.deepEqual(fs.readFileSync(connectionFile),connectionAtKill);
  assert.deepEqual(original(),before);
  report.restoreAttempts=attempts;report.restored=recovered;report.approvalAfterRecovery=approval.status;
  report.producer.activeAfter=0;report.workspaceMatchesBaseline=true;report.indexByteForBytePreserved=true;
  report.connectionBytesUnchangedAfterKill=true;report.completedActionIds=completedActions.map(event=>event.actionId);
  report.auditSuffixAfterKill=appended.map(event=>event.type);
  report.originalAfter=original();report.finalAuditSha256=sha(finalAudit);report.finalStatus=after.json.session.status;
  report.lateApprovalHttpStatus=rejected.status;report.outcome='passed';progress('verified');
  console.log(JSON.stringify(report,null,2));
} catch(error) {
  report.outcome='failed';report.failure={name:error.name,message:error.message,code:error.code};
  save();console.error(JSON.stringify({evidencePath,phase,error:error.message}));process.exitCode=1;
} finally {
  for(const manager of [first,second]) if(manager) {
    await manager.stop('SIGKILL');
    await Promise.race([manager.closed,delay(12000)]);
  }
}

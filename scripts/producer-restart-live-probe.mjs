import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {verifyInstallation} from './launch-installed.mjs';

const {values:options}=parseArgs({options:{live:{type:'boolean'},'preflight-only':{type:'boolean'},
  'installed-release':{type:'string'},'expected-manifest-sha256':{type:'string'},'session-directory-length':{type:'string'}}});
assert.ok(Boolean(options.live)!==Boolean(options['preflight-only']),
  'Use --live to run the genuine Codex restart experiment or --preflight-only to verify its inputs');
if(process.platform!=='win32') throw new Error('This experiment requires Windows managed producer jobs');

const installedRelease=options['installed-release'],expectedHash=options['expected-manifest-sha256'];
assert.equal(Boolean(installedRelease),Boolean(expectedHash),'Specify --installed-release and --expected-manifest-sha256 together');
let runtimeRoot=fileURLToPath(new URL('../',import.meta.url)),installation,env=process.env;
if(installedRelease) {
  assert.ok(path.isAbsolute(installedRelease),'Expected an absolute installed runtime directory');
  assert.match(expectedHash,/^[a-f0-9]{64}$/);
  installation=verifyInstallation(path.dirname(path.dirname(installedRelease)));
  assert.equal(installation.directory,installedRelease,'The requested release must be the active installed runtime');
  assert.equal(installation.manifestSha256,expectedHash,'Installed manifest does not match the expected release');
  runtimeRoot=installation.directory;
  const executable=process.env.CODEX_APP_RUNTIME_CLI_PATH;
  assert.ok(executable && path.isAbsolute(executable) && path.extname(executable).toLowerCase()==='.exe' &&
    fs.statSync(executable).isFile(),'Set CODEX_APP_RUNTIME_CLI_PATH to the trusted native Codex executable');
  env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!['CODEX_BIN','NODE_OPTIONS'].includes(key.toUpperCase())));
}
const moduleFromRuntime=name=>import(pathToFileURL(path.join(runtimeRoot,'src',name+'.mjs')).href);
const [{fixtureRoot,snapshot},{listApprovals},{readSessionAudit},{dataRoot}]=await Promise.all(
  ['session','approval-store','audit-log','storage'].map(moduleFromRuntime));
const cli=path.join(runtimeRoot,'scripts','hook-ai.mjs');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const prefix='producer-restart-live-';
const lengthOption=options['session-directory-length'];
if(lengthOption!==undefined) assert.match(lengthOption,/^[1-9][0-9]{0,3}$/,'Expected a session directory length in Windows characters');
const expectedLength=lengthOption===undefined?null:Number(lengthOption);
function storageFor(root) {
  const base=path.join(root,'sessions');
  if(expectedLength===null) return base;
  const padding=expectedLength-base.length-37; // A path separator and a 36-character session UUID.
  assert.ok(padding>=0 && 'sessions'.length+padding<=255,'Requested session directory length does not fit the fixture path');
  return base+'x'.repeat(padding);
}
if(options['preflight-only']) {
  const plannedStorage=storageFor(path.join(dataRoot,'fixtures',prefix+'XXXXXX'));
  console.log(JSON.stringify({live:false,installation,sessionDirectoryChars:plannedStorage.length+37,
    approvalDatabasePathChars:plannedStorage.length+37+path.sep.length+'approval-lock.sqlite'.length},null,2));
  process.exit(0);
}

const root=fs.realpathSync.native(fixtureRoot(prefix));
const source=path.join(root,'source'),storage=storageFor(root);
fs.mkdirSync(source);
const file=name=>path.join(source,name);
const write=(name,value)=>fs.writeFileSync(file(name),value);
const gitEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{env:gitEnv,windowsHide:true});
for(const name of ['note.txt','remove.txt']) write(name,'HEAD '+name);
git('init','-q','--template=');git('add','note.txt','remove.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
for(const name of ['note.txt','remove.txt']) write(name,'STAGED '+name);
git('add','note.txt','remove.txt');
write('note.txt','USER NOTE DRAFT');write('remove.txt','USER REMOVE DRAFT');
write('untracked.txt','UNRELATED USER WORK');
const indexBefore=fs.readFileSync(file('.git/index'));
const original=()=>({head:git('rev-parse','HEAD').toString().trim(),indexSha256:sha256(fs.readFileSync(file('.git/index'))),
  stagedNote:git('show',':note.txt').toString(),stagedRemove:git('show',':remove.txt').toString(),
  workingNote:fs.readFileSync(file('note.txt'),'utf8'),workingRemove:fs.readFileSync(file('remove.txt'),'utf8'),
  untracked:fs.readFileSync(file('untracked.txt'),'utf8')});
const before=original();
const requestFile=path.join(root,'request.txt');
fs.writeFileSync(requestFile,'Call controlled_file exactly twice, sequentially. First request operation write, path note.txt, content AI_BEFORE_MANAGER_CRASH. After that result request operation delete, path remove.txt, content an empty string. Wait for the deletion result. Use only these two controlled_file calls.');
function progress(phase,detail={}) {
  console.error(JSON.stringify({phase,root,...detail}));
}
const manager=spawn(process.execPath,[cli,'session','start',source,'--request-file',requestFile,'--storage',storage],{
  env,windowsHide:true,stdio:['ignore','ignore','pipe']
});
let stderr='',spawnError;
manager.stderr.setEncoding('utf8').on('data',text=>stderr+=text);
const closed=new Promise(resolve=>manager.once('close',(code,signal)=>resolve({code,signal})));
const exited=new Promise(resolve=>{
  manager.once('error',error=>{spawnError=error;resolve();});
  manager.once('exit',(code,signal)=>resolve({code,signal}));
});
let directory,sessionId,pending,producer;
let killed=false;

function invoke(...args) {
  const result=spawnSync(process.execPath,[cli,'session',...args],{env,windowsHide:true,encoding:'utf8',timeout:30000});
  if(result.error) throw result.error;
  return result;
}
function command(...args) {
  const result=invoke(...args);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}
function activeProcesses(lease) {
  assert.equal(lease.sessionId,sessionId);
  assert.match(lease.name,/^Global\\HookAI-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.ok(lease.helperFile===undefined || lease.helperFile==='producer-job.exe');
  const executable=path.join(directory,lease.helperFile??'producer-supervisor.exe');
  const stat=fs.lstatSync(executable);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink===1);
  assert.equal(sha256(fs.readFileSync(executable)),lease.helperSha256);
  const output=execFileSync(executable,['query',lease.name],{env,windowsHide:true,encoding:'utf8',timeout:18000}).trim();
  assert.match(output,/^\d+$/);
  return Number(output);
}

function createdSession() {
  for(const line of stderr.split('\n')) {
    let record;
    try { record=JSON.parse(line); } catch { continue; }
    if(record.event==='session.created') return record;
  }
}

async function waitFor(predicate,message) {
  const deadline=Date.now()+600000;
  for(;;) {
    if(spawnError) throw spawnError;
    const found=predicate();
    if(found) return found;
    assert.ok(manager.exitCode===null && manager.signalCode===null,message+'; manager exited: '+stderr.slice(-2000));
    assert.ok(Date.now()<deadline,message+'; timed out');
    await sleep(100);
  }
}

try {
  progress('start-manager',{managerPid:manager.pid,releaseId:installation?.releaseId});
  const created=await waitFor(createdSession,'Manager did not publish a session');
  sessionId=created.sessionId;
  assert.match(sessionId,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(created.directory,path.join(storage,sessionId),'The manager must publish its own test session');
  directory=created.directory;
  if(expectedLength!==null) assert.equal(directory.length,expectedLength);
  progress('await-authentic-approval',{sessionId,directory,sessionDirectoryChars:directory.length});
  pending=await waitFor(()=>fs.existsSync(path.join(directory,'approvals')) &&
    listApprovals(directory).approvals.find(record=>record.status==='pending' && record.request.operation==='delete' && record.request.path==='remove.txt'),
    'Codex did not reach the deletion approval');
  assert.equal(pending.sessionId,sessionId);
  const audit=readSessionAudit(directory);
  assert.equal(audit.tail,null);
  const completed=audit.events.filter(event=>event.type==='action.executed');
  assert.equal(completed.length,1);
  const [writeEvent]=completed;
  assert.deepEqual(writeEvent.changes?.map(change=>change.path),['note.txt']);
  const required=audit.events.find(event=>event.type==='action.approval_required' && event.approvalId===pending.approvalId);
  assert.equal(required?.actionId,pending.actionId);
  assert.ok(required.sequence>writeEvent.sequence);
  const workspace=path.join(directory,'workspace');
  assert.equal(fs.readFileSync(path.join(workspace,'note.txt'),'utf8'),'AI_BEFORE_MANAGER_CRASH');
  assert.equal(fs.readFileSync(path.join(workspace,'remove.txt'),'utf8'),'USER REMOVE DRAFT');
  assert.deepEqual(original(),before);
  producer=JSON.parse(fs.readFileSync(path.join(directory,'producer-job.json'),'utf8'));
  assert.equal(producer.version,1);
  const activeBefore=activeProcesses(producer);
  assert.ok(activeBefore>0,'The manager must own an active producer before termination');
  const awaiting=command('status',directory);
  assert.equal(awaiting.sessionId,sessionId);
  assert.equal(awaiting.status,'awaiting-approval');
  assert.ok(Date.parse(pending.expiresAt)>Date.now(),'The deletion approval must still be pending');

  const auditFile=path.join(directory,'audit.jsonl'),baselineFile=path.join(directory,'baseline.json');
  const auditBefore=fs.readFileSync(auditFile),baselineBytes=fs.readFileSync(baselineFile);
  assert.equal(sha256(baselineBytes),audit.start.baselineHash);
  const connectionFile=path.join(directory,'connection.jsonl'),connectionBefore=fs.readFileSync(connectionFile);
  const connectionText=connectionBefore.toString('utf8');
  assert.ok(connectionText.endsWith('\n'),'Connection evidence has a torn final record');
  const connectionEvents=connectionText.trimEnd().split('\n').map(JSON.parse);
  const attemptStart=connectionEvents.findLastIndex(event=>event.method==='server/starting');
  assert.ok(attemptStart>=0);
  const attempt=connectionEvents.slice(attemptStart);
  // An earlier startup can exit before opening a thread to disable inherited MCP servers.
  assert.equal(connectionEvents.filter(event=>event.method==='thread/start').length,1);
  assert.ok(attempt.some(event=>event.method==='thread/start'));
  assert.deepEqual(attempt.filter(event=>event.method==='item/tool/call' && event.success===true)
    .map(event=>event.callId),[writeEvent.actionId]);
  assert.ok(!attempt.some(event=>event.method==='server/exit'||event.method==='turn/completed'));

  progress('kill-only-owned-manager',{managerPid:manager.pid,sessionId,approvalId:pending.approvalId,activeBefore});
  assert.ok(manager.kill('SIGKILL'),'Only the owned manager must be force terminated');
  killed=true;
  const managerExit=await exited;
  assert.equal(managerExit.signal,'SIGKILL');
  progress('restart-cli-status',{sessionId});
  const interrupted=command('status',directory);
  assert.equal(interrupted.sessionId,sessionId);
  assert.equal(interrupted.directory,directory);
  assert.equal(interrupted.status,'interrupted');
  assert.deepEqual(fs.readFileSync(connectionFile),connectionBefore);
  assert.deepEqual(fs.readFileSync(auditFile),auditBefore);
  assert.deepEqual(fs.readFileSync(baselineFile),baselineBytes);

  progress('restore-same-session',{sessionId});
  const attempts=[],deadline=Date.now()+45000;
  let restored;
  for(;;) {
    const result=invoke('restore',directory);
    if(result.status===0) {
      restored=JSON.parse(result.stdout);
      attempts.push({exit:0,status:restored.status});
      break;
    }
    let failure;
    try { failure=JSON.parse(result.stderr.trim().split('\n').at(-1)); }
    catch { throw new Error('Restore returned an unexpected error: '+result.stderr.slice(-1500)); }
    attempts.push({exit:result.status,code:failure.code,message:failure.error});
    assert.equal(failure.code,'CODEX_STOP_UNCONFIRMED','Only an undrained managed producer may be retried: '+result.stderr);
    assert.ok(Date.now()<deadline,'The managed producer did not drain after its manager exited');
    await sleep(150);
  }
  assert.equal(restored.status,'restored');
  assert.equal(restored.sessionId,sessionId);
  const closedApproval=command('approvals',directory).approvals.find(record=>record.approvalId===pending.approvalId);
  assert.equal(closedApproval?.status,'cancelled');
  assert.equal(closedApproval.closedByRecovery,true);
  const late=invoke('approve',directory,pending.approvalId);
  assert.equal(late.status,1,late.stderr);
  const lateRejection=JSON.parse(late.stderr.trim().split('\n').at(-1));
  assert.equal(lateRejection.error,'Approval request is already finished or consumed');
  assert.deepEqual(snapshot(workspace),JSON.parse(baselineBytes));
  assert.deepEqual(fs.readFileSync(baselineFile),baselineBytes);
  assert.deepEqual(fs.readFileSync(file('.git/index')),indexBefore);
  assert.deepEqual(original(),before);
  assert.deepEqual(fs.readFileSync(connectionFile),connectionBefore);
  const finalAuditBytes=fs.readFileSync(auditFile),finalAudit=readSessionAudit(directory);
  assert.equal(finalAudit.tail,null);
  assert.ok(finalAuditBytes.subarray(0,auditBefore.length).equals(auditBefore));
  const auditSuffix=finalAudit.events.slice(audit.events.length).map(event=>event.type);
  assert.deepEqual(auditSuffix,['recovery.started','recovery.verified']);
  assert.deepEqual(finalAudit.events.filter(event=>event.type==='action.executed').map(event=>event.actionId),[writeEvent.actionId]);
  assert.deepEqual(finalAudit.events.at(-1).closedApprovals,
    [{approvalId:pending.approvalId,actionId:pending.actionId,outcome:'cancelled'}]);
  const activeAfter=activeProcesses(producer);
  assert.equal(activeAfter,0);
  const final=command('status',directory);
  assert.equal(final.sessionId,sessionId);
  assert.equal(final.status,'restored');
  let closeTimer;
  try {
    await Promise.race([closed,new Promise((_,reject)=>{
      closeTimer=setTimeout(()=>reject(new Error('Owned manager streams did not close after producer drain')),10000);
    })]);
  } finally { clearTimeout(closeTimer); }
  progress('verified',{sessionId});
  console.log(JSON.stringify({live:true,installation,root,source,sessionId,directory,sessionDirectoryChars:directory.length,
    approvalDatabasePathChars:path.join(directory,'approval-lock.sqlite').length,managerPid:manager.pid,
    managerExit,pending:{approvalId:pending.approvalId,actionId:pending.actionId,path:pending.request.path,status:pending.status},
    producer:{...producer,activeBefore,activeAfter},connection:connectionEvents,connectionSha256:sha256(connectionBefore),
    connectionBytesUnchangedAfterKill:true,interruptedStatus:interrupted.status,restoreAttempts:attempts,restored,
    approvalAfterRecovery:closedApproval.status,lateApproval:{exit:late.status,...lateRejection},auditSuffix,
    priorAuditSha256:sha256(auditBefore),finalAuditSha256:sha256(finalAuditBytes),completedActionIds:[writeEvent.actionId],
    baselineSha256:sha256(baselineBytes),workspaceMatchesBaseline:true,indexByteForBytePreserved:true,before,after:original()},null,2));
} finally {
  if(!killed && directory && manager.exitCode===null && manager.signalCode===null && manager.pid) {
    try {
      const result=invoke('stop',directory);
      if(result.status!==0) progress('cleanup-stop-error',{sessionId,exit:result.status});
    } catch(error) {
      progress('cleanup-stop-error',{sessionId,code:error.code});
    }
  }
  await exited;
}

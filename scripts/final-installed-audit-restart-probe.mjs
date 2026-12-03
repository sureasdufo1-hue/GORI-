import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fixtureRoot,snapshot} from '../src/session.mjs';

if(!process.argv.includes('--run')) throw new Error('Use --run for this fixture-only installed audit restart experiment');
if(process.platform!=='win32') throw new Error('This experiment requires Windows guarded writes');
const repository=fs.realpathSync.native(fileURLToPath(new URL('../',import.meta.url)));
const root=fs.realpathSync.native(fixtureRoot('final-installed-audit-restart-'));
const local=path.join(root,'host-local'),app=path.join(root,'app'),source=path.join(local,'HookAI','source'),storage=path.join(local,'HookAI','sessions');
fs.mkdirSync(source,{recursive:true});
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!['LOCALAPPDATA','NODE_OPTIONS'].includes(key.toUpperCase())));
env.LOCALAPPDATA=local;
const gitEnv=Object.fromEntries(Object.entries(env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{env:gitEnv,windowsHide:true});
const note=path.join(source,'note.txt'),user=path.join(source,'user.txt');
fs.writeFileSync(note,'HEAD NOTE');git('init','-q','--template=');git('add','note.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
fs.writeFileSync(note,'STAGED NOTE');git('add','note.txt');fs.writeFileSync(note,'USER NOTE DRAFT');fs.writeFileSync(user,'EXISTING UNTRACKED WORK');
const index=fs.readFileSync(path.join(source,'.git/index'));
function original() {
  assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),index);
  return {head:git('rev-parse','HEAD').toString().trim(),indexSha256:sha(index),staged:git('show',':note.txt').toString(),
    working:fs.readFileSync(note,'utf8'),untracked:fs.readFileSync(user,'utf8')};
}
const before=original(),evidencePath=path.join(root,'evidence.json');
const report={liveModel:false,fixtureOnly:true,fixtureRoot:root,evidencePath,source,storage,before,
  fault:{kind:'durable partial completion append then owned worker SIGKILL',realDiskExhaustion:false}};
let phase='install';
function progress(value) {phase=value;fs.writeFileSync(evidencePath,JSON.stringify({...report,phase},null,2)+'\n',{flush:true});console.error(JSON.stringify({phase,root}));}
function command(script,args,{expected=0}={}) {
  const result=spawnSync(process.execPath,[script,...args],{env,windowsHide:true,encoding:'utf8',timeout:90000});
  if(result.error) throw result.error;
  if(expected!==null) assert.equal(result.status,expected,result.stderr);
  return result;
}

try {
  const installation=JSON.parse(command(fileURLToPath(new URL('./install.mjs',import.meta.url)),['--root',app,'--source',repository]).stdout);
  assert.equal(installation.root,app);assert.equal(installation.storage,storage);
  const verified=JSON.parse(command(path.join(app,'launch-installed.mjs'),['--root',app,'--verify-only']).stdout);
  assert.equal(verified.releaseId,installation.releaseId);
  report.installation={releaseId:installation.releaseId,manifestSha256:installation.manifestSha256};
  const installedCli=path.join(installation.directory,'scripts/hook-ai.mjs');
  const worker=path.join(root,'owned-audit-worker.mjs'),marker=path.join(root,'worker-receipt.json');
  const sessionModule=pathToFileURL(path.join(installation.directory,'src/session.mjs')).href;
  const reviewModule=pathToFileURL(path.join(installation.directory,'src/review.mjs')).href;
  fs.writeFileSync(worker,`import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';
import {createSession} from ${JSON.stringify(sessionModule)};import {reviewOrCommit} from ${JSON.stringify(reviewModule)};
const session=createSession(${JSON.stringify(source)},${JSON.stringify(storage)},{request:'Installed audit restart fixture',adapter:'fixture',policyVersion:'file-policy/3',scope:{}});
const write=fs.writeFileSync,append=fs.appendFileSync,sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const action={operation:'write',path:'note.txt',content:'ONE AUDITED CHANGE'};
const first=session.execute('same-action',action),auditBefore=fs.readFileSync(session.auditPath);
const stat=()=>{const s=fs.statSync(path.join(session.workspace,'note.txt'),{bigint:true});return [s.dev,s.ino,s.mtimeNs,s.ctimeNs].map(String);};
const identityBefore=stat();assert.deepEqual(session.execute('same-action',structuredClone(action)),first);assert.deepEqual(stat(),identityBefore);
assert.deepEqual(fs.readFileSync(session.auditPath),auditBefore);assert.throws(()=>session.execute('same-action',{...action,content:'CHANGED REQUEST'}),/Changed action replay/);
assert.deepEqual(fs.readFileSync(session.auditPath),auditBefore);assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'ONE AUDITED CHANGE');
const history=auditBefore.toString().trim().split('\\n').map(JSON.parse);assert.equal(history.filter(e=>e.type==='action.requested'&&e.actionId==='same-action').length,1);assert.equal(history.filter(e=>e.type==='action.executed'&&e.actionId==='same-action').length,1);
const review=reviewOrCommit(session.directory),accepted=reviewOrCommit(session.directory,review.reviewId);
const metadata={sessionId:session.id,directory:session.directory,baselineHash:sha(fs.readFileSync(session.baselinePath)),accepted,duplicate:{sameResult:true,fileIdentityAndTimesUnchanged:true,auditByteForByteUnchanged:true,requested:1,executed:1,changedRequestRejected:true}};
write(${JSON.stringify(marker)},JSON.stringify(metadata),{flush:true});
fs.appendFileSync=function(file,text,...options){if(String(file)===session.auditPath){const event=JSON.parse(String(text));if(event.type==='action.executed'&&event.actionId==='uncertain-write'){
const bytes=Buffer.from(text),tail=bytes.subarray(0,Math.floor(bytes.length/2));assert.ok(options[0]?.flush===true);append(file,tail,...options);
write(${JSON.stringify(marker)},JSON.stringify({...metadata,tailBase64:tail.toString('base64'),tailSha256:sha(tail),partialBytes:tail.length,flushRequested:true,auditAtKillSha256:sha(fs.readFileSync(session.auditPath))}),{flush:true});process.kill(process.pid,'SIGKILL');throw new Error('Worker unexpectedly survived SIGKILL');}}
return append(file,text,...options);};syncBuiltinESMExports();session.execute('uncertain-write',{operation:'write',path:'note.txt',content:'UNCERTAIN AFTER MANAGER CRASH'});throw new Error('Fault boundary was not reached');`);

  progress('deduplicate-and-interrupt-owned-worker');const killed=command(worker,[],{expected:null});assert.notEqual(killed.status,0);
  const metadata=JSON.parse(fs.readFileSync(marker)),directory=fs.realpathSync.native(metadata.directory);
  assert.equal(path.dirname(directory),fs.realpathSync.native(storage));assert.ok(metadata.partialBytes>0);assert.equal(metadata.flushRequested,true);
  const baseline=fs.readFileSync(path.join(directory,'baseline.json'));assert.equal(sha(baseline),metadata.baselineHash);
  const auditAtKill=fs.readFileSync(path.join(directory,'audit.jsonl')),tail=auditAtKill.subarray(auditAtKill.lastIndexOf(10)+1);
  assert.deepEqual(tail,Buffer.from(metadata.tailBase64,'base64'));assert.equal(sha(auditAtKill),metadata.auditAtKillSha256);
  const prefix=auditAtKill.subarray(0,auditAtKill.length-tail.length);
  assert.equal(fs.readFileSync(path.join(directory,'workspace/note.txt'),'utf8'),'UNCERTAIN AFTER MANAGER CRASH');
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'action-intent.json'))).actionId,'uncertain-write');
  assert.deepEqual(original(),before);
  report.sessionId=metadata.sessionId;report.directory=directory;report.duplicate=metadata.duplicate;
  report.workerExit={status:killed.status,signal:killed.signal};report.fault={...report.fault,partialBytes:tail.length,tailSha256:sha(tail),flushRequested:true};

  progress('reopen-normal-installed-cli-and-refuse-unsafe-actions');
  const invoke=(...args)=>command(installedCli,['session',...args],{expected:null});
  const ok=(...args)=>{const result=invoke(...args);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};
  const status=ok('status',directory);assert.equal(status.status,'recovery-pending');assert.equal(status.errorCode,'AUDIT_INCOMPLETE');
  const listed=ok('list','--storage',storage);assert.equal(listed.sessions.find(item=>item.sessionId===metadata.sessionId).status,'recovery-pending');
  const audit=ok('audit',directory);assert.equal(audit.integrity.status,'incomplete');assert.equal(audit.integrity.tailBytes,tail.length);
  assert.equal(audit.integrity.uncertainActionId,'uncertain-write');
  const refusals=[];
  for(const args of [['review',directory],['check',directory],['commit',directory,metadata.accepted.reviewId],['apply',directory,metadata.accepted.commit]]) {
    const result=invoke(...args);assert.equal(result.status,1);
    assert.match(result.stderr,args[0]==='check'?/audit.*incomplete|AUDIT_INCOMPLETE|already has an accepted commit/i:/audit.*incomplete|AUDIT_INCOMPLETE/i);
    refusals.push({command:args[0],exitStatus:result.status,error:JSON.parse(result.stderr.trim()).error});
  }
  assert.deepEqual(fs.readFileSync(path.join(directory,'audit.jsonl')),auditAtKill);
  assert.equal(fs.existsSync(path.join(directory,'apply-pending.json')),false);assert.equal(fs.existsSync(path.join(directory,'apply-audit.json')),false);
  assert.deepEqual(original(),before);report.reopened={status:status.status,errorCode:status.errorCode,integrity:audit.integrity};report.refusals=refusals;

  progress('restore-and-verify-exact-audit-quarantine');const restored=ok('restore',directory);assert.equal(restored.status,'restored');
  const quarantine='audit-tail-'+sha(tail)+'.bin';assert.deepEqual(fs.readFileSync(path.join(directory,quarantine)),tail);
  assert.deepEqual(snapshot(path.join(directory,'workspace')),JSON.parse(baseline));assert.deepEqual(fs.readFileSync(path.join(directory,'baseline.json')),baseline);
  assert.equal(fs.existsSync(path.join(directory,'action-intent.json')),false);assert.equal(fs.existsSync(path.join(directory,'recovery.json')),false);
  const finalAudit=ok('audit',directory);assert.equal(finalAudit.integrity,undefined);
  assert.equal(finalAudit.events.filter(event=>event.type==='action.executed'&&event.actionId==='same-action').length,1);
  assert.equal(finalAudit.events.some(event=>event.type==='action.executed'&&event.actionId==='uncertain-write'),false);
  assert.ok(finalAudit.events.some(event=>event.type==='recovery.verified'&&event.uncertainActionId==='uncertain-write'));
  const finalBytes=fs.readFileSync(path.join(directory,'audit.jsonl'));assert.ok(finalBytes.subarray(0,prefix.length).equals(prefix));
  assert.equal(ok('status',directory).status,'restored');assert.deepEqual(original(),before);
  report.recovery={status:'restored',workspaceMatchesBaseline:true,baselineSha256:sha(baseline),quarantine,
    quarantineByteForByteMatches:true,completeAuditPrefixPreserved:true,missingResultNeverReportedExecuted:true};
  report.originalAfter=original();report.indexByteForBytePreserved=true;report.outcome='passed';progress('verified');console.log(JSON.stringify(report,null,2));
} catch(error) {
  report.outcome='failed';report.failure={name:error.name,message:error.message,code:error.code};progress(phase);
  console.error(JSON.stringify({evidencePath,error:error.message}));process.exitCode=1;
}

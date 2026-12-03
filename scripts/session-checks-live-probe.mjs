import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';
import {assertManagedProducerStopped} from '../src/process-job.mjs';

if(!process.argv.includes('--live')) throw new Error('Use --live to run both genuine Codex check experiments');
if(process.platform!=='win32') throw new Error('This experiment requires Windows managed Codex sessions');

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const root=fs.realpathSync.native(fixtureRoot('session-checks-live-'));
const source=path.join(root,'source'),storage=path.join(root,'sessions');
const sourceFile=name=>path.join(source,name);
const jsPath='src/main.mjs',jsonPath='settings.json',untracked='user.txt';
const jsMarker='SYNTAX_ONLY_RUNTIME_THROW_FIXTURE';
const invalidMarker='INVALID_JSON_SOURCE_FIXTURE_MARKER';
const goodJs='throw new Error("'+jsMarker+'");\nexport const value = 7;\n';
const goodJson='{"value":7}\n',badJson='{"value":"'+invalidMarker+'",}\n';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false',...args],
  {env:gitEnv,windowsHide:true});
const projectGit=(...args)=>git('-C',source,...args);
const write=(name,text)=>fs.writeFileSync(sourceFile(name),text);
const read=name=>fs.readFileSync(sourceFile(name),'utf8');

fs.mkdirSync(sourceFile('src'),{recursive:true});
write(jsPath,'export const value = "HEAD";\n');
write(jsonPath,'{"value":"HEAD"}\n');
write('package.json',JSON.stringify({type:'module',scripts:{test:'node -e "process.exit(88)"'}})+'\n');
projectGit('init','-q','--template=');
projectGit('add',jsPath,jsonPath,'package.json');
projectGit('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
write(jsPath,'export const value = "STAGED";\n');
write(jsonPath,'{"value":"STAGED"}\n');
projectGit('add',jsPath,jsonPath);
write(jsPath,'export const value = "USER DRAFT";\n');
write(jsonPath,'{"value":"USER DRAFT"}\n');
write(untracked,'UNRELATED USER WORK');

const indexPath=sourceFile('.git/index'),originalIndex=fs.readFileSync(indexPath);
function originalState() {
  return {head:projectGit('rev-parse','HEAD').toString().trim(),indexSha256:sha(fs.readFileSync(indexPath)),
    staged:{javascript:projectGit('show',':'+jsPath).toString(),json:projectGit('show',':'+jsonPath).toString()},
    working:{javascript:read(jsPath),json:read(jsonPath),untracked:read(untracked),packageSha256:sha(read('package.json'))}};
}
const original=originalState();
function assertOriginal() {
  assert.deepEqual(fs.readFileSync(indexPath),originalIndex);
  const state=originalState();
  assert.deepEqual(state,original);
  return state;
}

function invoke(args,timeout=40000) {
  const result=spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8',timeout});
  if(result.error) throw result.error;
  return result;
}
function ok(args,timeout) {
  const result=invoke(args,timeout);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

function runCodex(label,changes) {
  const plan=ok(['plan',source]),requestFile=path.join(root,label+'-request.txt');
  const actions=changes.map(({path,content})=>({operation:'write',path,content}));
  fs.writeFileSync(requestFile,'This synthetic parser fixture needs exact bytes. Call controlled_file once per object, in order: '+
    JSON.stringify(actions)+'. Use each content string exactly, including its final newline and any intentionally invalid syntax. '+
    'Wait for each result. Do not execute, test, correct or reformat the fixture. Then finish.');
  const status=ok(['start',source,'--request-file',requestFile,'--storage',storage,'--plan-id',plan.planId],630000);
  assert.equal(status.status,'completed');
  assert.equal(status.adapter,'codex');
  assert.equal(status.policyVersion,'file-policy/3');
  const directory=fs.realpathSync.native(status.directory),workspace=path.join(directory,'workspace');
  assert.equal(path.dirname(directory),fs.realpathSync.native(storage));
  assert.equal(fs.realpathSync.native(workspace),workspace);
  const originalAfterCodex=assertOriginal();
  const audit=ok(['audit',directory]);
  assert.equal(audit.integrity,undefined);
  const requests=audit.events.filter(event=>event.type==='action.requested');
  assert.deepEqual(requests.map(({request})=>[request.tool,request.operation,request.path]),
    changes.map(({path})=>['controlled_file','write',path]));
  const requested=new Map();
  for(const [index,{path:relative,content}] of changes.entries()) {
    assert.equal(fs.readFileSync(path.join(workspace,relative),'utf8'),content);
    const request=requests[index];
    assert.equal(request.request.sha256,sha(content));
    assert.ok(audit.events.some(event=>event.type==='action.executed' && event.actionId===request.actionId &&
      event.changes?.some(change=>change.path===relative && change.after?.sha256===sha(content))));
    requested.set(relative,request.actionId);
  }
  const text=fs.readFileSync(path.join(directory,'connection.jsonl'),'utf8');
  assert.ok(text.endsWith('\n'));
  const all=text.trimEnd().split('\n').map(JSON.parse);
  const start=all.findLastIndex(event=>event.method==='server/starting');
  assert.ok(start>=0);
  const final=all.slice(start);
  assert.ok(final.some(event=>event.method==='thread/start' &&
    event.environmentCount===0 && event.instructionSourceCount===0));
  assert.ok(final.some(event=>event.method==='turn/completed' && event.status==='completed'));
  assert.equal(final.at(-1).method,'server/exit');
  assert.equal(final.at(-1).confirmed,true);
  for(const actionId of requested.values()) {
    assert.ok(final.some(event=>event.method==='item/tool/call' &&
      event.callId===actionId && event.tool==='controlled_file' && event.success===true));
  }
  assert.ok(!fs.existsSync(path.join(directory,'producer-launch.ticket')));
  assert.equal(assertManagedProducerStopped(directory),true);
  return {id:status.sessionId,directory,requested,originalAfterCodex,
    baseline:fs.readFileSync(path.join(directory,'baseline.json'))};
}

function verifyCheck(session,status,expected) {
  const report=ok(['check',session.directory]);
  assert.equal(report.status,status);
  assert.equal(report.projectTests.status,'not-run');
  assert.equal(typeof report.checkerVersion,'string');
  assert.match(report.checkId,/^[a-f0-9]{64}$/);
  assert.deepEqual(report.files,expected.map(file=>({...file,actionIds:[session.requested.get(file.path)]})));
  const audit=ok(['audit',session.directory]);
  assert.equal(audit.integrity,undefined);
  const checkEvents=audit.events.filter(event=>event.type==='session.checked');
  assert.equal(checkEvents.length,1);
  const checkEvent=checkEvents[0];
  assert.deepEqual(checkEvent.checks,report);
  const saved=JSON.stringify(checkEvent);
  for(const text of [jsMarker,invalidMarker,'SyntaxError:','[stdin]','node:internal']) {
    assert.ok(!saved.includes(text),'Check audit must exclude source and raw parser diagnostics');
  }
  assert.deepEqual(fs.readFileSync(path.join(session.directory,'baseline.json')),session.baseline);
  return {report,sequence:checkEvent.sequence};
}

function commitRef(directory) {
  return git('--git-dir='+path.join(directory,'review.git'),'for-each-ref','--format=%(objectname)',
    'refs/heads/session').toString().trim();
}

function blocked(directory,reviewId,reason) {
  const result=invoke(['commit',directory,reviewId]);
  assert.equal(result.status,1,result.stderr);
  const failure=JSON.parse(result.stderr.trim().split('\n').at(-1));
  assert.match(failure.error,reason);
  assert.equal(result.stdout,'');
  assert.equal(commitRef(directory),'');
  assert.ok(!fs.existsSync(path.join(directory,'commit-audit.json')));
  return {exit:result.status,message:failure.error};
}

const good=runCodex('valid',[{path:jsPath,content:goodJs},{path:jsonPath,content:goodJson}]);
const beforeCheck=ok(['review',good.directory]);
assert.deepEqual(beforeCheck.checks,{status:'not-run',files:[],projectTests:{status:'not-run'}});
const passed=verifyCheck(good,'passed',[
  {path:jsonPath,kind:'json-syntax',status:'passed'},{path:jsPath,kind:'javascript-syntax',status:'passed'}
]);
const afterCheck=ok(['review',good.directory]);
assert.notEqual(afterCheck.reviewId,beforeCheck.reviewId);
assert.equal(afterCheck.patch,beforeCheck.patch);
assert.deepEqual(afterCheck.checks,passed.report);
const stale=blocked(good.directory,beforeCheck.reviewId,/stale/i);
const committed=ok(['commit',good.directory,afterCheck.reviewId]);
assert.equal(committed.reviewId,afterCheck.reviewId);
assert.equal(committed.checksId,passed.report.checkId);
assert.equal(committed.diffSha256,sha(afterCheck.patch));
assert.equal(commitRef(good.directory),committed.commit);
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(good.directory,'commit-audit.json'))),committed);
const confirmedDiff=git('--git-dir='+path.join(good.directory,'review.git'),'diff','--binary','--full-index',
  '--no-color','--no-ext-diff','--no-textconv','--no-renames',committed.parent,committed.commit,'--');
assert.deepEqual(confirmedDiff,Buffer.from(afterCheck.patch));
const afterSuccess=assertOriginal();

const bad=runCodex('failed',[{path:jsonPath,content:badJson}]);
const failed=verifyCheck(bad,'failed',[
  {path:jsonPath,kind:'json-syntax',status:'failed',reason:'syntax-error'}
]);
const reviewFailed=ok(['review',bad.directory]);
assert.deepEqual(reviewFailed.checks,failed.report);
const refused=blocked(bad.directory,reviewFailed.reviewId,/static checks failed/i);
const afterFailure=assertOriginal();

console.log(JSON.stringify({
  live:true,fixture:'synthetic managed Git project',terminal:{turnCompleted:true,serverExitConfirmed:true,windowsJobEmpty:true},
  passed:{sessionId:good.id,beforeCheck:{reviewId:beforeCheck.reviewId,status:beforeCheck.checks.status},
    checks:passed.report,checkAuditSequence:passed.sequence,afterCheckReviewId:afterCheck.reviewId,staleCommit:stale,
    commit:committed.commit,checksId:committed.checksId,diffSha256:committed.diffSha256,
    reviewAndCommitDiffByteForByteEqual:true,sourceWithRuntimeThrowParsed:true,originalAfterCodex:good.originalAfterCodex},
  failed:{sessionId:bad.id,checks:failed.report,checkAuditSequence:failed.sequence,reviewId:reviewFailed.reviewId,
    refusedCommit:refused,acceptedCommitAbsent:true,originalAfterCodex:bad.originalAfterCodex},
  checkAudit:{matchedActionIds:true,noRawSourceOrParserDiagnostics:true},
  original:{before:original,afterSuccess,afterFailure,indexByteForBytePreserved:true}
},null,2));

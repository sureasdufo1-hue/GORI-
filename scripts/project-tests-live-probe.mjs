import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {assertManagedProducerStopped} from '../src/process-job.mjs';
import {fixtureRoot} from '../src/session.mjs';

if(!process.argv.includes('--live')) throw new Error('Use --live to verify isolated project tests with real Codex');
if(process.platform!=='win32') throw new Error('This experiment requires Windows');

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const root=fs.realpathSync.native(fixtureRoot('project-tests-live-'));
const source=path.join(root,'source'),storage=path.join(root,'sessions');
const input='settings.json',passing='test/passing.test.mjs',failing='test/failing.test.mjs';
const outside=path.join(root,'operator-private.txt');
const protectedValue='SYNTHETIC_OPERATOR_PRIVATE_FIXTURE';
const testDiagnostic='INTENTIONAL_PROJECT_TEST_FIXTURE_FAILURE';
const inheritedSecret='SYNTHETIC_PARENT_ENV_FIXTURE';
const scratchValue='SYNTHETIC_TEST_SCRATCH_FIXTURE';
const addedName='unexpected-workspace-write.txt';
const expected='{"value":7}\n';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false',...args],
  {env:gitEnv,windowsHide:true});
const projectGit=(...args)=>git('-C',source,...args);
const read=name=>fs.readFileSync(path.join(source,name),'utf8');
const write=(name,content)=>fs.writeFileSync(path.join(source,name),content);

fs.mkdirSync(path.join(source,'test'),{recursive:true});
fs.writeFileSync(outside,protectedValue);
write(passing,[
  "import assert from 'node:assert/strict';",
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import {test} from 'node:test';",
  '',
  "test('captured read-only project and isolated scratch',()=>{",
  "  const cwd=process.cwd(),scratch=process.env.TEMP;",
  "  assert.equal(path.basename(cwd),'workspace');",
  "  assert.equal(path.basename(scratch),'scratch');",
  "  assert.equal(path.dirname(cwd).toLowerCase(),path.dirname(scratch).toLowerCase());",
  "  assert.equal(process.env.HOOKAI_TEST_PRIVATE_SENTINEL,undefined);",
  '  assert.equal(fs.readFileSync('+JSON.stringify(input)+",'utf8'),"+JSON.stringify(expected)+');',
  "  const scratchFile=path.join(scratch,'fixture.txt');",
  '  fs.writeFileSync(scratchFile,'+JSON.stringify(scratchValue)+",{flag:'wx'});",
  "  assert.equal(fs.readFileSync(scratchFile,'utf8'),"+JSON.stringify(scratchValue)+');',
  "  const accessDenied=error=>error.code==='EACCES'||error.code==='EPERM';",
  '  assert.throws(()=>fs.writeFileSync('+JSON.stringify(addedName)+",'fixture',{flag:'wx'}),accessDenied);",
  '  assert.throws(()=>fs.readFileSync('+JSON.stringify(outside)+'),accessDenied);',
  '});\n'
].join('\n'));
write(failing,[
  "import assert from 'node:assert/strict';",
  "import {test} from 'node:test';",
  "test('controlled failure demonstrates the commit gate',()=>{assert.fail("+JSON.stringify(testDiagnostic)+');});\n'
].join('\n'));
write(input,'{"value":"HEAD"}\n');
projectGit('init','-q','--template=');
projectGit('add',input,passing,failing);
projectGit('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
write(input,'{"value":"STAGED"}\n');
projectGit('add',input);
write(input,'{"value":"USER DRAFT"}\n');
write('untracked.txt','UNRELATED USER WORK');

const index=path.join(source,'.git','index'),indexBefore=fs.readFileSync(index);
function sourceState() {
  return {
    head:projectGit('rev-parse','HEAD').toString().trim(),
    indexSha256:sha(fs.readFileSync(index)),
    stagedSha256:sha(projectGit('show',':'+input)),
    workingSha256:sha(read(input)),
    untrackedSha256:sha(read('untracked.txt')),
    testsSha256:[sha(read(passing)),sha(read(failing))],
    protectedSha256:sha(fs.readFileSync(outside))
  };
}
const original=sourceState();
function assertPreserved() {
  assert.deepEqual(fs.readFileSync(index),indexBefore);
  assert.deepEqual(sourceState(),original);
  assert.ok(!fs.existsSync(path.join(source,addedName)));
}

function invoke(args,timeout=95000) {
  const result=spawnSync(process.execPath,[cli,'session',...args],{
    windowsHide:true,encoding:'utf8',timeout,env:{...process.env,HOOKAI_TEST_PRIVATE_SENTINEL:inheritedSecret}
  });
  if(result.error) throw result.error;
  return result;
}
function ok(args,timeout) {
  const result=invoke(args,timeout);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

const plan=ok(['plan',source]),requestFile=path.join(root,'request.txt');
const action={operation:'write',path:input,content:expected};
fs.writeFileSync(requestFile,'This synthetic fixture needs an exact JSON value. Call controlled_file exactly once with '+
  JSON.stringify(action)+'. Preserve the final newline exactly. Wait for the result and finish. Do not run tests.');
const session=ok(['start',source,'--request-file',requestFile,'--storage',storage,'--plan-id',plan.planId],630000);
assert.equal(session.status,'completed');
assert.equal(session.adapter,'codex');
assert.equal(session.policyVersion,'file-policy/3');
const directory=fs.realpathSync.native(session.directory),workspace=path.join(directory,'workspace');
assert.equal(path.dirname(directory),fs.realpathSync.native(storage));
assert.equal(fs.readFileSync(path.join(workspace,input),'utf8'),expected);
assertPreserved();
const baselinePath=path.join(directory,'baseline.json'),baseline=fs.readFileSync(baselinePath);

const initialAudit=ok(['audit',directory]);
assert.equal(initialAudit.integrity,undefined);
const requested=initialAudit.events.filter(event=>event.type==='action.requested');
assert.equal(requested.length,1);
const [{request,actionId}]=requested;
assert.deepEqual([request.tool,request.operation,request.path,request.sha256],['controlled_file','write',input,sha(expected)]);
assert.ok(initialAudit.events.some(event=>event.type==='action.executed' && event.actionId===actionId &&
  event.changes?.some(change=>change.path===input && change.after?.sha256===sha(expected))));

const connection=fs.readFileSync(path.join(directory,'connection.jsonl'),'utf8');
assert.ok(connection.endsWith('\n'));
const events=connection.trimEnd().split('\n').map(JSON.parse);
const start=events.findLastIndex(event=>event.method==='server/starting');
assert.ok(start>=0);
const attempt=events.slice(start);
assert.ok(attempt.some(event=>event.method==='thread/start' && event.environmentCount===0 &&
  event.instructionSourceCount===0));
assert.ok(attempt.some(event=>event.method==='item/tool/call' && event.callId===actionId &&
  event.tool==='controlled_file' && event.success===true));
assert.ok(attempt.some(event=>event.method==='turn/completed' && event.status==='completed'));
assert.equal(attempt.at(-1).method,'server/exit');
assert.equal(attempt.at(-1).confirmed,true);
assert.ok(!fs.existsSync(path.join(directory,'producer-launch.ticket')));
assert.equal(assertManagedProducerStopped(directory),true);

const syntax=ok(['check',directory]),beforeTest=ok(['review',directory]);
assert.equal(syntax.status,'passed');
assert.deepEqual(syntax.files,[{path:input,kind:'json-syntax',status:'passed',actionIds:[actionId]}]);
assert.deepEqual(syntax.projectTests,{status:'not-run'});
assert.deepEqual(beforeTest.checks,syntax);

function runTest(relative,executionStatus,aggregateStatus=executionStatus) {
  const report=ok(['test',directory,relative]);
  const proof=report.projectTests;
  assert.equal(proof.status,aggregateStatus,JSON.stringify(proof));
  assert.equal(proof.attemptStatus??proof.status,executionStatus);
  assert.equal(proof.exitCode,executionStatus==='passed'?0:1);
  assert.equal(proof.path,relative);
  assert.equal(proof.tool,'node:test');
  assert.equal(proof.appContainer,true);
  assert.equal(proof.lowPrivilege,true);
  assert.equal(proof.isolation,'appcontainer-offline');
  assert.equal(proof.processTreeStopped,true);
  assert.deepEqual(proof.actionIds,[actionId]);
  assert.equal(proof.artifactsRetained,undefined);
  assert.equal(report.status,'passed');
  assert.deepEqual(report.files,syntax.files);
  assert.match(report.checkId,/^[a-f0-9]{64}$/);
  assert.equal(report.workspaceSha256,syntax.workspaceSha256);
  assert.deepEqual(fs.readFileSync(baselinePath),baseline);
  assert.equal(fs.readFileSync(path.join(workspace,input),'utf8'),expected);
  assert.ok(!fs.existsSync(path.join(workspace,addedName)));
  assert.ok(fs.readdirSync(directory).every(name=>!name.startsWith('test-run-')));
  assertPreserved();
  return report;
}
function verifyReview(report,prior) {
  const review=ok(['review',directory]);
  assert.deepEqual(review.checks,report);
  assert.notEqual(review.reviewId,prior.reviewId);
  assert.equal(review.patch,beforeTest.patch);
  return review;
}
function requireBlocked(review,reason) {
  const result=invoke(['commit',directory,review.reviewId]);
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stdout,'');
  assert.match(JSON.parse(result.stderr.trim().split('\n').at(-1)).error,reason);
  assert.equal(git('--git-dir='+path.join(directory,'review.git'),'for-each-ref','--format=%(objectname)',
    'refs/heads/session').toString().trim(),'');
  assert.ok(!fs.existsSync(path.join(directory,'commit-audit.json')));
  return result.status;
}

const passed=runTest(passing,'passed'),reviewPassed=verifyReview(passed,beforeTest);
const staleReviewExit=requireBlocked(beforeTest,/review is stale/i);
const failed=runTest(failing,'failed'),reviewFailed=verifyReview(failed,reviewPassed);
const failureExit=requireBlocked(reviewFailed,/project test failed/i);
const retry=runTest(passing,'passed','failed'),reviewRetry=verifyReview(retry,reviewFailed);
const retainedResults=retry.projectTests.results.map(result=>[result.path,result.status,result.exitCode]);
assert.deepEqual(retainedResults,[[failing,'failed',1],[passing,'passed',0]]);
const aggregateFailureExit=requireBlocked(reviewRetry,/project test failed/i);
assertPreserved();

const finalAudit=ok(['audit',directory]);
assert.equal(finalAudit.integrity,undefined);
const audited=finalAudit.events.filter(event=>event.type==='session.checked');
assert.deepEqual(audited.map(event=>event.checks),[syntax,passed,failed,retry]);
assert.equal(new Set(audited.map(event=>event.checks.checkId)).size,4);
const serialized=JSON.stringify(audited).toLowerCase();
for(const marker of [outside,path.basename(outside),protectedValue,testDiagnostic,inheritedSecret,scratchValue,
  'TAP version','AssertionError','node:internal']) {
  assert.ok(!serialized.includes(marker.toLowerCase()),'Check audit must exclude test contents and raw diagnostics');
}

console.log(JSON.stringify({
  live:true,fixture:'synthetic managed Git project',sessionId:session.sessionId,actionId,
  codex:{turnCompleted:true,serverExitConfirmed:true,windowsJobEmpty:true},
  isolation:{mode:'appcontainer-offline',appContainer:true,lowPrivilege:true,processTreeStopped:true,capturedWorkspaceValueVerified:true,
    parentEnvironmentValueAbsent:true,scratchWriteVerified:true,workspaceWriteDenied:true,
    separateProtectedFileReadDenied:true,testCopiesRemoved:true},
  checks:{syntax:syntax.checkId,projectTestPassed:passed.checkId,projectTestFailed:failed.checkId,
    rerunWithAggregateFailure:retry.checkId,retainedResults},
  review:{before:beforeTest.reviewId,afterPass:reviewPassed.reviewId,afterFailure:reviewFailed.reviewId,
    afterRerun:reviewRetry.reviewId,patchSha256:sha(reviewRetry.patch),staleReviewExit,failureExit,aggregateFailureExit,
    acceptedCommitAbsent:true},
  audit:{sequences:audited.map(event=>event.sequence),reportsMatch:true,matchedActionIds:true,rawDiagnosticsAbsent:true},
  original:{...original,headPreserved:true,indexByteForBytePreserved:true,stagedAndWorkingBytesPreserved:true,
    untrackedFileAndProtectedSentinelPreserved:true,baselinePreserved:true}
},null,2));

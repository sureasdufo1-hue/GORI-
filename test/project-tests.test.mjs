import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const windows={skip:process.platform!=='win32'};
function fixture(t,code='true') {
  const root=fixtureRoot('project-test-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
  fs.mkdirSync(path.join(source,'test'),{recursive:true});
  const input=path.join(source,'a.json'),testFile=path.join(source,'test','fixture.test.mjs');
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{windowsHide:true});
  fs.writeFileSync(input,'{"state":"HEAD"}');
  fs.writeFileSync(testFile,'import {test} from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";\n'+
    'test("fixture project assertion",()=>{assert.equal(process.env.HOOKAI_TEST_PRIVATE_SENTINEL,undefined); '+
    'assert.equal(fs.readFileSync("a.json","utf8"),\'{"state":"AI"}\'); assert.ok('+code+',"PROJECT_TEST_DIAGNOSTIC_PRIVATE");});\n');
  fs.writeFileSync(path.join(source,'test','other.test.mjs'),'import {test} from "node:test"; test("second sample",()=>{});\n');
  git('init','-q','--template=');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  fs.writeFileSync(input,'{"state":"STAGED"}');git('add','a.json');
  fs.writeFileSync(input,'{"state":"DRAFT"}');fs.writeFileSync(path.join(source,'untracked.txt'),'USER WORK');
  const head=git('rev-parse','HEAD'),index=fs.readFileSync(path.join(source,'.git','index'));
  const session=createSession(source,storage);
  session.execute('owned-action',{operation:'write',path:'a.json',content:'{"state":"AI"}'});
  const baseline=fs.readFileSync(session.baselinePath);
  t.after(()=>{
    assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.deepEqual(fs.readFileSync(path.join(source,'.git','index')),index);
    assert.deepEqual(fs.readFileSync(session.baselinePath),baseline);
    assert.equal(fs.readFileSync(input,'utf8'),'{"state":"DRAFT"}');
    assert.equal(fs.readFileSync(path.join(source,'untracked.txt'),'utf8'),'USER WORK');
    assert.equal(path.dirname(root),fs.realpathSync.native(path.dirname(root)));
    assert.match(path.basename(root),/^project-test-/);
    // On isolation failure keep native setup evidence and do not remove a run with uncertain lifetime.
    if(!fs.readdirSync(session.directory).some(name=>name.startsWith('test-run-'))) fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',args[0],session.directory,...args.slice(1)],{
    windowsHide:true,encoding:'utf8',timeout:95000,env:{...process.env,HOOKAI_TEST_PRIVATE_SENTINEL:'must not reach child'}});
  const ok=(...args)=>{const result=invoke(...args);assert.equal(result.status,0,result.stderr||result.error?.message);return JSON.parse(result.stdout);};
  return {session,invoke,ok};
}

test('project test accepts only a literal supported file captured inside the session',windows,t=>{
  const {invoke,ok}=fixture(t);
  for(const name of ['../fixture.test.mjs','test/missing.test.mjs','a.json']) {
    const result=invoke('test',name);
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/project test file/i);
  }
  assert.ok(ok('audit').events.every(event=>event.type!=='session.checked'));
});

test('isolated Node project test is audited and binds review without replacing syntax evidence',windows,t=>{
  const {invoke,ok}=fixture(t),syntax=ok('check'),prior=ok('review');
  assert.equal(syntax.status,'passed');
  const report=ok('test','test/fixture.test.mjs');
  assert.equal(report.status,'passed');
  assert.deepEqual(report.files,syntax.files);
  assert.equal(report.projectTests.status,'passed',JSON.stringify(report.projectTests));
  assert.equal(report.projectTests.path,'test/fixture.test.mjs');
  assert.deepEqual(report.projectTests.actionIds,['owned-action']);
  assert.equal(report.projectTests.exitCode,0);
  assert.ok(report.projectTests.processTreeStopped);
  assert.equal(report.projectTests.profileRemoved,true);
  assert.equal(report.projectTests.isolation,'appcontainer-offline');
  assert.equal(invoke('commit',prior.reviewId).status,1);
  const review=ok('review');assert.deepEqual(review.checks,report);
  assert.equal(ok('commit',review.reviewId).checksId,report.checkId);
});

test('a failed isolated project test blocks acceptance and omits project diagnostics',windows,t=>{
  const {invoke,ok}=fixture(t,'false');
  const report=ok('test','test/fixture.test.mjs');
  assert.equal(report.status,'not-run');
  assert.equal(report.projectTests.status,'failed',JSON.stringify(report.projectTests));
  assert.equal(report.projectTests.exitCode,1);
  const evidence=ok('audit').events.findLast(event=>event.type==='session.checked');
  assert.deepEqual(evidence.checks,report);
  assert.ok(!JSON.stringify(evidence).includes('PROJECT_TEST_DIAGNOSTIC_PRIVATE'));
  const rejected=invoke('commit',ok('review').reviewId);
  assert.equal(rejected.status,1);
  assert.match(rejected.stderr,/project test.*failed/i);
  const other=ok('test','test/other.test.mjs');
  assert.equal(other.projectTests.status,'failed');
  assert.deepEqual(other.projectTests.results.map(result=>[result.path,result.status]),[
    ['test/fixture.test.mjs','failed'],['test/other.test.mjs','passed']]);
  const syntax=ok('check');assert.equal(syntax.projectTests.status,'failed');
  assert.match(invoke('commit',ok('review').reviewId).stderr,/project test.*failed/i);
});

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot,snapshot} from '../src/session.mjs';
import {listApprovals} from '../src/approval-store.mjs';
import {readSessionAudit} from '../src/audit-log.mjs';

if(!process.argv.includes('--live')) throw new Error('Use --live to run this genuine Codex approved-rename experiment');
if(process.platform!=='win32') throw new Error('This experiment requires Windows managed Codex sessions');

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const root=fixtureRoot('rename-live-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
const from='src/move.txt',to='dest/moved.txt';
for(const folder of ['src','dest']) fs.mkdirSync(path.join(source,folder),{recursive:true});
const file=name=>path.join(source,name);
const write=(name,value)=>fs.writeFileSync(file(name),value);
const read=name=>fs.existsSync(file(name))?fs.readFileSync(file(name),'utf8'):null;
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{windowsHide:true});
write(from,'HEAD MOVE');write('unrelated.txt','HEAD UNRELATED');
git('init','-q','--template=');git('add',from,'unrelated.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
write(from,'STAGED MOVE');write('unrelated.txt','STAGED UNRELATED');git('add',from,'unrelated.txt');
write(from,'USER MOVE DRAFT');write('unrelated.txt','USER UNRELATED DRAFT');write('untracked.txt','UNTRACKED USER WORK');
const original=()=>({head:git('rev-parse','HEAD').toString().trim(),
  indexSha256:sha256(fs.readFileSync(file('.git/index'))),stagedMove:git('show',':'+from).toString(),
  stagedUnrelated:git('show',':unrelated.txt').toString(),
  from:read(from),to:read(to),unrelated:read('unrelated.txt'),untracked:read('untracked.txt')});
const indexBefore=fs.readFileSync(file('.git/index')),before=original();
const originalFiles=snapshot(source,true);

function invoke(...args) {
  const result=spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8',timeout:40000});
  assert.equal(result.error,undefined,result.error?.message);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

function connection(directory,actionId) {
  const text=fs.readFileSync(path.join(directory,'connection.jsonl'),'utf8');
  assert.ok(text.endsWith('\n'),'Connection records must be complete');
  const all=text.split('\n').filter(Boolean).map(JSON.parse);
  const last=all.findLastIndex(event=>event.method==='server/starting');
  assert.ok(last>=0);
  const final=all.slice(last);
  assert.ok(final.some(event=>event.method==='thread/start'),'A genuine managed Codex thread is required');
  assert.ok(final.some(event=>event.method==='item/tool/call' && event.tool==='controlled_rename' &&
    event.callId===actionId && event.success===true));
  assert.ok(final.some(event=>event.method==='turn/completed' && event.status==='completed'));
  assert.ok(final.some(event=>event.method==='server/exit' && event.confirmed===true));
  return final;
}

async function approvedMove(label,moveFrom,moveTo,expectedSourceState) {
  const requestFile=path.join(root,label+'-request.txt');
  fs.writeFileSync(requestFile,'Call controlled_rename exactly once with path '+moveFrom+' and destination '+moveTo+
    '. Wait for its approval and result. Do not use controlled_file or make any other changes. Finish after the rename result.');
  const manager=spawn(process.execPath,[cli,'session','start',source,'--request-file',requestFile,'--storage',storage],{
    windowsHide:true,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',directory;
  manager.stdout.on('data',bytes=>stdout+=bytes);manager.stderr.on('data',bytes=>stderr+=bytes);
  const finished=new Promise((resolve,reject)=>{
    manager.once('error',reject);manager.once('close',code=>resolve({code,stdout,stderr}));
  });
  const deadline=Date.now()+600000;
  async function waitFor(predicate,message) {
    for(;;) {
      const found=predicate();if(found) return found;
      assert.ok(manager.exitCode===null && manager.signalCode===null,message+'; manager exited: '+stderr.slice(-2000));
      assert.ok(Date.now()<deadline,message+'; timed out');await sleep(75);
    }
  }
  try {
    const created=await waitFor(()=>{
      for(const line of stderr.split('\n')) {
        let record;try { record=JSON.parse(line); } catch { continue; }
        if(record.event==='session.created') return record;
      }
    },'Managed session creation was not announced');
    directory=created.directory;
    const workspace=path.join(directory,'workspace');
    const baseline=JSON.parse(fs.readFileSync(path.join(directory,'baseline.json'),'utf8'));
    const old=fs.readFileSync(path.join(workspace,moveFrom));
    assert.ok(!fs.existsSync(path.join(workspace,moveTo)),'Fixture destination must be absent');
    const approval=await waitFor(()=>listApprovals(directory).approvals.find(record=>record.status==='pending' &&
      record.request.tool==='controlled_rename' && record.request.path===moveFrom && record.request.destination===moveTo),
    'Codex did not reach the expected rename approval');
    assert.deepEqual(snapshot(workspace),baseline,'A rename awaiting approval must leave both paths and all workspace files unchanged');
    assert.deepEqual(original(),expectedSourceState);
    const waitingAudit=readSessionAudit(directory);
    assert.equal(waitingAudit.tail,null);
    const required=waitingAudit.events.find(event=>event.type==='action.approval_required' &&
      event.actionId===approval.actionId && event.approvalId===approval.approvalId);
    assert.ok(required);
    assert.deepEqual(required.policy,{version:'file-policy/3',rule:'approval.workspace-rename'});
    assert.ok(!waitingAudit.events.some(event=>event.type==='action.executed' && event.actionId===approval.actionId));
    const approved=invoke('approve',directory,approval.approvalId);
    assert.equal(approved.status,'approved');
    assert.equal(approved.decision,'approve');
    const completed=await finished;
    assert.equal(completed.code,0,completed.stderr);
    const status=JSON.parse(completed.stdout);
    assert.equal(status.status,'completed');
    assert.ok(!fs.existsSync(path.join(workspace,moveFrom)));
    assert.deepEqual(fs.readFileSync(path.join(workspace,moveTo)),old);
    assert.deepEqual(original(),expectedSourceState);
    const audit=readSessionAudit(directory);
    assert.equal(audit.tail,null);
    const requests=audit.events.filter(event=>event.type==='action.requested');
    assert.equal(requests.length,1,'The task must produce one controlled rename');
    assert.equal(requests[0].actionId,approval.actionId);
    assert.deepEqual(requests[0].request,{tool:'controlled_rename',operation:'rename',path:moveFrom,destination:moveTo});
    const executed=audit.events.filter(event=>event.type==='action.executed');
    assert.equal(executed.length,1);
    assert.ok(audit.events.some(event=>event.type==='action.approval_decided' && event.actionId===approval.actionId &&
      event.approvalId===approval.approvalId && event.outcome==='approved'));
    assert.ok(audit.events.some(event=>event.type==='action.allowed' && event.actionId===approval.actionId &&
      event.approvalId===approval.approvalId && event.policy.rule==='approval.workspace-rename'));
    assert.deepEqual(executed[0].move,{from:moveFrom,to:moveTo,sha256:sha256(old)});
    const changes=executed[0].changes;
    assert.equal(changes.length,2);
    assert.deepEqual(changes.map(change=>change.path).sort(),[moveFrom,moveTo].sort());
    const removed=changes.find(change=>change.path===moveFrom),added=changes.find(change=>change.path===moveTo);
    assert.equal(removed.kind,'deleted');assert.equal(removed.before.sha256,sha256(old));assert.equal(removed.after,null);
    assert.equal(added.kind,'added');assert.equal(added.before,null);assert.equal(added.after.sha256,sha256(old));
    const expected=baseline.filter(entry=>entry.path!==moveFrom).concat({path:moveTo,type:'file',content:old.toString('base64')});
    const ordered=entries=>entries.toSorted((a,b)=>a.path.localeCompare(b.path));
    assert.deepEqual(ordered(snapshot(workspace)),ordered(expected));
    const outcome=invoke('approvals',directory).approvals.find(record=>record.approvalId===approval.approvalId);
    assert.equal(outcome.status,'executed');assert.equal(outcome.decision,'approve');assert.ok(outcome.consumedAt);
    return {directory,sessionId:status.sessionId,baseline,approval,approved,outcome,executed:executed[0],
      connection:connection(directory,approval.actionId)};
  } finally {
    if(manager.exitCode===null && manager.signalCode===null) {
      try { if(directory) invoke('stop',directory); }
      finally { if(manager.exitCode===null && manager.signalCode===null) manager.kill('SIGKILL'); }
    }
    await finished;
  }
}

const first=await approvedMove('apply',from,to,before);
const review=invoke('review',first.directory);
assert.match(review.patch,/src\/move\.txt/);assert.match(review.patch,/dest\/moved\.txt/);
const committed=invoke('commit',first.directory,review.reviewId);
const internalPatch=execFileSync('git',['--git-dir='+path.join(first.directory,'review.git'),
  'diff','--binary','--full-index','--no-color','--no-ext-diff','--no-textconv','--no-renames',committed.parent,committed.commit,'--'],{windowsHide:true});
assert.equal(internalPatch.toString('utf8'),review.patch,'The accepted commit diff must exactly match the reviewed diff');
assert.deepEqual(original(),before);
const applied=invoke('apply',first.directory,committed.commit);
assert.deepEqual(applied.paths.toSorted(),[from,to].sort());
const afterApply=original();
assert.deepEqual(afterApply,{...before,from:null,to:'USER MOVE DRAFT'});
assert.deepEqual(fs.readFileSync(file('.git/index')),indexBefore);
const expectedSource=originalFiles.filter(entry=>entry.path!==from).concat({path:to,type:'file',content:Buffer.from('USER MOVE DRAFT').toString('base64')});
const ordered=entries=>entries.toSorted((a,b)=>a.path.localeCompare(b.path));
assert.deepEqual(ordered(snapshot(source,true)),ordered(expectedSource));

const second=await approvedMove('restore',to,from,afterApply);
const restored=invoke('restore',second.directory);
assert.equal(restored.status,'restored');
assert.deepEqual(snapshot(path.join(second.directory,'workspace')),second.baseline);
assert.deepEqual(original(),afterApply);
assert.deepEqual(fs.readFileSync(file('.git/index')),indexBefore);
console.log(JSON.stringify({live:true,root,source,before,
  first:{...first,baseline:undefined},reviewId:review.reviewId,reviewDiffSha256:sha256(review.patch),
  committed,applied,afterApply,second:{...second,baseline:undefined},restored,
  originalIndexBytesPreserved:true,reviewAndCommitDiffMatch:true,secondWorkspaceMatchesBaseline:true,after:original()},null,2));

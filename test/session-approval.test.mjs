import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {reviewOrCommit} from '../src/review.mjs';

const action={operation:'delete',path:'draft.txt',content:''};

function fixture(t) {
  const root=fixtureRoot('approval-policy-');
  const source=path.join(root,'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,action.path),'user draft');
  const session=createSession(source,path.join(root,'sessions'),{policyVersion:'file-policy/2'});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  return {session,source,target:path.join(session.workspace,action.path)};
}

async function pending(session) {
  const {listApprovals}=await import('../src/approval-store.mjs');
  for(let attempt=0;attempt<80;attempt++){
    const item=listApprovals(session.directory).approvals.find(entry=>entry.status==='pending');
    if(item) return item;
    await delay(25);
  }
  assert.fail('No pending approval');
}

test('managed deletion waits for approval, executes once and can be reviewed',{skip:process.platform!=='win32'},async t=>{
  const {session,source,target}=fixture(t);
  assert.throws(()=>session.execute('sync',action),/approval/i);
  const run=session.executeAsync('delete',action);
  const approval=await pending(session);
  assert.equal(fs.readFileSync(target,'utf8'),'user draft');
  assert.equal(approval.request.path,action.path);
  assert.match(approval.workspaceHash,/^[a-f0-9]{64}$/);
  const {decideApproval}=await import('../src/approval-store.mjs');
  decideApproval(session.directory,approval.approvalId,'approve');
  assert.equal((await run).status,'executed');
  assert.equal(fs.existsSync(target),false);
  assert.equal(fs.readFileSync(path.join(source,action.path),'utf8'),'user draft');
  fs.writeFileSync(target,'later user work');
  assert.equal((await session.executeAsync('delete',action)).status,'executed');
  assert.equal(fs.readFileSync(target,'utf8'),'later user work');
  fs.unlinkSync(target);
  const audit=fs.readFileSync(session.auditPath,'utf8').trimEnd().split('\n').map(JSON.parse);
  const approvedAudit=fs.readFileSync(session.auditPath,'utf8');
  fs.writeFileSync(session.auditPath,audit.filter(e=>e.type!=='action.approval_decided')
    .map((e,index)=>JSON.stringify({...e,sequence:index+1})).join('\n')+'\n');
  assert.throws(()=>reviewOrCommit(session.directory),/approval/i);
  fs.writeFileSync(session.auditPath,approvedAudit);
  assert.match(reviewOrCommit(session.directory).patch.toString(),/deleted file mode/);
  assert.deepEqual(audit.filter(e=>e.actionId==='delete').map(e=>e.type),
    ['action.requested','action.approval_required','action.approval_decided','action.allowed','action.executed']);
});

for(const scenario of ['stale','replaced','cancelled','denied','expired']){
  test('managed deletion preserves the target when approval is '+scenario,async t=>{
    const {session,target}=fixture(t),controller=new AbortController();
    const result=session.executeAsync('delete',action,{signal:controller.signal});
    const approval=await pending(session);
    const {decideApproval,listApprovals}=await import('../src/approval-store.mjs');
    if(scenario==='stale') fs.writeFileSync(target,'later edit');
    if(scenario==='replaced'){
      const replacement=target+'.new';
      fs.writeFileSync(replacement,'user draft');
      fs.renameSync(replacement,target);
    }
    if(scenario==='cancelled') controller.abort();
    if(!['cancelled','expired'].includes(scenario)) decideApproval(session.directory,approval.approvalId,scenario==='denied'?'deny':'approve');
    const now=Date.now;
    let settled;
    try {
      if(scenario==='expired') Date.now=()=>Date.parse(approval.expiresAt)+1;
      settled=await result;
    } finally { Date.now=now; }
    assert.equal(settled.status,'denied');
    assert.equal(fs.readFileSync(target,'utf8'),scenario==='stale'?'later edit':'user draft');
    assert.equal(listApprovals(session.directory).approvals[0].outcome,scenario==='replaced'?'stale':scenario);
    assert.doesNotMatch(fs.readFileSync(session.auditPath,'utf8'),/"type":"action.executed"/);
  });
}

test('tampered baseline after deletion approval was displayed prevents execution',async t=>{
  const {session,target}=fixture(t);
  const result=assert.rejects(session.executeAsync('delete',action),/baseline integrity/i);
  const approval=await pending(session);
  const {decideApproval,listApprovals}=await import('../src/approval-store.mjs');
  fs.writeFileSync(session.baselinePath,'[]');
  decideApproval(session.directory,approval.approvalId,'approve');
  await result;
  assert.equal(fs.readFileSync(target,'utf8'),'user draft');
  assert.equal(session.status,'blocked');
  assert.equal(listApprovals(session.directory).approvals[0].outcome,'failed');
});

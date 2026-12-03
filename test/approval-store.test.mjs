import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
function fixture(t,{minimumLockPathLength=0}={}) {
  const root=fixtureRoot('approval-store-'),source=path.join(root,'source');
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,'a.txt'),'user');
  const storage=path.join(root,'sessions');
  const lockPathLength=path.join(storage,'0'.repeat(36),'approval-lock.sqlite').length;
  const padding=minimumLockPathLength-lockPathLength;
  const session=createSession(source,padding>0?path.join(storage,'x'.repeat(Math.max(1,padding-1))):storage);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}));
  const record={sessionId:session.id,actionId:'call-1',approvalId:randomUUID(),workspaceHash:'a'.repeat(64),requestHash:'b'.repeat(64),
    expiresAt:new Date(Date.now()+60000).toISOString(),
    request:{tool:'controlled_file',operation:'delete',path:'src/a.txt',preview:'password=private',content:'RAW_PRIVATE'}};
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8'});
  return {session,record,invoke};
}

test('Windows approvals work when the SQLite journal crosses the legacy path limit',{skip:process.platform!=='win32'},async t=>{
  const store=await import('../src/approval-store.mjs');
  const {session,record,invoke}=fixture(t,{minimumLockPathLength:255});
  const directory=session.directory;
  assert.ok(path.join(directory,'approval-lock.sqlite-journal').length>=260);
  assert.equal(store.requestApproval(directory,record).status,'pending');
  const listed=invoke('approvals',directory);
  assert.equal(listed.status,0,listed.stderr);
  assert.equal(JSON.parse(listed.stdout).approvals[0].approvalId,record.approvalId);
  const denied=invoke('deny',directory,record.approvalId);
  assert.equal(denied.status,0,denied.stderr);
  assert.equal(store.readDecision(directory,record.approvalId).status,'denied');
});

test('approval decisions are request bound, first choice wins, and completed work allows the next request',async t=>{
  const store=await import('../src/approval-store.mjs');
  const {session,record,invoke}=fixture(t),dir=session.directory;
  assert.equal(store.requestApproval(dir,record).status,'pending');
  assert.equal(store.requestApproval(dir,record).approvalId,record.approvalId);
  assert.throws(()=>store.requestApproval(dir,{...record,approvalId:randomUUID()}),/pending/i);
  const list=invoke('approvals',dir);assert.equal(list.status,0,list.stderr);
  const shown=JSON.parse(list.stdout);assert.equal(shown.sessionId,session.id);
  assert.equal(shown.approvals[0].request.preview,'[redacted]');
  assert.ok(!list.stdout.includes('RAW_PRIVATE'));assert.ok(!list.stdout.includes('password=private'));
  assert.throws(()=>store.readDecision(dir,'../outside'),/approval.*ID/i);
  const approved=invoke('approve',dir,record.approvalId);assert.equal(approved.status,0,approved.stderr);
  assert.equal(store.readDecision(dir,record.approvalId).status,'approved');
  const denied=invoke('deny',dir,record.approvalId);assert.equal(denied.status,1);
  assert.match(denied.stderr,/decision|choice|already/i);
  assert.equal(store.readDecision(dir,record.approvalId).status,'approved');
  assert.throws(()=>store.requestApproval(dir,{...record,workspaceHash:'b'.repeat(64)}),/changed|different|bound/i);
  store.consumeApproval(dir,record.approvalId,{workspaceHash:record.workspaceHash,requestHash:record.requestHash});
  const completed=store.finishApproval(dir,record.approvalId,'executed');
  assert.equal(completed.status,'executed');assert.equal(completed.decision,'approve');
  const next={...record,actionId:'call-2',approvalId:randomUUID()};
  assert.equal(store.requestApproval(dir,next).status,'pending');
  assert.equal(store.readDecision(dir,record.approvalId).status,'executed');
  assert.equal(fs.readFileSync(path.join(session.workspace,'a.txt'),'utf8'),'user');
});

test('expired and stopped requests cannot be approved or reused for execution',async t=>{
  const store=await import('../src/approval-store.mjs');
  const {session,record,invoke}=fixture(t),dir=session.directory;
  const expired={...record,expiresAt:new Date(Date.now()-1000).toISOString()};
  assert.equal(store.requestApproval(dir,expired).status,'expired');
  assert.equal(invoke('approve',dir,expired.approvalId).status,1);
  assert.throws(()=>store.finishApproval(dir,expired.approvalId,'executed'),/approved|expired/i);
  store.finishApproval(dir,expired.approvalId,'expired');
  const pending={...record,actionId:'call-next',approvalId:randomUUID()};
  store.requestApproval(dir,pending);
  fs.writeFileSync(path.join(dir,'stop-request.json'),'{}');
  assert.equal(invoke('approve',dir,pending.approvalId).status,1);
  const stopped=store.finishApproval(dir,pending.approvalId,'cancelled');
  assert.equal(stopped.status,'cancelled');
  assert.equal(invoke('approve',dir,pending.approvalId).status,1);
  assert.throws(()=>store.finishApproval(dir,pending.approvalId,'executed'),/terminal|finished|already/i);
});

test('approval consumption is single-use, state-bound and permits factual completion after expiry',async t=>{
  const store=await import('../src/approval-store.mjs');
  const {session,record}=fixture(t),dir=session.directory;
  store.requestApproval(dir,record);store.decideApproval(dir,record.approvalId,'approve');
  assert.throws(()=>store.consumeApproval(dir,record.approvalId,{workspaceHash:'c'.repeat(64),requestHash:record.requestHash}),/state|changed|bound/i);
  assert.equal(store.readDecision(dir,record.approvalId).status,'approved');
  const consumed=store.consumeApproval(dir,record.approvalId,{workspaceHash:record.workspaceHash,requestHash:record.requestHash});
  assert.equal(consumed.status,'consumed');assert.ok(consumed.consumedAt);
  assert.throws(()=>store.consumeApproval(dir,record.approvalId,{workspaceHash:record.workspaceHash,requestHash:record.requestHash}),/consumed|already/i);
  assert.throws(()=>store.decideApproval(dir,record.approvalId,'approve'),/consumed|already/i);
  const clock=Date.now;
  try {
    Date.now=()=>clock()+120000;
    assert.equal(store.finishApproval(dir,record.approvalId,'executed').outcome,'executed');
  }finally {Date.now=clock;}
});

test('simultaneous approval choices publish one irrevocable decision',async t=>{
  const store=await import('../src/approval-store.mjs');
  const {session,record}=fixture(t);store.requestApproval(session.directory,record);
  const choose=choice=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'session',choice,session.directory,record.approvalId],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',bytes=>stdout+=bytes);
    child.stderr.on('data',bytes=>stderr+=bytes);
    child.on('error',reject);child.on('close',status=>resolve({choice,status,stdout,stderr}));
  });
  const results=await Promise.all([choose('approve'),choose('deny')]);
  assert.deepEqual(results.map(result=>result.status).sort(),[0,1]);
  const winner=results.find(result=>result.status===0);
  const recordAfter=store.readDecision(session.directory,record.approvalId);
  assert.equal(recordAfter.decision,winner.choice);
  assert.equal(JSON.parse(winner.stdout).decision,winner.choice);
  assert.equal(fs.readFileSync(path.join(session.workspace,'a.txt'),'utf8'),'user');
});

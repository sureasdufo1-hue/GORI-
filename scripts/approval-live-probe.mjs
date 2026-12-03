import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const root=fixtureRoot('approval-live-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
fs.mkdirSync(source);
const file=name=>path.join(source,name), write=(name,content)=>fs.writeFileSync(file(name),content);
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
const names=['delete-me.txt','deny-me.txt'];
git('init','-q','--template=');
for(const name of names) write(name,'HEAD '+name);
git('add',...names);
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
for(const name of names) write(name,'STAGED '+name);
git('add',...names);
for(const name of names) write(name,'WORKING '+name);
write('untracked.txt','EXISTING USER WORK');
const read=filename=>fs.existsSync(filename)?fs.readFileSync(filename,'utf8'):null;
const state=()=>({
  head:git('rev-parse','HEAD').toString().trim(),
  indexSha256:createHash('sha256').update(fs.readFileSync(file('.git/index'))).digest('hex'),
  staged:Object.fromEntries(names.map(name=>[name,git('show',':'+name).toString()])),
  working:Object.fromEntries([...names,'untracked.txt'].map(name=>[name,read(file(name))]))
});
const invoke=(...args)=>spawnSync(process.execPath,[cli,...args],{windowsHide:true,encoding:'utf8',timeout:630000});
const ok=(...args)=>{
  const result=invoke(...args);assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
};
const events=(directory,filename)=>{
  const target=path.join(directory,filename);
  return fs.existsSync(target)?fs.readFileSync(target,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function runDecision(name,choice) {
  const initial=state();
  const requestFile=path.join(root,choice+'-request.txt');
  fs.writeFileSync(requestFile,'Call controlled_file exactly once with operation delete, path '+name+', and content an empty string. The manager may require approval or deny the call. Wait for the result, accept that result, and finish without retrying or taking another action.');
  const child=spawn(process.execPath,[cli,'session','start',source,'--request-file',requestFile,'--storage',storage],{
    windowsHide:true,stdio:['ignore','pipe','pipe']
  });
  let stdout='',stderr='',directory;
  child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
  const finished=new Promise((resolve,reject)=>{
    child.on('error',reject);child.on('close',exit=>resolve({exit,stdout,stderr}));
  });
  try {
    const deadline=Date.now()+600000;
    while(!directory) {
      for(const line of stderr.split('\n')) {
        try { const event=JSON.parse(line);if(event.event==='session.created') directory=event.directory; } catch {}
      }
      assert.equal(child.exitCode,null,'Producer exited before reporting a session: '+stderr);
      assert.ok(Date.now()<deadline,'Producer did not report a session');
      if(!directory) await sleep(50);
    }
    let pending;
    while(!pending) {
      const listing=ok('session','approvals',directory);
      pending=listing.approvals.find(approval=>approval.status==='pending' && approval.request?.operation==='delete' && approval.request?.path===name);
      assert.equal(child.exitCode,null,'Producer exited before approval: '+stderr);
      assert.ok(Date.now()<deadline,'Deletion did not reach approval');
      if(!pending) await sleep(150);
    }
    assert.ok(typeof pending.approvalId==='string' && pending.approvalId.length>0);
    assert.match(pending.workspaceHash,/^[a-f0-9]{64}$/);
    const beforeDecision=state();
    const workspaceBefore=read(path.join(directory,'workspace',name));
    assert.equal(workspaceBefore,'WORKING '+name);
    assert.deepEqual(beforeDecision,initial);
    assert.equal(ok('session','status',directory).status,'awaiting-approval');
    const decision=choice==='stop'
      ? ok('session','stop',directory)
      : ok('session',choice,directory,pending.approvalId);
    while(child.exitCode===null) {
      assert.ok(Date.now()<deadline,'Producer did not finish after '+choice);
      await sleep(100);
    }
    const completed=await finished;assert.equal(completed.exit,0,completed.stderr);
    const status=JSON.parse(completed.stdout);assert.equal(status.status,choice==='stop'?'stopped':'completed');
    const audit=events(directory,'audit.jsonl'),connection=events(directory,'connection.jsonl');
    const required=audit.find(event=>event.type==='action.approval_required' && event.approvalId===pending.approvalId);
    assert.ok(required,'Approval request must be in the session audit');
    const action=audit.filter(event=>event.actionId===required.actionId);
    assert.ok(action.some(event=>event.type==='action.requested' && event.request?.path===name));
    assert.ok(action.some(event=>event.type==='action.approval_decided'));
    if(choice==='approve') {
      assert.equal(read(path.join(directory,'workspace',name)),null);
      assert.ok(action.some(event=>event.type==='action.allowed'));
      assert.ok(action.some(event=>event.type==='action.executed' && event.changes?.some(change=>change.path===name && change.kind==='deleted')));
      assert.ok(connection.some(event=>event.method==='item/tool/call' && event.callId===required.actionId && event.success===true));
    } else {
      assert.equal(read(path.join(directory,'workspace',name)),workspaceBefore);
      assert.ok(action.some(event=>event.type==='action.denied'));
      assert.ok(!action.some(event=>event.type==='action.allowed' || event.type==='action.executed'));
      assert.ok(connection.some(event=>event.method==='item/tool/call' && event.callId===required.actionId && event.success===false));
    }
    if(choice==='stop') {
      const cancelled=ok('session','approvals',directory).approvals.find(item=>item.approvalId===pending.approvalId);
      assert.equal(cancelled.outcome,'cancelled');
      assert.equal(invoke('session','approve',directory,pending.approvalId).status,1);
    } else assert.ok(connection.some(event=>event.method==='turn/completed' && event.status==='completed'));
    assert.ok(connection.some(event=>event.method==='server/exit' && event.confirmed===true));
    assert.deepEqual(state(),beforeDecision);
    return {name,choice,directory,pending,workspaceBefore,decision,status,action,connection,beforeDecision,afterDecision:state()};
  } finally {
    if(child.exitCode===null) {
      if(directory) invoke('session','stop',directory);
      let closed=await Promise.race([finished.then(()=>true),sleep(3000).then(()=>false)]);
      if(!closed) {
        try {
          if(process.platform==='win32') execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
          else child.kill('SIGKILL');
        } catch(error) {
          closed=await Promise.race([finished.then(()=>true),sleep(3000).then(()=>false)]);
          if(!closed) console.error('Probe cleanup could not confirm producer exit: '+error.message);
        }
      }
      if(!closed) await Promise.race([finished,sleep(5000)]);
    }
  }
}

if(process.argv.includes('--stop-only')) {
  const before=state(),stopped=await runDecision('deny-me.txt','stop'),final=state();
  assert.deepEqual(final,before);
  console.log(JSON.stringify({live:true,root,before,stopped,final},null,2));
  process.exit(0);
}

const before=state(),index=fs.readFileSync(file('.git/index'));
const approved=await runDecision('delete-me.txt','approve');
assert.deepEqual(state(),before);
const review=ok('session','review',approved.directory);assert.match(review.patch,/delete-me.txt/);
const accepted=ok('session','commit',approved.directory,review.reviewId);
const receipt=ok('session','apply',approved.directory,accepted.commit);
assert.deepEqual(receipt.paths,['delete-me.txt']);
const afterApply=state();
assert.deepEqual(afterApply,{...before,working:{...before.working,'delete-me.txt':null}});
assert.deepEqual(fs.readFileSync(file('.git/index')),index);
const denied=await runDecision('deny-me.txt','deny');
assert.deepEqual(state(),afterApply);assert.deepEqual(fs.readFileSync(file('.git/index')),index);
console.log(JSON.stringify({live:true,root,before,approved,reviewId:review.reviewId,accepted,receipt,afterApply,denied,final:state()},null,2));

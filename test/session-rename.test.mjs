import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import cp,{execFileSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {syncBuiltinESMExports} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {listApprovals,decideApproval,readDecision} from '../src/approval-store.mjs';
import {reviewOrCommit} from '../src/review.mjs';
import {applyCommit} from '../src/apply.mjs';

const action={operation:'rename',path:'folder/from.txt',destination:'another/to.txt'};
const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));

function fixture(t,scopeExtra={}) {
  const root=fixtureRoot('session-rename-'),source=path.join(root,'source');
  for(const folder of ['folder','another','locked','vendor']) fs.mkdirSync(path.join(source,folder),{recursive:true});
  const write=(name,value)=>fs.writeFileSync(path.join(source,name),value);
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  write(action.path,'HEAD');write('locked/guard.txt','LOCKED USER DATA');
  git('init','-q','--template=');git('add','folder','locked');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  write(action.path,'STAGED');git('add',action.path);write(action.path,'USER DRAFT');
  write('vendor/cache.txt','EXCLUDED DATA');write('other.txt','UNRELATED USER WORK');
  const index=fs.readFileSync(path.join(source,'.git/index')),head=git('rev-parse','HEAD');
  const session=createSession(source,path.join(root,'sessions'),{policyVersion:'file-policy/3',
    scope:{protectedPaths:['locked'],excludePaths:['vendor'],...scopeExtra}});
  const from=path.join(session.workspace,action.path),to=path.join(session.workspace,action.destination);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}));
  const original=()=>{
    assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),index);assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':'+action.path).toString(),'STAGED');
    assert.equal(fs.readFileSync(path.join(source,'other.txt'),'utf8'),'UNRELATED USER WORK');
    assert.equal(fs.readFileSync(path.join(source,'locked/guard.txt'),'utf8'),'LOCKED USER DATA');
    assert.equal(fs.readFileSync(path.join(source,'vendor/cache.txt'),'utf8'),'EXCLUDED DATA');
  };
  return {root,source,session,from,to,original};
}

async function waitPending(session) {
  const deadline=Date.now()+3000;
  while(Date.now()<deadline) {
    const approval=listApprovals(session.directory).approvals.find(entry=>entry.status==='pending');
    if(approval) return approval;
    await delay(20);
  }
  assert.fail('Rename did not request approval');
}

async function approve(session,actionId='move') {
  const controller=new AbortController();
  const run=session.executeAsync(actionId,action,{signal:controller.signal});
  try {
    // Observe synchronous policy rejection immediately instead of waiting for an approval.
    const first=await Promise.race([run.then(result=>({result})),waitPending(session).then(approval=>({approval}))]);
    if(first.result) assert.fail('Rename returned before user approval: '+JSON.stringify(first.result));
    const approval=first.approval;
    assert.equal(approval.request.tool,'controlled_rename');assert.equal(approval.request.operation,'rename');
    assert.equal(approval.request.path,action.path);assert.equal(approval.request.destination,action.destination);
    assert.match(approval.workspaceHash,/^[a-f0-9]{64}$/);
    decideApproval(session.directory,approval.approvalId,'approve');
    assert.equal((await run).status,'executed');
    return approval;
  } finally {controller.abort();await run.catch(()=>{});}
}

test('approved nested rename records both changes and applies the exact reviewed delta preserving staging',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),s=f.session;
  await approve(s);
  assert.equal(fs.existsSync(f.from),false);assert.equal(fs.readFileSync(f.to,'utf8'),'USER DRAFT');
  assert.equal(fs.readFileSync(path.join(f.source,action.path),'utf8'),'USER DRAFT');
  assert.equal(fs.existsSync(path.join(f.source,action.destination)),false);f.original();
  const audit=fs.readFileSync(s.auditPath,'utf8').trimEnd().split('\n').map(JSON.parse);
  const events=audit.filter(e=>e.actionId==='move'), executed=events.find(e=>e.type==='action.executed');
  assert.deepEqual(events.map(e=>e.type),['action.requested','action.approval_required','action.approval_decided','action.allowed','action.executed']);
  assert.deepEqual(executed.move,{from:action.path,to:action.destination,sha256:createHash('sha256').update('USER DRAFT').digest('hex')});
  assert.deepEqual(executed.changes.map(change=>[change.path,change.kind]).sort(),[[action.destination,'added'],[action.path,'deleted']].sort());
  const previouslyRecorded=fs.readFileSync(s.auditPath);
  const altered=audit.map(event=>event.type==='action.approval_required'?
    {...event,move:{...event.move,to:'another/different.txt'}}:event);
  fs.writeFileSync(s.auditPath,altered.map(event=>JSON.stringify(event)).join('\n')+'\n');
  try { assert.throws(()=>reviewOrCommit(s.directory),/approved file move evidence/); }
  finally { fs.writeFileSync(s.auditPath,previouslyRecorded); }
  const reviewed=reviewOrCommit(s.directory);
  assert.match(reviewed.patch.toString(),/folder\/from.txt/);assert.match(reviewed.patch.toString(),/another\/to.txt/);
  const accepted=reviewOrCommit(s.directory,reviewed.reviewId);
  const committedDiff=execFileSync('git',['--git-dir='+path.join(s.directory,'review.git'),'diff','--binary','--full-index',
    '--no-color','--no-ext-diff','--no-textconv','--no-renames',accepted.parent,accepted.commit,'--']);
  assert.deepEqual(committedDiff,reviewed.patch);
  const originalDestination=path.join(f.source,action.destination);
  fs.writeFileSync(originalDestination,'LATER USER DESTINATION');
  assert.throws(()=>applyCommit(s.directory,accepted.commit),/Apply conflict/);
  assert.equal(fs.readFileSync(originalDestination,'utf8'),'LATER USER DESTINATION');
  assert.equal(fs.readFileSync(path.join(f.source,action.path),'utf8'),'USER DRAFT');
  f.original();
  fs.unlinkSync(originalDestination);
  const result=applyCommit(s.directory,accepted.commit);
  assert.deepEqual(result.paths.slice().sort(),[action.path,action.destination].sort());
  assert.equal(fs.existsSync(path.join(f.source,action.path)),false);
  assert.equal(fs.readFileSync(path.join(f.source,action.destination),'utf8'),'USER DRAFT');f.original();
});

test('interrupted original application rolls back an approved move after the first path',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),s=f.session;
  await approve(s);
  const reviewed=reviewOrCommit(s.directory),accepted=reviewOrCommit(s.directory,reviewed.reviewId);
  const pending=path.join(s.directory,'apply-pending.json'),preload=path.join(f.root,'kill-first.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';
const rename=fs.renameSync;
fs.renameSync=(from,to)=>{
  rename(from,to);
  if(to===${JSON.stringify(pending)} && JSON.parse(fs.readFileSync(to)).completed.length===1) {
    process.kill(process.pid,'SIGKILL');
  }
};`);
  const originalFrom=path.join(f.source,action.path),originalTo=path.join(f.source,action.destination);
  const apply=cp.spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','apply',s.directory,accepted.commit],
    {windowsHide:true,encoding:'utf8',timeout:30000});
  assert.ifError(apply.error);assert.notEqual(apply.status,0);
  assert.equal(fs.readFileSync(originalFrom,'utf8'),'USER DRAFT');
  assert.equal(fs.readFileSync(originalTo,'utf8'),'USER DRAFT');
  f.original();
  const recovered=cp.spawnSync(process.execPath,[cli,'session','recover-apply',s.directory],
    {windowsHide:true,encoding:'utf8',timeout:30000});
  assert.ifError(recovered.error);assert.equal(recovered.status,0,recovered.stderr);
  const report=JSON.parse(recovered.stdout);
  assert.deepEqual(report.restored,[action.destination]);assert.deepEqual(report.conflicts,[]);
  assert.equal(fs.readFileSync(originalFrom,'utf8'),'USER DRAFT');
  assert.equal(fs.existsSync(originalTo),false);
  f.original();
});

test('successful nested rename restores the complete starting workspace in an independent session',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);
  await approve(f.session);
  f.session.restore();
  assert.equal(f.session.status,'restored');assert.equal(fs.readFileSync(f.from,'utf8'),'USER DRAFT');
  assert.equal(fs.existsSync(f.to),false);assert.equal(fs.readFileSync(path.join(f.source,action.path),'utf8'),'USER DRAFT');f.original();
});

for(const scenario of ['source-edit','source-replace-same','destination-create']) {
  test('rename approval becomes stale after '+scenario,async t=>{
    const f=fixture(t),s=f.session,controller=new AbortController();
    const run=s.executeAsync('move',action,{signal:controller.signal});
    let approval;
    try {
      const first=await Promise.race([run.then(result=>({result})),waitPending(s).then(approval=>({approval}))]);
      if(first.result) assert.fail('Rename returned before user approval: '+JSON.stringify(first.result));
      approval=first.approval;
      if(scenario==='source-edit') fs.writeFileSync(f.from,'LATEST USER DATA');
      if(scenario==='source-replace-same') {
        const replacement=path.join(f.root,'replacement.txt');fs.writeFileSync(replacement,'USER DRAFT');fs.renameSync(replacement,f.from);
      }
      if(scenario==='destination-create') fs.writeFileSync(f.to,'USER DESTINATION');
      decideApproval(s.directory,approval.approvalId,'approve');
      const result=await run;assert.equal(result.status,'denied');assert.equal(result.reason,'stale');
      assert.equal(readDecision(s.directory,approval.approvalId).outcome,'stale');
      assert.equal(fs.readFileSync(f.from,'utf8'),scenario==='source-edit'?'LATEST USER DATA':'USER DRAFT');
      assert.equal(fs.existsSync(f.to),scenario==='destination-create');
      if(scenario==='destination-create') assert.equal(fs.readFileSync(f.to,'utf8'),'USER DESTINATION');
      const audit=fs.readFileSync(s.auditPath,'utf8').trimEnd().split('\n').map(JSON.parse);
      assert.ok(!audit.some(e=>e.actionId==='move'&&(e.type==='action.allowed'||e.type==='action.executed')));f.original();
    } finally {controller.abort();await run.catch(()=>{});}
  });
}

test('rename rejects protected excluded and existing destination paths without requesting approval',async t=>{
  const f=fixture(t),s=f.session;
  const requests=[
    {operation:'rename',path:'locked/guard.txt',destination:action.destination},
    {operation:'rename',path:action.path,destination:'locked/new.txt'},
    {operation:'rename',path:'vendor/cache.txt',destination:action.destination},
    {operation:'rename',path:action.path,destination:'vendor/new.txt'},
    {operation:'rename',path:action.path,destination:'folder/../another/to.txt'}
  ];
  for(const [index,request] of requests.entries()) assert.equal((await s.executeAsync('denied-'+index,request)).status,'denied');
  fs.writeFileSync(f.to,'EXISTING USER DESTINATION');
  assert.equal((await s.executeAsync('destination-exists',action)).status,'denied');
  assert.deepEqual(listApprovals(s.directory).approvals,[]);
  assert.equal(fs.readFileSync(f.from,'utf8'),'USER DRAFT');assert.equal(fs.readFileSync(f.to,'utf8'),'EXISTING USER DESTINATION');f.original();
});


test('same casefold endpoints and expansion into shared context are denied before approval',async t=>{
  const f=fixture(t,{contextPaths:['another']}),s=f.session;
  for(const [index,destination] of [action.path,'FOLDER/FROM.TXT',action.destination].entries()) {
    const result=await s.executeAsync('scope-denied-'+index,{...action,destination});
    assert.equal(result.status,'denied');
  }
  assert.deepEqual(listApprovals(s.directory).approvals,[]);
  assert.equal(fs.readFileSync(f.from,'utf8'),'USER DRAFT');
  assert.equal(fs.existsSync(f.to),false);f.original();
});

test('destination created immediately before protocol 4 starts is preserved by the real native rename helper',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),s=f.session,controller=new AbortController(),originalSpawn=cp.spawnSync;
  let injected=false;
  cp.spawnSync=(command,args,options)=>{
    if(!injected && args?.some(arg=>String(arg).endsWith('restore-reviewed.ps1')) && options?.input) {
      const request=JSON.parse(options.input);
      if(request.protocol===4) {
        fs.writeFileSync(f.to,'RACING USER DESTINATION',{flag:'wx'});
        injected=true;
      }
    }
    return originalSpawn(command,args,options);
  };
  syncBuiltinESMExports();
  const run=s.executeAsync('move-race',action,{signal:controller.signal});
  try {
    const first=await Promise.race([run.then(result=>({result})),waitPending(s).then(approval=>({approval}))]);
    if(first.result) assert.fail('Rename returned before user approval: '+JSON.stringify(first.result));
    decideApproval(s.directory,first.approval.approvalId,'approve');
    const settled=await run.then(result=>({result}),error=>({error}));
    assert.equal(injected,true,'The real protocol-4 helper must run after the destination appears: '+(settled.error?.stack??JSON.stringify(settled.result)));
    assert.ok(settled.error || settled.result.status==='denied');
    assert.equal(fs.readFileSync(f.from,'utf8'),'USER DRAFT');
    assert.equal(fs.readFileSync(f.to,'utf8'),'RACING USER DESTINATION');
    const audit=fs.readFileSync(s.auditPath,'utf8').trimEnd().split('\n').map(JSON.parse);
    assert.ok(!audit.some(event=>event.actionId==='move-race' && event.type==='action.executed'));
    f.original();
  } finally {
    controller.abort();await run.catch(()=>{});
    cp.spawnSync=originalSpawn;syncBuiltinESMExports();
  }
});

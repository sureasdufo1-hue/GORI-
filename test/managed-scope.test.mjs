import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {reviewOrCommit} from '../src/review.mjs';
import {applyCommit,recoverApply} from '../src/apply.mjs';
import {listApprovals,decideApproval} from '../src/approval-store.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const scope={version:'scope/1',protectedPaths:['config'],excludePaths:['vendor'],contextPaths:['config/settings.txt']};
function fixture(t) {
  const root=fixtureRoot('managed-scope-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
  fs.mkdirSync(source);
  for(const directory of ['src','config','vendor']) fs.mkdirSync(path.join(source,directory));
  const write=(name,content)=>fs.writeFileSync(path.join(source,name),content);
  write('src/note.txt','HEAD note');write('src/remove.txt','HEAD remove');write('config/settings.txt','PROTECTED_UNIQUE_PAYLOAD');
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  git('init','-q','--template=');git('add','src','config');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  write('src/note.txt','STAGED note');write('src/remove.txt','STAGED remove');git('add','src');
  write('src/note.txt','USER note');write('src/remove.txt','USER remove');
  write('.env','EXCLUDED_ENV_UNIQUE_PAYLOAD');write('vendor/cache.txt','EXCLUDED_VENDOR_UNIQUE_PAYLOAD');
  write('user.txt','UNRELATED USER WORK');
  const settings=path.join(root,'scope.json');fs.writeFileSync(settings,JSON.stringify(scope));
  const index=fs.readFileSync(path.join(source,'.git','index')),head=git('rev-parse','HEAD');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}));
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8'});
  const ok=(...args)=>{const result=invoke(...args);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};
  const protectedState=()=>{
    assert.deepEqual(fs.readFileSync(path.join(source,'.git','index')),index);assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':src/note.txt').toString(),'STAGED note');
    assert.equal(git('show',':src/remove.txt').toString(),'STAGED remove');
    assert.equal(fs.readFileSync(path.join(source,'.env'),'utf8'),'EXCLUDED_ENV_UNIQUE_PAYLOAD');
    assert.equal(fs.readFileSync(path.join(source,'vendor/cache.txt'),'utf8'),'EXCLUDED_VENDOR_UNIQUE_PAYLOAD');
    assert.equal(fs.readFileSync(path.join(source,'config/settings.txt'),'utf8'),'PROTECTED_UNIQUE_PAYLOAD');
    assert.equal(fs.readFileSync(path.join(source,'user.txt'),'utf8'),'UNRELATED USER WORK');
  };
  return {root,source,storage,settings,write,invoke,ok,protectedState};
}

test('scope plan lists editable protected and excluded paths without source content',t=>{
  const f=fixture(t);
  const plan=f.ok('plan',f.source,'--scope-file',f.settings);
  assert.equal(plan.source,f.source);assert.match(plan.planId,/^[a-f0-9]{64}$/);
  assert.deepEqual(plan.scope.protectedPaths,['config']);assert.ok(plan.scope.excludePaths.includes('vendor'));
  const entries=new Map(plan.entries.map(entry=>[entry.path,entry]));
  assert.equal(entries.get('src/note.txt').access,'editable');
  assert.equal(entries.get('config/settings.txt').access,'protected');
  assert.equal(entries.get('config/settings.txt').contextRead,true);
  assert.equal(entries.get('src/note.txt').contextRead,false);
  assert.equal(entries.get('vendor').access,'excluded');
  assert.equal(entries.get('.git').access,'excluded');
  assert.equal(entries.get('.env').access,'excluded');
  const serialized=JSON.stringify(plan);
  for(const payload of ['USER note','PROTECTED_UNIQUE_PAYLOAD','EXCLUDED_ENV_UNIQUE_PAYLOAD','EXCLUDED_VENDOR_UNIQUE_PAYLOAD']) assert.ok(!serialized.includes(payload));
  assert.equal(fs.existsSync(f.storage),false);f.protectedState();
});

test('stale planned source prevents start before a session is created',t=>{
  const f=fixture(t),plan=f.ok('plan',f.source,'--scope-file',f.settings);
  f.write('src/note.txt','USER CHANGED AFTER PLAN');
  const request=path.join(f.root,'request.txt');fs.writeFileSync(request,'Modify src/note.txt.');
  const result=f.invoke('start',f.source,'--request-file',request,'--storage',f.storage,'--scope-file',f.settings,'--plan-id',plan.planId);
  assert.equal(result.status,1);assert.match(result.stderr,/plan|changed|stale/i);
  assert.equal(fs.existsSync(f.storage),false);
  assert.equal(fs.readFileSync(path.join(f.source,'src/note.txt'),'utf8'),'USER CHANGED AFTER PLAN');f.protectedState();
});

test('scoped nested actions retain protected data, require delete approval and apply only reviewed bytes',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),s=createSession(f.source,f.storage,{policyVersion:'file-policy/3',scope});
  assert.equal(fs.existsSync(path.join(s.workspace,'.git')),false);
  assert.equal(fs.existsSync(path.join(s.workspace,'.env')),false);
  assert.equal(fs.existsSync(path.join(s.workspace,'vendor')),false);
  assert.equal(fs.readFileSync(path.join(s.workspace,'config/settings.txt'),'utf8'),'PROTECTED_UNIQUE_PAYLOAD');
  const start=JSON.parse(fs.readFileSync(s.auditPath,'utf8').split('\n')[0]);
  assert.equal(start.policyVersion,'file-policy/3');assert.equal(start.scope.version,'scope/1');
  assert.deepEqual(start.scope.protectedPaths,['config']);
  for(const target of ['config/settings.txt','CONFIG/settings.txt','vendor/cache.txt','.git/config','.env','src/../config/settings.txt']){
    assert.equal(s.execute('deny-'+target,{operation:'write',path:target,content:'BLOCKED'}).status,'denied');
  }
  assert.equal(s.execute('write',{operation:'write',path:'src/note.txt',content:'AI nested note'}).status,'executed');
  const controller=new AbortController();
  const deletion=s.executeAsync('delete',{operation:'delete',path:'src/remove.txt',content:''},{signal:controller.signal});
  let pending;
  try {
    const deadline=Date.now()+5000;
    while(!pending){
      pending=listApprovals(s.directory).approvals.find(record=>record.status==='pending');
      assert.ok(Date.now()<deadline,'Nested delete did not request approval');
      if(!pending) await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.equal(pending.request.path,'src/remove.txt');
    assert.equal(fs.readFileSync(path.join(s.workspace,'src/remove.txt'),'utf8'),'USER remove');
    decideApproval(s.directory,pending.approvalId,'approve');
    assert.equal((await deletion).status,'executed');
  } finally {
    controller.abort();
    await deletion.catch(()=>{});
  }
  const reviewed=reviewOrCommit(s.directory);assert.match(reviewed.patch.toString(),/src\/note.txt/);
  const accepted=reviewOrCommit(s.directory,reviewed.reviewId);
  const applied=applyCommit(s.directory,accepted.commit);
  assert.deepEqual(applied.paths,['src/note.txt','src/remove.txt']);
  assert.equal(fs.readFileSync(path.join(f.source,'src/note.txt'),'utf8'),'AI nested note');
  assert.equal(fs.existsSync(path.join(f.source,'src/remove.txt')),false);
  f.protectedState();
});

test('partial nested apply resumes rollback without changing source staging or excluded files',{skip:process.platform!=='win32'},t=>{
  const f=fixture(t),s=createSession(f.source,f.storage,{policyVersion:'file-policy/3',scope});
  s.execute('one',{operation:'write',path:'src/note.txt',content:'AI one'});
  s.execute('two',{operation:'write',path:'src/remove.txt',content:'AI two'});
  const reviewed=reviewOrCommit(s.directory),accepted=reviewOrCommit(s.directory,reviewed.reviewId);
  const preload=path.join(f.root,'kill.mjs'),pending=path.join(s.directory,'apply-pending.json');
  fs.writeFileSync(preload,`import fs from 'node:fs';const rename=fs.renameSync;
fs.renameSync=function(from,to){const result=rename(from,to);
if(to===${JSON.stringify(pending)} && JSON.parse(fs.readFileSync(to)).completed.length===1)process.kill(process.pid,'SIGKILL');return result;};`);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','apply',s.directory,accepted.commit],{windowsHide:true,encoding:'utf8'});
  assert.notEqual(result.status,0);
  assert.equal(fs.readFileSync(path.join(f.source,'src/note.txt'),'utf8'),'AI one');
  assert.equal(fs.readFileSync(path.join(f.source,'src/remove.txt'),'utf8'),'USER remove');
  const recovery=recoverApply(s.directory);assert.deepEqual(recovery.restored,['src/note.txt']);assert.deepEqual(recovery.conflicts,[]);
  assert.equal(fs.readFileSync(path.join(f.source,'src/note.txt'),'utf8'),'USER note');f.protectedState();
});

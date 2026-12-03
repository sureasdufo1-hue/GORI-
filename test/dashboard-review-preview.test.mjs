import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {listenDashboard} from '../src/dashboard-server.mjs';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {repository,reviewOrCommit} from '../src/review.mjs';

async function fixture(t, options) {
  const root=fixtureRoot('dashboard-review-preview-');
  const source=path.join(root,'source'),storage=path.join(root,'sessions');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'draft.txt'),'original draft');
  fs.writeFileSync(path.join(source,'obsolete.txt'),'remove me');
  fs.mkdirSync(path.join(source,'nested','하위'),{recursive:true});
  fs.writeFileSync(path.join(source,'nested','하위','기준 파일.txt'),'unchanged baseline file');
  const session=createSession(source,storage,options);
  const {url,server}=await listenDashboard({port:0,storage});
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  const {csrfToken}=await (await fetch(url+'/api/bootstrap')).json();
  const route='/api/sessions/'+session.id;
  const post=async(action,body,token=csrfToken)=>{
    const response=await fetch(url+route+'/'+action,{method:'POST',body:JSON.stringify(body),headers:{
      origin:url,'content-type':'application/json','x-hookai-token':token
    }});
    return {status:response.status,data:await response.json()};
  };
  return {session,source,post,url};
}

test('dashboard returns ordered review files and reopens an accepted patch after working files change',async t=>{
  const {session,source,post}=await fixture(t);
  session.execute('write',{operation:'write',path:'draft.txt',content:'new draft'});
  session.execute('add',{operation:'write',path:'added.txt',content:'added'});
  session.execute('delete',{operation:'delete',path:'obsolete.txt'});
  const files=[{path:'added.txt',kind:'added'},{path:'draft.txt',kind:'modified'},{path:'obsolete.txt',kind:'deleted'}];
  const directReview=reviewOrCommit(session.directory);
  const review=await post('review',{});
  assert.equal(review.status,200,JSON.stringify(review.data));
  assert.deepEqual(review.data,{...directReview,patch:directReview.patch.toString('utf8'),files});

  const {commit,parent}=reviewOrCommit(session.directory,directReview.reviewId);
  const acceptance=path.join(session.directory,'commit-audit.json');
  const originalReceipt=fs.readFileSync(acceptance);
  fs.writeFileSync(path.join(session.workspace,'draft.txt'),'later workspace bytes');
  fs.writeFileSync(path.join(source,'draft.txt'),'later original bytes');
  assert.equal((await post('commit-preview',{commitId:commit},'invalid')).status,403);
  assert.equal((await post('commit-preview',{commitId:parent})).status,409);
  const reopened=await post('commit-preview',{commitId:commit});
  assert.deepEqual(reopened,{status:200,data:{commit,patch:review.data.patch,files}});
  assert.deepEqual(fs.readFileSync(acceptance),originalReceipt);
  assert.equal(fs.readFileSync(path.join(session.workspace,'draft.txt'),'utf8'),'later workspace bytes');
  assert.equal(fs.readFileSync(path.join(source,'draft.txt'),'utf8'),'later original bytes');
  assert.equal(fs.existsSync(path.join(session.directory,'apply-pending.json')),false);

  const {git}=repository(session.directory);
  git(['update-ref','refs/heads/session',parent]);
  assert.equal((await post('commit-preview',{commitId:commit})).status,409);
  git(['update-ref','refs/heads/session',commit]);
  for(const invalid of [{parent:commit},{diffSha256:'0'.repeat(64)}]) {
    fs.writeFileSync(acceptance,JSON.stringify({...JSON.parse(originalReceipt),...invalid}));
    assert.equal((await post('commit-preview',{commitId:commit})).status,409);
  }
});

test('dashboard review file metadata preserves Korean names with spaces',
  {skip:process.platform!=='win32'},async t=>{
    const {session,post}=await fixture(t,{policyVersion:'file-policy/3'});
    const name='한글 파일.txt';
    const event=await session.executeAsync('add',{operation:'write',path:name,content:'added'});
    assert.equal(event.status,'executed');
    const review=await post('review',{});
    assert.equal(review.status,200,JSON.stringify(review.data));
    assert.deepEqual(review.data.files,[{path:name,kind:'added'}]);
  });

test('dashboard apply reports preflight conflicts by exact path without changing the original',
  {skip:process.platform!=='win32'},async t=>{
    const root=fixtureRoot('dashboard-apply-conflict-');
    const source=path.join(root,'source'),storage=path.join(root,'sessions');
    fs.mkdirSync(source);
    const file=path.join(source,'draft.txt');
    const git=(...args)=>execFileSync('git',['--no-optional-locks','-C',source,...args]);
    git('init','-q','--template=');
    fs.writeFileSync(file,'original draft');git('add','draft.txt');
    const session=createSession(source,storage);
    session.execute('write',{operation:'write',path:'draft.txt',content:'Codex draft'});
    const {commit}=reviewOrCommit(session.directory,reviewOrCommit(session.directory).reviewId);
    const {url,server}=await listenDashboard({port:0,storage});
    t.after(async()=>{
      await new Promise(resolve=>server.close(resolve));
      fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
    });
    const {csrfToken}=await (await fetch(url+'/api/bootstrap')).json();
    fs.writeFileSync(file,'later staged change');git('add','draft.txt');
    fs.writeFileSync(file,'later working change');
    const index=fs.readFileSync(path.join(source,'.git','index'));
    const message='Apply conflict: draft.txt (Git index), draft.txt (working tree)';
    const cli=spawnSync(process.execPath,['--no-warnings','scripts/hook-ai.mjs','session','apply',session.directory,commit],{
      encoding:'utf8',windowsHide:true
    });
    assert.equal(cli.status,1,cli.stderr);
    assert.deepEqual(JSON.parse(cli.stderr),{error:message});
    const response=await fetch(url+'/api/sessions/'+session.id+'/apply',{method:'POST',body:JSON.stringify({commitId:commit}),
      headers:{origin:url,'content-type':'application/json','x-hookai-token':csrfToken}});
    assert.equal(response.status,409);
    assert.deepEqual(await response.json(),{
      error:message,code:'APPLY_CONFLICT',
      details:{conflicts:[{path:'draft.txt',reason:'git-index'},{path:'draft.txt',reason:'working-tree'}]}
    });
    assert.equal(fs.readFileSync(file,'utf8'),'later working change');
    assert.deepEqual(fs.readFileSync(path.join(source,'.git','index')),index);
    assert.equal(fs.existsSync(path.join(session.directory,'apply-pending.json')),false);
  });

test('dashboard session list highlights a persisted apply journal',async t=>{
  const {session,url}=await fixture(t);
  fs.writeFileSync(path.join(session.directory,'apply-pending.json'),'{}');
  const {sessions}=await (await fetch(url+'/api/sessions')).json();
  assert.equal(sessions[0].sessionId,session.id);
  assert.equal(sessions[0].attention,'apply-recovery');
});

test('dashboard session list highlights net audited changes until a commit has been accepted',async t=>{
  const {session,url}=await fixture(t);
  const listed=async()=>{
    const reply=await fetch(url+'/api/sessions');
    assert.equal(reply.status,200);
    const {sessions}=await reply.json();
    return sessions.find(item=>item.sessionId===session.id);
  };
  fs.writeFileSync(path.join(session.directory,'run.json'),JSON.stringify({
    sessionId:session.id,status:'completed',updatedAt:new Date().toISOString()
  }));
  session.execute('first',{operation:'write',path:'draft.txt',content:'temporary'});
  session.execute('undo',{operation:'write',path:'draft.txt',content:'original draft'});
  session.execute('create',{operation:'write',path:'added.txt',content:'temporary'});
  session.execute('remove',{operation:'delete',path:'added.txt'});
  assert.equal((await listed()).attention,undefined);

  session.execute('final',{operation:'write',path:'draft.txt',content:'final change'});
  const attention=await listed();
  assert.equal(attention.status,'completed');
  assert.equal(attention.attention,'review');
  const accepted=reviewOrCommit(session.directory,reviewOrCommit(session.directory).reviewId);
  assert.ok(accepted.commit);
  assert.equal((await listed()).attention,undefined);
});

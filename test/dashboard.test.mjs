import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import childProcess,{execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {diffArgs,reviewOrCommit} from '../src/review.mjs';
import {packageManifest} from '../scripts/launch-installed.mjs';

async function fixture(t) {
  const root=fixtureRoot('dashboard-test-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
  fs.mkdirSync(source);
  const note=path.join(source,'note.txt');
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  fs.writeFileSync(note,'HEAD');git('init','-q','--template=');git('add','note.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');
  fs.writeFileSync(path.join(source,'user.txt'),'UNRELATED USER WORK');
  const session=createSession(source,storage),index=fs.readFileSync(path.join(source,'.git/index')),head=git('rev-parse','HEAD');
  let listener;
  t.after(async()=>{
    if(listener) {
      listener.server.closeAllConnections?.();
      await new Promise(resolve=>listener.server.close(resolve));
    }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  const {listenDashboard}=await import('../src/dashboard-server.mjs');
  listener=await listenDashboard({port:0,storage});
  assert.ok(/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(listener.url),'Dashboard must have an exact loopback origin');
  const origin=new URL(listener.url);
  const request=(pathname,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
    const req=http.request(new URL(pathname,listener.url),{method,agent:false,headers:{host:origin.host,...headers}},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>{
        const text=Buffer.concat(chunks).toString('utf8');
        let json;try{json=JSON.parse(text);}catch{}
        resolve({status:res.statusCode,headers:res.headers,text,json});
      });
    });
    req.on('error',reject);if(body!==undefined)req.write(body);req.end();
  });
  const bootstrap=await request('/api/bootstrap');assert.equal(bootstrap.status,200);
  assert.equal(typeof bootstrap.json.csrfToken,'string');assert.ok(bootstrap.json.csrfToken.length>=24);
  const auth={origin:listener.url,'x-hookai-token':bootstrap.json.csrfToken,'content-type':'application/json'};
  const post=(pathname,value,headers={})=>request(pathname,{method:'POST',headers:{...auth,...headers},body:JSON.stringify(value)});
  const assertSource=()=>{
    assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),index);assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':note.txt').toString(),'STAGED');assert.equal(fs.readFileSync(note,'utf8'),'USER DRAFT');
    assert.equal(fs.readFileSync(path.join(source,'user.txt'),'utf8'),'UNRELATED USER WORK');
  };
  return {root,source,storage,session,request,post,auth,assertSource,url:listener.url};
}

test('dashboard lists real sessions and serves audited detail plus a content-free scope plan',async t=>{
  const f=await fixture(t),s=f.session;
  s.execute('edit',{operation:'write',path:'note.txt',content:'DASHBOARD AI'});
  const list=await f.request('/api/sessions');assert.equal(list.status,200);
  assert.deepEqual(list.json.sessions.map(entry=>entry.sessionId),[s.id]);
  const detail=await f.request('/api/sessions/'+s.id);assert.equal(detail.status,200);
  assert.equal(detail.json.session.sessionId,s.id);assert.equal(detail.json.audit.sessionId,s.id);
  assert.equal(detail.json.audit.directory,s.directory);
  assert.ok(detail.json.audit.events.some(event=>event.type==='action.executed'&&event.actionId==='edit'));
  assert.equal(detail.json.approvals.sessionId,s.id);assert.deepEqual(detail.json.approvals.approvals,[]);
  const plan=await f.post('/api/project/plan',{source:f.source,scope:{protectedPaths:['user.txt']}});
  assert.equal(plan.status,200);assert.equal(plan.json.source,f.source);assert.match(plan.json.planId,/^[a-f0-9]{64}$/);
  assert.ok(!plan.text.includes('USER DRAFT'));assert.ok(!plan.text.includes('UNRELATED USER WORK'));
  f.assertSource();
});

test('dashboard serves the six Gori poses as local PNGs',async t=>{
  const f=await fixture(t);
  for (const pose of ['idle','working','approval','review','recovery','applied']) {
    const response=await fetch(f.url+'/mascot/'+pose+'.png');
    assert.equal(response.status,200,pose);
    assert.equal(response.headers.get('content-type'),'image/png');
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  }
  assert.equal((await f.request('/mascot/unknown.png')).status,404);
});

test('dashboard serves the official Gori wordmark PNG',async t=>{
  const f=await fixture(t);
  const response=await fetch(f.url+'/gori-icon.png');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('content-type'),'image/png');
  const bytes=Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(bytes.readUInt32BE(16),bytes.readUInt32BE(20));
  assert.equal(bytes[25],6);
});

test('Windows runtime inventory includes the official Gori wordmark',()=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  const manifest=packageManifest(root);
  assert.ok(manifest.files.some(file=>file.path==='src/dashboard/gori-icon.png'));
});

test('dashboard reports a changed checkpoint without hiding the session audit',async t=>{
  const f=await fixture(t),s=f.session,route='/api/sessions/'+s.id;
  s.execute('edit',{operation:'write',path:'note.txt',content:'DASHBOARD AI'});
  assert.equal((await f.request(route)).json.session.status,'ready');
  const changed=fs.readFileSync(s.baselinePath);
  changed[changed.length-2]^=1;
  fs.writeFileSync(s.baselinePath,changed);
  const audit=fs.readFileSync(s.auditPath);

  const list=await f.request('/api/sessions');
  const detail=await f.request(route);
  for(const [response,session] of [[list,list.json.sessions[0]],[detail,detail.json.session]]) {
    assert.equal(response.status,200);
    assert.equal(session.sessionId,s.id);
    assert.equal(session.status,'checkpoint-invalid');
    assert.equal(session.errorCode,'BASELINE_INTEGRITY');
  }
  assert.ok(detail.json.audit.events.some(event=>event.type==='action.executed'&&event.actionId==='edit'));
  const restore=await f.post(route+'/restore',{});
  assert.equal(restore.status,409);
  assert.equal(restore.json.code,'BASELINE_INTEGRITY');
  assert.equal((await f.post(route+'/review',{})).status,409);
  assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'DASHBOARD AI');
  assert.deepEqual(fs.readFileSync(s.baselinePath),changed);
  assert.deepEqual(fs.readFileSync(s.auditPath),audit);
  f.assertSource();
});

test('dashboard refuses nonmatching Host Origin or token before an action can mutate a workspace',async t=>{
  const f=await fixture(t),s=f.session,target=path.join(s.workspace,'note.txt');
  s.execute('edit',{operation:'write',path:'note.txt',content:'DASHBOARD AI'});
  const audit=fs.readFileSync(s.auditPath),route='/api/sessions/'+s.id+'/restore';
  for(const headers of [
    {...f.auth,host:'evil.example'},
    {...f.auth,origin:'http://evil.example'},
    {...f.auth,origin:'null'},
    {...f.auth,'x-hookai-token':'wrong-token'},
    {'content-type':'application/json','x-hookai-token':f.auth['x-hookai-token']},
    {origin:f.url,'content-type':'application/json'}
  ]){
    const result=await f.request(route,{method:'POST',headers,body:'{}'});
    assert.equal(result.status,403,result.text);
    assert.equal(fs.readFileSync(target,'utf8'),'DASHBOARD AI');assert.deepEqual(fs.readFileSync(s.auditPath),audit);
  }
  const hostGet=await f.request('/api/bootstrap',{headers:{host:'evil.example'}});
  assert.equal(hostGet.status,403);
  f.assertSource();
});

test('dashboard enforces request caps JSON schemas methods known session IDs and action allowlist',async t=>{
  const f=await fixture(t),s=f.session,route='/api/sessions/'+s.id;
  const badJson=await f.request(route+'/restore',{method:'POST',headers:f.auth,body:'{'});assert.equal(badJson.status,400);
  const wrongContent=await f.request(route+'/restore',{method:'POST',headers:{...f.auth,'content-type':'text/plain'},body:'{}'});assert.equal(wrongContent.status,415);
  const oversized=await f.request('/api/project/plan',{method:'POST',headers:f.auth,body:JSON.stringify({source:'x'.repeat(65537)})});
  assert.equal(oversized.status,413,oversized.text);
  assert.equal((await f.request('/api/sessions/'+randomUUID())).status,404);
  assert.equal((await f.request('/api/sessions/not-a-session')).status,404);
  assert.equal((await f.post(route+'/arbitrary-shell',{command:'whoami'})).status,404);
  assert.equal((await f.post(route+'/commit',{reviewId:'invalid'})).status,400);
  assert.equal((await f.post('/api/project/plan',{source:42})).status,400);
  assert.equal((await f.post('/api/sessions',{source:f.source,request:'fixture'})).status,400);
  assert.equal((await f.request(route,{method:'DELETE',headers:f.auth})).status,405);
  assert.equal(fs.existsSync(path.join(s.directory,'commit-audit.json')),false);f.assertSource();
});

test('dashboard rejects a stale start plan before publishing or contacting Codex',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t);
  const plan=await f.post('/api/project/plan',{source:f.source});
  assert.equal(plan.status,200);
  fs.writeFileSync(path.join(f.source,'note.txt'),'LATER USER WORK');
  const started=await f.post('/api/sessions',{source:f.source,request:'fixture',planId:plan.json.planId});
  assert.equal(started.status,409,started.text);
  assert.match(started.json.error,/scope plan is stale/i);
  const listed=await f.request('/api/sessions');
  assert.deepEqual(listed.json.sessions.map(entry=>entry.sessionId),[f.session.id]);
  assert.equal(fs.readFileSync(path.join(f.source,'note.txt'),'utf8'),'LATER USER WORK');
});

test('dashboard review and commit run Git outside the server and protect the reviewed session',async t=>{
  const f=await fixture(t),s=f.session,route='/api/sessions/'+s.id;
  s.execute('edit',{operation:'write',path:'note.txt',content:'DASHBOARD AI'});
  const originalExec=childProcess.execFileSync;
  let dashboardGitCalls=0;
  t.mock.method(childProcess,'execFileSync',(file,...args)=>{
    if(file==='git') dashboardGitCalls++;
    return originalExec(file,...args);
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});

  const [reviewed,detail]=await Promise.all([f.post(route+'/review',{}),f.request(route)]);
  assert.equal(detail.status,200);assert.equal(detail.json.session.sessionId,s.id);
  assert.equal(reviewed.status,200,reviewed.text);
  assert.match(reviewed.json.patch,/DASHBOARD AI/);assert.match(reviewed.json.reviewId,/^[a-f0-9]{64}$/);
  s.execute('edited-again',{operation:'write',path:'note.txt',content:'FINAL AI EDIT'});
  const stale=await f.post(route+'/commit',{reviewId:reviewed.json.reviewId});
  assert.equal(stale.status,409,stale.text);assert.match(stale.json.error,/stale/i);
  const receipt=path.join(s.directory,'commit-audit.json');
  assert.equal(fs.existsSync(receipt),false);

  const finalReview=await f.post(route+'/review',{});
  assert.equal(finalReview.status,200,finalReview.text);assert.match(finalReview.json.patch,/FINAL AI EDIT/);
  const [accepted,list]=await Promise.all([f.post(route+'/commit',{reviewId:finalReview.json.reviewId}),f.request('/api/sessions')]);
  assert.equal(list.status,200);assert.equal(list.json.sessions[0].sessionId,s.id);
  assert.equal(accepted.status,200,accepted.text);assert.match(accepted.json.commit,/^[a-f0-9]{40,64}$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt)),accepted.json);
  assert.equal(dashboardGitCalls,0,'Dashboard executed review or commit Git on the server process');
  const {parent,commit}=accepted.json;
  const committedPatch=originalExec('git',['--git-dir='+path.join(s.directory,'review.git'),...diffArgs,parent,commit,'--']);
  assert.deepEqual(committedPatch,Buffer.from(finalReview.json.patch));
  f.assertSource();
});

test('dashboard reports current check evidence and withdraws it after an unaudited file edit',async t=>{
  const f=await fixture(t),s=f.session,route='/api/sessions/'+s.id;
  s.execute('edit-json',{operation:'write',path:'settings.json',content:'{"mode":"reviewed"}'});
  assert.equal((await f.request(route)).json.checks.status,'not-run');
  const checked=await f.post(route+'/check',{});assert.equal(checked.status,200,checked.text);
  assert.equal(checked.json.status,'passed');
  assert.deepEqual(checked.json.files[0].actionIds,['edit-json']);
  let detail=await f.request(route);assert.deepEqual(detail.json.checks,checked.json);
  assert.deepEqual(detail.json.audit.events.findLast(event=>event.type==='session.checked').checks,checked.json);
  const review=await f.post(route+'/review',{});assert.deepEqual(review.json.checks,checked.json);
  const target=path.join(s.workspace,'settings.json');
  fs.writeFileSync(target,'{"mode":"later edit"}');
  detail=await f.request(route);assert.equal(detail.status,200,detail.text);
  assert.equal(detail.json.checks.status,'unavailable');assert.equal(detail.json.checks.checkId,undefined);
  const refused=await f.post(route+'/commit',{reviewId:review.json.reviewId});
  assert.equal(refused.status,409);assert.match(refused.json.error,/unaudited/i);
  assert.equal(fs.readFileSync(target,'utf8'),'{"mode":"later edit"}');
  f.assertSource();
});

test('dashboard can report and recover a partially applied worker',{skip:process.platform!=='win32',timeout:120000},async t=>{
  const f=await fixture(t),s=f.session,route='/api/sessions/'+s.id;
  s.execute('first',{operation:'write',path:'note.txt',content:'DASHBOARD APPLY'});
  s.execute('second',{operation:'write',path:'result.txt',content:'SECOND FILE'});
  const {commit}=reviewOrCommit(s.directory,reviewOrCommit(s.directory).reviewId);
  const journal=path.join(s.directory,'apply-pending.json');
  const marker=path.join(f.root,'first-write.json'),preload=path.join(f.root,'pause-apply.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';
const rename=fs.renameSync;
fs.renameSync=(from,to)=>{
  const result=rename(from,to);
  if(to===${JSON.stringify(journal)}) {
    const progress=JSON.parse(fs.readFileSync(to,'utf8'));
    if(progress.active===null && progress.completed.length===1) {
      fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,completed:progress.completed[0].name}));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,45000);
    }
  }
  return result;
};`);
  const fork=childProcess.fork;
  let applyWorker;
  t.mock.method(childProcess,'fork',(file,args,options)=>{
    if(args[0]!=='apply') return fork(file,args,options);
    applyWorker=fork(file,args,{...options,execArgv:['--import',pathToFileURL(preload).href]});
    return applyWorker;
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});

  let completed=false;
  const apply=f.post(route+'/apply',{commitId:commit}).finally(()=>{completed=true;});
  void apply.catch(()=>{});
  try {
    const deadline=Date.now()+45000;
    while(!completed && !fs.existsSync(marker) && Date.now()<deadline) await delay(30);
    assert.ok(fs.existsSync(marker),'Apply must run in a separate worker and pause at the durable journal');
    assert.deepEqual(JSON.parse(fs.readFileSync(marker,'utf8')),{pid:applyWorker.pid,completed:'note.txt'});
    const active=await f.request(route);
    assert.equal(active.status,200,active.text);
    assert.equal(active.json.artifacts.applyOperation,'apply');
    assert.equal(active.json.artifacts.applyPending,true);
    assert.equal(active.json.artifacts.apply,null);
    assert.equal((await f.post(route+'/recover-apply',{})).status,409);
    assert.equal(completed,false);
    assert.ok(applyWorker.kill('SIGKILL'));
    assert.equal((await apply).status,503);
  } finally {
    if(applyWorker?.exitCode===null && applyWorker.signalCode===null) applyWorker.kill('SIGKILL');
    await apply;
  }

  assert.equal(fs.readFileSync(path.join(f.source,'note.txt'),'utf8'),'DASHBOARD APPLY');
  assert.equal(fs.existsSync(path.join(f.source,'result.txt')),false);
  const interrupted=await f.request(route);
  assert.equal(interrupted.status,200,interrupted.text);
  assert.equal(interrupted.json.artifacts.applyPending,true);
  assert.equal(interrupted.json.artifacts.applyOperation,undefined);
  const restored=await f.post(route+'/recover-apply',{});
  assert.equal(restored.status,200,restored.text);
  assert.deepEqual(restored.json.restored,['note.txt']);assert.deepEqual(restored.json.conflicts,[]);
  assert.equal(fs.existsSync(journal),false);
  f.assertSource();
});

test('dashboard session lookup cannot traverse a junction into another session store',{skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t),outside=createSession(f.source,path.join(f.root,'outside-sessions'));
  const alias=path.join(f.storage,outside.id);
  fs.symlinkSync(outside.directory,alias,'junction');
  const audit=fs.readFileSync(outside.auditPath);
  const detail=await f.request('/api/sessions/'+outside.id);assert.equal(detail.status,404,detail.text);
  const restore=await f.post('/api/sessions/'+outside.id+'/restore',{});assert.equal(restore.status,404,restore.text);
  const list=await f.request('/api/sessions');assert.equal(list.status,200,list.text);
  assert.ok(!list.json.sessions.some(session=>session.sessionId===outside.id));
  assert.deepEqual(fs.readFileSync(outside.auditPath),audit);f.assertSource();
});

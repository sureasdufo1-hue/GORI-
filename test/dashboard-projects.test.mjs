import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createSession,fixtureRoot,dataRoot} from '../src/session.mjs';
import {listenDashboard} from '../src/dashboard-server.mjs';
import {normalizeScope} from '../src/scope.mjs';

async function fixture(t) {
  const root=fixtureRoot('dashboard-projects-'),source=path.join(root,'source'),sessions=path.join(root,'sessions');
  const registry=path.join(root,'bookmarks');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'note.txt'),'USER DRAFT');
  const session=createSession(source,sessions),audit=fs.readFileSync(session.auditPath);
  const {server,url}=await listenDashboard({port:0,storage:sessions,savedProjectsStorage:registry});
  t.after(async()=>{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    assert.equal(path.dirname(root),path.join(dataRoot,'fixtures'));assert.ok(path.basename(root).startsWith('dashboard-projects-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  const token=(await (await fetch(url+'/api/bootstrap')).json()).csrfToken;
  const get=async route=>{const response=await fetch(url+route);return {status:response.status,body:await response.json()};};
  const post=async(route,body,headers={})=>{
    const response=await fetch(url+route,{method:'POST',headers:{origin:url,'x-hookai-token':token,'content-type':'application/json',...headers},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  };
  return {root,source,registry,session,get,post,audit};
}

test('saved-project HTTP CRUD shares core defaults and preserves the source and existing session',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await f.get('/api/projects'),{status:200,body:{projects:[]}});
  assert.equal(fs.existsSync(f.registry),false);
  const scope={protectedPaths:['Config'],contextPaths:['Docs/Guide.md']};
  const saved=await f.post('/api/projects',{source:f.source,scope});assert.equal(saved.status,200);
  assert.match(saved.body.id,/^[a-f0-9]{64}$/);assert.deepEqual(saved.body.scope,normalizeScope(scope));
  const projects=await f.get('/api/projects');assert.deepEqual(projects.body.projects,[saved.body]);
  const again=await f.post('/api/projects',{source:f.source});assert.equal(again.body.id,saved.body.id);
  assert.deepEqual(again.body.scope,saved.body.scope);
  const removed=await f.post('/api/projects/'+saved.body.id+'/remove',{});
  assert.deepEqual(removed,{status:200,body:{id:saved.body.id,removed:true}});
  assert.deepEqual((await f.get('/api/projects')).body,{projects:[]});
  assert.equal(fs.readFileSync(path.join(f.source,'note.txt'),'utf8'),'USER DRAFT');
  assert.deepEqual(fs.readFileSync(f.session.auditPath),f.audit);
  assert.equal((await f.get('/api/sessions/'+f.session.id)).status,200);
});

test('project HTTP mutations require CSRF and reject unsupported body, scope, ID and source overlap',async t=>{
  const f=await fixture(t);
  assert.equal((await f.post('/api/projects',{source:f.source},{'x-hookai-token':'wrong'})).status,403);
  assert.equal(fs.existsSync(f.registry),false);
  assert.equal((await f.post('/api/projects',{source:f.source,unknown:true})).status,400);
  assert.equal((await f.post('/api/projects',{source:42})).status,400);
  assert.equal((await f.post('/api/projects',{source:f.source,scope:{protectedPaths:['../outside']}})).status,400);
  assert.equal((await f.post('/api/projects/bad-id/remove',{})).status,404);
  assert.equal((await f.post('/api/projects/'+'a'.repeat(64)+'/remove',{})).status,404);
  assert.equal(fs.existsSync(f.registry),false);
  const saved=await f.post('/api/projects',{source:f.source});assert.equal(saved.status,200);
  const bytes=fs.readFileSync(path.join(f.registry,'registry.json'));
  assert.equal((await f.post('/api/projects/'+saved.body.id+'/remove',{source:f.source})).status,400);
  assert.deepEqual(fs.readFileSync(path.join(f.registry,'registry.json')),bytes);
  assert.equal((await f.post('/api/projects',{source:f.root})).status,409);
  assert.deepEqual(fs.readFileSync(path.join(f.registry,'registry.json')),bytes);
});

test('storage HTTP report uses configured session storage and exposes aggregates without file names',async t=>{
  const f=await fixture(t),before=fs.readFileSync(f.session.auditPath);
  const report=await f.get('/api/storage');assert.equal(report.status,200);
  assert.equal(report.body.sessionStorage,path.dirname(f.session.directory));assert.equal(report.body.managedRoot,dataRoot);
  assert.equal(report.body.usage.sessions,1);assert.ok(report.body.usage.files>0);assert.ok(report.body.usage.bytes>0);
  assert.equal(report.body.disk.status,'available');assert.ok(report.body.disk.freeBytes>0);
  assert.ok(!JSON.stringify(report.body).includes('audit.jsonl'));assert.ok(!JSON.stringify(report.body).includes('note.txt'));
  assert.deepEqual(fs.readFileSync(f.session.auditPath),before);
});

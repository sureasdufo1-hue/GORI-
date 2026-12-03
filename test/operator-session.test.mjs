import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function fixture(t) {
  const root=fixtureRoot('operator-session-'), source=path.join(root,'source'), storage=path.join(root,'sessions');
  fs.mkdirSync(source);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}));
  const note=path.join(source,'note.txt');
  fs.writeFileSync(note,'HEAD');
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  git('init','-q','--template=');git('add','note.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');
  fs.writeFileSync(path.join(source,'untracked.txt'),'existing user work');
  const session=createSession(source,storage);
  const invoke=(...args)=>spawnSync(process.execPath,[cli,...args],{windowsHide:true,encoding:'utf8'});
  const ok=(...args)=>{
    const result=invoke(...args);assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  const index=fs.readFileSync(path.join(source,'.git','index')), head=git('rev-parse','HEAD');
  const assertSource=()=>{
    assert.deepEqual(fs.readFileSync(path.join(source,'.git','index')),index);
    assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':note.txt').toString(),'STAGED');
    assert.equal(fs.readFileSync(note,'utf8'),'USER DRAFT');
    assert.equal(fs.readFileSync(path.join(source,'untracked.txt'),'utf8'),'existing user work');
  };
  return {root,source,storage,session,invoke,ok,assertSource};
}

test('operator CLI lists a legacy ready session, stops it and restores its workspace preserving source Git state',t=>{
  const f=fixture(t), s=f.session;
  const ready=f.ok('session','status',s.directory);
  assert.equal(ready.sessionId,s.id);assert.equal(ready.directory,s.directory);
  assert.equal(ready.source,f.source);assert.equal(ready.workspace,s.workspace);
  assert.equal(ready.status,'ready');assert.equal(ready.request,null);
  const list=f.ok('session','list','--storage',f.storage);
  assert.equal(list.sessions.length,1);
  assert.equal(list.sessions[0].sessionId,s.id);assert.equal(list.sessions[0].status,'ready');
  s.execute('edit',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  s.execute('new',{operation:'write',path:'new.txt',content:'AI NEW'});
  const stopped=f.ok('session','stop',s.directory);assert.equal(stopped.status,'stopped');
  const restored=f.ok('session','restore',s.directory);assert.equal(restored.status,'restored');
  assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'USER DRAFT');
  assert.equal(fs.existsSync(path.join(s.workspace,'new.txt')),false);
  assert.equal(f.ok('session','status',s.directory).status,'restored');
  assert.equal(f.ok('session','list','--storage',f.storage).sessions[0].status,'restored');
  f.assertSource();
});

for(const [condition,damage] of [
  ['changed',file=>fs.appendFileSync(file,'tampered')],
  ['missing',file=>fs.unlinkSync(file)]
]) {
  test(`operator CLI reports a ${condition} checkpoint while preserving session identity and files`,t=>{
    const f=fixture(t), s=f.session;
    const note=path.join(s.workspace,'note.txt');
    s.execute('edit',{operation:'write',path:'note.txt',content:'AI DRAFT'});
    const audit=fs.readFileSync(s.auditPath);
    damage(s.baselinePath);
    const baseline=fs.existsSync(s.baselinePath)?fs.readFileSync(s.baselinePath):null;

    const status=f.ok('session','status',s.directory);
    const list=f.ok('session','list','--storage',f.storage);
    assert.equal(list.sessions.length,1);
    for(const entry of [status,list.sessions[0]]) {
      assert.equal(entry.sessionId,s.id);
      assert.equal(entry.directory,s.directory);
      assert.equal(entry.source,f.source);
      assert.equal(entry.workspace,s.workspace);
      assert.equal(entry.status,'checkpoint-invalid');
      assert.equal(entry.errorCode,'BASELINE_INTEGRITY');
    }

    const restore=f.invoke('session','restore',s.directory);
    assert.equal(restore.status,1);
    assert.equal(restore.stdout,'');
    assert.match(JSON.parse(restore.stderr).error,/baseline|checkpoint/i);
    assert.equal(fs.readFileSync(note,'utf8'),'AI DRAFT');
    assert.deepEqual(fs.readFileSync(s.auditPath),audit);
    assert.deepEqual(fs.existsSync(s.baselinePath)?fs.readFileSync(s.baselinePath):null,baseline);
    f.assertSource();
  });
}

test('operator CLI does not report an earlier restore as success after checkpoint damage',t=>{
  const f=fixture(t), s=f.session;
  const note=path.join(s.workspace,'note.txt');
  s.execute('edit',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  assert.equal(f.ok('session','restore',s.directory).status,'restored');
  const audit=fs.readFileSync(s.auditPath);
  fs.appendFileSync(s.baselinePath,'tampered');

  const status=f.ok('session','status',s.directory);
  const restore=f.invoke('session','restore',s.directory);
  assert.equal(status.status,'checkpoint-invalid');
  assert.equal(status.errorCode,'BASELINE_INTEGRITY');
  assert.equal(restore.status,1);
  assert.equal(restore.stdout,'');
  assert.deepEqual(fs.readFileSync(s.auditPath),audit);
  assert.equal(fs.readFileSync(note,'utf8'),'USER DRAFT');
  f.assertSource();
});

test('operator CLI refuses restore while a producer owns the run lock',async t=>{
  const f=fixture(t), s=f.session;
  s.execute('edit',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  fs.writeFileSync(path.join(s.directory,'run.json'),JSON.stringify({sessionId:s.id,status:'running'}));
  const marker=path.join(f.root,'producer-ready'), helper=path.join(f.root,'producer.mjs');
  fs.writeFileSync(helper,`import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';
const db=new DatabaseSync(process.argv[2]);db.exec('BEGIN EXCLUSIVE');fs.writeFileSync(process.argv[3],'ready');setInterval(()=>{},1000);`);
  const producer=spawn(process.execPath,[helper,path.join(s.directory,'run-lock.sqlite'),marker],{windowsHide:true,stdio:'ignore'});
  const exited=new Promise((resolve,reject)=>{producer.on('error',reject);producer.on('close',resolve)});
  try {
    const deadline=Date.now()+10000;
    while(!fs.existsSync(marker)){
      assert.equal(producer.exitCode,null);
      assert.ok(Date.now()<deadline,'producer did not acquire run lock');
      await delay(25);
    }
    assert.equal(f.ok('session','status',s.directory).status,'running');
    const baseline=fs.readFileSync(s.baselinePath);
    fs.appendFileSync(s.baselinePath,'tampered');
    try {
      const status=f.ok('session','status',s.directory);
      assert.equal(status.status,'running');
      assert.equal(status.errorCode,'BASELINE_INTEGRITY');
    } finally {
      fs.writeFileSync(s.baselinePath,baseline);
    }
    const restore=f.invoke('session','restore',s.directory);
    assert.equal(restore.status,1);assert.match(restore.stderr,/running|active|stop/i);
    const review=f.invoke('session','review',s.directory);
    assert.equal(review.status,1);assert.match(review.stderr,/running|active|stop/i);
    assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'AI DRAFT');
    assert.equal(fs.existsSync(path.join(s.directory,'recovery.json')),false);
    f.assertSource();
  } finally {
    producer.kill('SIGKILL');
    await exited;
  }
});

test('operator start rejects a source outside HookAI before changing source permissions',{skip:process.platform!=='win32'},t=>{
  const root=fixtureRoot('operator-rejected-');
  const source=fs.mkdtempSync(path.join(process.cwd(),'.operator-source-'));
  t.after(()=>{
    assert.equal(path.dirname(source),process.cwd());
    fs.rmSync(source,{recursive:true,force:true,maxRetries:4,retryDelay:30});
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  fs.writeFileSync(path.join(source,'note.txt'),'user data');
  const request=path.join(root,'request.txt');fs.writeFileSync(request,'Write note.txt in the isolated workspace.');
  const acl=execFileSync('icacls',[source]);
  const result=spawnSync(process.execPath,[cli,'session','start',source,'--request-file',request,'--storage',path.join(root,'sessions')],{windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,1);assert.match(result.stderr,/HookAI|application-owned|source|isolat/i);
  assert.deepEqual(execFileSync('icacls',[source]),acl);
  assert.deepEqual(fs.readdirSync(source),['note.txt']);
  assert.equal(fs.readFileSync(path.join(source,'note.txt'),'utf8'),'user data');
});

test('interrupted producer requires confirmed disconnect before workspace restoration',t=>{
  const f=fixture(t),s=f.session;
  s.execute('edit',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  fs.writeFileSync(path.join(s.directory,'run.json'),JSON.stringify({sessionId:s.id,status:'running'}));
  const connection=path.join(s.directory,'connection.jsonl');
  fs.writeFileSync(connection,JSON.stringify({method:'server/starting'})+'\n');
  assert.equal(f.ok('session','status',s.directory).status,'interrupted');
  const denied=f.invoke('session','restore',s.directory);
  assert.equal(denied.status,1);assert.match(denied.stderr,/confirm|disconnect|producer|exit|safe/i);
  assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'AI DRAFT');
  fs.appendFileSync(connection,JSON.stringify({method:'server/exit',confirmed:true}));
  const tornExit=f.invoke('session','restore',s.directory);
  assert.equal(tornExit.status,1);assert.match(tornExit.stderr,/confirm|exit|incomplete/i);
  assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'AI DRAFT');
  fs.appendFileSync(connection,'\n');
  assert.equal(f.ok('session','restore',s.directory).status,'restored');
  assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'USER DRAFT');
  f.assertSource();
});

test('operator CLI help and invalid options preserve supplied files',t=>{
  const f=fixture(t),s=f.session;
  const audit=fs.readFileSync(s.auditPath),baseline=fs.readFileSync(s.baselinePath);
  const help=f.invoke('--help');assert.equal(help.status,0,help.stderr);
  assert.match(help.stdout,/session start/);assert.match(help.stdout,/session restore/);
  for(const args of [
    ['session','status',s.directory,'extra'],
    ['session','restore',s.directory,'--force'],
    ['session','list','--storage',f.storage,'--unknown','value'],
    ['session','start',f.source,'--unknown','value']
  ]){
    const result=f.invoke(...args);
    assert.equal(result.status,1);
    const error=JSON.parse(result.stderr);
    assert.match(error.error,/Expected|Invalid|requires/);
    assert.equal(result.stdout,'');
  }
  assert.deepEqual(fs.readFileSync(s.auditPath),audit);assert.deepEqual(fs.readFileSync(s.baselinePath),baseline);
  assert.equal(fs.readFileSync(path.join(s.workspace,'note.txt'),'utf8'),'USER DRAFT');
  f.assertSource();
});

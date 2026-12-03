import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const sessionModule=pathToFileURL(fileURLToPath(new URL('../src/session.mjs',import.meta.url))).href;

function fixture(t) {
  const root=fixtureRoot('storage-fault-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
  fs.mkdirSync(source);
  const note=path.join(source,'note.txt'),user=path.join(source,'user.txt');
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  fs.writeFileSync(note,'HEAD');git('init','-q','--template=');git('add','note.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');fs.writeFileSync(user,'EXISTING USER WORK');
  const index=fs.readFileSync(path.join(source,'.git/index')),head=git('rev-parse','HEAD');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}));
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8'});
  const ok=(...args)=>{const result=invoke(...args);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};
  const unchanged=()=>{
    assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),index);assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':note.txt').toString(),'STAGED');
    assert.equal(fs.readFileSync(note,'utf8'),'USER DRAFT');assert.equal(fs.readFileSync(user,'utf8'),'EXISTING USER WORK');
  };
  const runFault=mode=>{
    const worker=path.join(root,'fault-'+mode+'.mjs'),marker=path.join(root,'fault-'+mode+'.json');
    fs.writeFileSync(worker,`import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';
import {createSession} from ${JSON.stringify(sessionModule)};
import {syncBuiltinESMExports} from 'node:module';
const source=${JSON.stringify(source)}, storage=${JSON.stringify(storage)}, mode=${JSON.stringify(mode)};
const write=fs.writeFileSync, append=fs.appendFileSync;
if(mode==='baseline-enospc') {
  fs.writeFileSync=function(file,bytes,...options){
    if(path.basename(String(file))==='baseline.json'){
      write(file,Buffer.from(bytes).subarray(0,12),...options);
      throw Object.assign(new Error('Injected baseline ENOSPC'),{code:'ENOSPC'});
    }
    return write(file,bytes,...options);
  };
}
syncBuiltinESMExports();
let session;
try {
  session=createSession(source,storage);
  write(${JSON.stringify(marker)},JSON.stringify({directory:session.directory}));
  if(mode==='baseline-enospc') throw new Error('Expected baseline failure');
  let failed=false, injectedTail=null, auditBytesAtFault=null;
  fs.appendFileSync=function(file,text,...options){
    if(!failed && path.basename(String(file))==='audit.jsonl' && String(text).includes('"type":"action.executed"')){
      failed=true;
      if(mode==='torn-audit' || mode==='caught-partial-enospc'){
        injectedTail=Buffer.from(String(text).slice(0,Math.floor(String(text).length/2)));
        append(file,injectedTail,...options);
        auditBytesAtFault=fs.readFileSync(file).toString('base64');
        if(mode==='torn-audit') process.kill(process.pid,'SIGKILL');
        throw Object.assign(new Error('Injected partial executed append ENOSPC'),{code:'ENOSPC'});
      }
      append(file,text,...options);
      throw Object.assign(new Error('Injected executed append flush EIO'),{code:'EIO'});
    }
    return append(file,text,...options);
  };
  syncBuiltinESMExports();
  try { session.execute('uncertain-write',{operation:'write',path:'note.txt',content:'AI UNCERTAIN'}); }
  catch(error) {
    assert.throws(()=>session.execute('later-write',{operation:'write',path:'note.txt',content:'LATER'}));
    write(${JSON.stringify(marker)},JSON.stringify({directory:session.directory,error:error.code??error.message,tailBase64:injectedTail?.toString('base64'),auditBytesAtFault}));
    process.exitCode=1;
  }
}catch(error){
  if(mode!=='baseline-enospc') throw error;
  write(${JSON.stringify(marker)},JSON.stringify({error:error.code??error.message}));
  process.exitCode=1;
}`);
    const result=spawnSync(process.execPath,[worker],{windowsHide:true,encoding:'utf8'});
    assert.notEqual(result.status,0,'Injected fault must interrupt the action');
    assert.ok(fs.existsSync(marker),result.stderr);
    return {result,metadata:JSON.parse(fs.readFileSync(marker))};
  };
  return {root,source,storage,ok,invoke,unchanged,runFault};
}

test('partial baseline ENOSPC never exposes a valid new session and preserves an earlier checkpoint',t=>{
  const f=fixture(t),saved=createSession(f.source,f.storage);
  const baseline=fs.readFileSync(saved.baselinePath),entries=fs.readdirSync(f.storage).sort();
  const fault=f.runFault('baseline-enospc');assert.equal(fault.metadata.error,'ENOSPC');
  assert.deepEqual(fs.readdirSync(f.storage).sort(),entries);
  assert.deepEqual(fs.readFileSync(saved.baselinePath),baseline);
  assert.equal(f.ok('status',saved.directory).status,'ready');
  const listed=f.ok('list','--storage',f.storage);
  assert.deepEqual(listed.sessions.map(s=>s.sessionId),[saved.id]);
  assert.equal(f.ok('restore',saved.directory).status,'restored');
  assert.deepEqual(fs.readFileSync(saved.baselinePath),baseline);f.unchanged();
});

for(const mode of ['torn-audit','executed-flush-eio']) {
  test('uncertain action '+mode+' remains recoverable and cannot be committed',t=>{
    const f=fixture(t),fault=f.runFault(mode),directory=fault.metadata.directory;
    assert.equal(fs.readFileSync(path.join(directory,'workspace/note.txt'),'utf8'),'AI UNCERTAIN');
    const status=f.ok('status',directory);
    assert.equal(status.status,'recovery-pending');assert.equal(status.errorCode,'AUDIT_INCOMPLETE');
    const review=f.invoke('review',directory);
    assert.equal(review.status,1);assert.match(review.stderr,/audit|incomplete|recover|uncertain/i);
    assert.equal(fs.existsSync(path.join(directory,'commit-audit.json')),false);
    f.unchanged();
    const restored=f.ok('restore',directory);
    assert.equal(restored.status,'restored');
    assert.equal(fs.readFileSync(path.join(directory,'workspace/note.txt'),'utf8'),'USER DRAFT');
    assert.equal(f.ok('status',directory).status,'restored');
    f.unchanged();
  });
}


function trailingBytes(directory) {
  const bytes=fs.readFileSync(path.join(directory,'audit.jsonl'));
  return bytes.subarray(bytes.lastIndexOf(10)+1);
}
function assertRetained(directory,tail) {
  const digest=createHash('sha256').update(tail).digest('hex');
  assert.deepEqual(fs.readFileSync(path.join(directory,'audit-tail-'+digest+'.bin')),tail);
}

test('caught partial audit ENOSPC leaves the exact tail untouched until a verified restore',t=>{
  const f=fixture(t),fault=f.runFault('caught-partial-enospc'),directory=fault.metadata.directory;
  assert.equal(fault.metadata.error,'ENOSPC');
  const tail=Buffer.from(fault.metadata.tailBase64,'base64');
  assert.ok(tail.length>0);
  assert.deepEqual(fs.readFileSync(path.join(directory,'audit.jsonl')),Buffer.from(fault.metadata.auditBytesAtFault,'base64'));
  assert.deepEqual(trailingBytes(directory),tail);
  const status=f.ok('status',directory);
  assert.equal(status.status,'recovery-pending');assert.equal(status.errorCode,'AUDIT_INCOMPLETE');
  const review=f.invoke('review',directory);assert.equal(review.status,1);
  assert.equal(f.ok('restore',directory).status,'restored');
  assertRetained(directory,tail);
  assert.equal(fs.readFileSync(path.join(directory,'workspace/note.txt'),'utf8'),'USER DRAFT');
  f.unchanged();
});

test('a torn recovery verification append can be retried and retains both audit tails',t=>{
  const f=fixture(t),fault=f.runFault('torn-audit'),directory=fault.metadata.directory;
  const originalTail=Buffer.from(trailingBytes(directory));
  assert.ok(originalTail.length>0);
  const preload=path.join(f.root,'tear-verification.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const append=fs.appendFileSync;let failed=false;
fs.appendFileSync=function(file,text,...options){
  if(!failed && String(file).endsWith('audit.jsonl') && String(text).includes('"type":"recovery.verified"')){
    failed=true;append(file,String(text).slice(0,Math.floor(String(text).length/2)),...options);
    throw Object.assign(new Error('Injected recovery verification append ENOSPC'),{code:'ENOSPC'});
  }
  return append(file,text,...options);
};syncBuiltinESMExports();`);
  const interrupted=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','restore',directory],{windowsHide:true,encoding:'utf8'});
  assert.equal(interrupted.status,1);assert.match(interrupted.stderr,/ENOSPC|verification|audit/i);
  assertRetained(directory,originalTail);
  const verifiedTail=Buffer.from(trailingBytes(directory));
  assert.ok(verifiedTail.length>0);assert.ok(!verifiedTail.equals(originalTail));
  const pending=f.ok('status',directory);
  assert.equal(pending.status,'recovery-pending');assert.equal(pending.errorCode,'AUDIT_INCOMPLETE');
  assert.equal(f.invoke('review',directory).status,1);
  f.unchanged();
  assert.equal(f.ok('restore',directory).status,'restored');
  assertRetained(directory,originalTail);assertRetained(directory,verifiedTail);
  assert.equal(fs.readFileSync(path.join(directory,'workspace/note.txt'),'utf8'),'USER DRAFT');
  assert.equal(f.ok('status',directory).status,'restored');f.unchanged();
});


test('managed CLI refuses startup when session.started audit publication runs out of space',{skip:process.platform!=='win32'},t=>{
  const f=fixture(t),saved=createSession(f.source,f.storage);
  const baseline=fs.readFileSync(saved.baselinePath),entries=fs.readdirSync(f.storage).sort();
  const request=path.join(f.root,'request.txt'),preload=path.join(f.root,'startup-enospc.mjs');
  fs.writeFileSync(request,'Write note.txt in the isolated workspace.');
  fs.writeFileSync(preload,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const append=fs.appendFileSync;
fs.appendFileSync=function(file,text,...options){
  if(String(file).endsWith('audit.jsonl') && String(text).includes('"type":"session.started"')){
    append(file,String(text).slice(0,Math.floor(String(text).length/2)),...options);
    throw Object.assign(new Error('Injected session startup ENOSPC'),{code:'ENOSPC'});
  }
  return append(file,text,...options);
};syncBuiltinESMExports();`);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','start',f.source,
    '--storage',f.storage,'--request-file',request],{windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,1);assert.match(result.stderr,/ENOSPC/);
  assert.ok(!result.stderr.includes('session.created'));assert.equal(result.stdout,'');
  assert.deepEqual(fs.readdirSync(f.storage).sort(),entries);
  assert.deepEqual(f.ok('list','--storage',f.storage).sessions.map(s=>s.sessionId),[saved.id]);
  assert.equal(f.ok('status',saved.directory).status,'ready');
  assert.deepEqual(fs.readFileSync(saved.baselinePath),baseline);f.unchanged();
});

test('legacy torn final line with an appended failure record is retained on restore',t=>{
  const f=fixture(t),session=createSession(f.source,f.storage);
  session.execute('write',{operation:'write',path:'note.txt',content:'AI CHANGE'});
  const tail=Buffer.from('{"type":"action.executed"{"type":"action.failed"}\n');
  fs.appendFileSync(session.auditPath,tail);
  assert.equal(f.ok('status',session.directory).errorCode,'AUDIT_INCOMPLETE');
  assert.equal(f.ok('restore',session.directory).status,'restored');
  assertRetained(session.directory,tail);
  assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'USER DRAFT');
  f.unchanged();
});

test('a legacy sequence gap with an explicit failed action stays recoverable',t=>{
  const f=fixture(t),session=createSession(f.source,f.storage);
  session.execute('write',{operation:'write',path:'note.txt',content:'AI CHANGE'});
  const events=fs.readFileSync(session.auditPath,'utf8').trimEnd().split('\n').map(JSON.parse);
  delete events[0].auditVersion;
  const executed=events.pop();
  events.push({...executed,sequence:executed.sequence+1,type:'action.failed',code:'ENOSPC'});
  fs.writeFileSync(session.auditPath,events.map(event=>JSON.stringify(event)).join('\n')+'\n');
  assert.equal(f.invoke('review',session.directory).status,1);
  assert.equal(f.ok('restore',session.directory).status,'restored');
  assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'USER DRAFT');
  f.unchanged();
});

test('a malformed middle audit record cannot be repaired as a tail',t=>{
  const f=fixture(t),good=createSession(f.source,f.storage),broken=createSession(f.source,f.storage);
  broken.execute('write',{operation:'write',path:'note.txt',content:'AI CHANGE'});
  const [first,...later]=fs.readFileSync(broken.auditPath,'utf8').split('\n');
  const corrupted=[first,'bad committed line',...later].join('\n');
  fs.writeFileSync(broken.auditPath,corrupted);
  const listed=f.ok('list','--storage',f.storage).sessions;
  assert.equal(listed.find(s=>s.sessionId===good.id).status,'ready');
  assert.equal(listed.find(s=>s.sessionId===broken.id).status,'unavailable');
  assert.equal(f.invoke('restore',broken.directory).status,1);
  assert.equal(fs.readFileSync(broken.auditPath,'utf8'),corrupted);
  assert.equal(fs.readFileSync(path.join(broken.workspace,'note.txt'),'utf8'),'AI CHANGE');
  f.unchanged();
});

test('a previously accepted commit cannot be applied while its session audit is incomplete',t=>{
  const f=fixture(t),session=createSession(f.source,f.storage);
  session.execute('write',{operation:'write',path:'note.txt',content:'REVIEWED CHANGE'});
  const {reviewId}=f.ok('review',session.directory);
  const {commit}=f.ok('commit',session.directory,reviewId);
  fs.appendFileSync(session.auditPath,'{"type":"action.requested"');
  const result=f.invoke('apply',session.directory,commit);
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).code,'AUDIT_INCOMPLETE');
  assert.equal(fs.existsSync(path.join(session.directory,'apply-pending.json')),false);
  f.unchanged();
});

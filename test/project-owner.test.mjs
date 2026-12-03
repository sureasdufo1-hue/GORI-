import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {dataRoot} from '../src/storage.mjs';
import {reviewOrCommit} from '../src/review.mjs';

const script=fileURLToPath(new URL('../scripts/session-git.mjs',import.meta.url));

function fixture(t) {
  const root=fixtureRoot('project-owner-'), source=path.join(root,'source');
  fs.mkdirSync(source);
  for(const name of ['a.txt','b.txt']) fs.writeFileSync(path.join(source,name),'user '+name);
  const a=createSession(source,path.join(root,'storage-a'));
  const b=createSession(source,path.join(root,'storage-b'));
  for(const [name,content] of [['a.txt','AI a'],['b.txt','AI b']]) a.execute(name,{operation:'write',path:name,content});
  b.execute('c',{operation:'write',path:'c.txt',content:'AI c'});
  const confirm=session=>reviewOrCommit(session.directory,reviewOrCommit(session.directory).reviewId).commit;
  const commitA=confirm(a),commitB=confirm(b);
  const {origin}=JSON.parse(fs.readFileSync(a.auditPath,'utf8').split('\n')[0]);
  const key=createHash('sha256').update(JSON.stringify([origin.device,origin.inode])).digest('hex');
  const project=path.join(dataRoot,'projects',key), owner=path.join(project,'owner.json');
  t.after(()=>{
    assert.equal(path.dirname(project),path.join(dataRoot,'projects'));
    fs.rmSync(project,{recursive:true,force:true,maxRetries:3,retryDelay:30});
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:30});
  });
  const cli=(session,command,...rest)=>spawnSync(process.execPath,[script,command,session.directory,...rest],{encoding:'utf8',windowsHide:true});
  const ok=result=>{assert.equal(result.status,0,result.stderr);return result;};
  const killAt=boundary=>{
    const preload=path.join(root,'kill.mjs');
    fs.writeFileSync(preload,`import fs from 'node:fs';
const rename=fs.renameSync;
fs.renameSync=function(from,to){
  if(${JSON.stringify(boundary)}==='before-journal' && to===${JSON.stringify(path.join(a.directory,'apply-pending.json'))}) process.kill(process.pid,'SIGKILL');
  const result=rename(from,to);
  if(${JSON.stringify(boundary)}==='after-receipt' && to===${JSON.stringify(path.join(a.directory,'apply-audit.json'))}) process.kill(process.pid,'SIGKILL');
  if(${JSON.stringify(boundary)}==='first-file' && to===${JSON.stringify(path.join(a.directory,'apply-pending.json'))} && JSON.parse(fs.readFileSync(to)).completed.length===1) process.kill(process.pid,'SIGKILL');
  return result;
};`);
    const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script,'apply',a.directory,commitA],{encoding:'utf8',windowsHide:true});
    assert.notEqual(result.status,0);
    assert.equal(JSON.parse(fs.readFileSync(owner)).sessionId,a.id);
  };
  const read=name=>fs.existsSync(path.join(source,name))?fs.readFileSync(path.join(source,name),'utf8'):null;
  return {a,b,commitB,owner,cli,ok,killAt,read,source};
}

test('a killed claim before the first progress journal does not strand the next session',{skip:process.platform!=='win32'},t=>{
  const f=fixture(t);
  f.killAt('before-journal');
  assert.equal(fs.existsSync(path.join(f.a.directory,'apply-pending.json')),false);
  assert.equal(f.read('a.txt'),'user a.txt');
  f.ok(f.cli(f.b,'apply',f.commitB));
  assert.equal(f.read('c.txt'),'AI c');
  assert.equal(f.read('a.txt'),'user a.txt');
  assert.equal(fs.existsSync(f.owner),false);
});

test('a killed process after its applied receipt releases the next session without rolling back success',{skip:process.platform!=='win32'},t=>{
  const f=fixture(t);
  f.killAt('after-receipt');
  assert.equal(fs.existsSync(path.join(f.a.directory,'apply-audit.json')),true);
  assert.equal(fs.existsSync(path.join(f.a.directory,'apply-pending.json')),false);
  f.ok(f.cli(f.b,'apply',f.commitB));
  assert.equal(f.read('a.txt'),'AI a');assert.equal(f.read('b.txt'),'AI b');assert.equal(f.read('c.txt'),'AI c');
  assert.equal(fs.existsSync(f.owner),false);
});

for(const choice of ['keep','restore']) {
  test('an unresolved recovery blocks another session until file resolution '+choice,{skip:process.platform!=='win32'},t=>{
    const f=fixture(t);
    f.killAt('first-file');
    fs.writeFileSync(path.join(f.source,'a.txt'),'new user edit');
    const recovered=f.cli(f.a,'recover-apply');
    assert.equal(recovered.status,2,recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout).conflicts,['a.txt']);
    const rejected=f.cli(f.b,'apply',f.commitB);
    assert.equal(rejected.status,1);assert.match(rejected.stderr,/Pending project recovery/);assert.ok(rejected.stderr.includes(f.a.id));
    assert.equal(f.read('c.txt'),null);assert.equal(f.read('a.txt'),'new user edit');
    const review=JSON.parse(f.ok(f.cli(f.a,'review-conflict','a.txt')).stdout);
    const resolved=JSON.parse(f.ok(f.cli(f.a,'resolve-conflict','a.txt',choice,review.reviewId)).stdout);
    assert.deepEqual(resolved.conflicts,[]);assert.equal(fs.existsSync(f.owner),false);
    f.ok(f.cli(f.b,'apply',f.commitB));
    assert.equal(f.read('c.txt'),'AI c');assert.equal(f.read('a.txt'),choice==='keep'?'new user edit':'user a.txt');
    assert.equal(f.read('b.txt'),'user b.txt');
  });
}

test('registered legacy pending state is adopted across different session storage roots',{skip:process.platform!=='win32'},t=>{
  const f=fixture(t);
  f.killAt('first-file');
  // Reconstruct a pending session that predates the durable project owner.
  fs.unlinkSync(f.owner);
  const rejected=f.cli(f.b,'apply',f.commitB);
  assert.equal(rejected.status,1);assert.match(rejected.stderr,/Pending project recovery/);assert.ok(rejected.stderr.includes(f.a.id));
  assert.equal(JSON.parse(fs.readFileSync(f.owner)).sessionId,f.a.id);
  assert.equal(f.read('c.txt'),null);
  f.ok(f.cli(f.a,'recover-apply'));
  assert.equal(f.read('a.txt'),'user a.txt');
  f.ok(f.cli(f.b,'apply',f.commitB));
  assert.equal(f.read('c.txt'),'AI c');
});

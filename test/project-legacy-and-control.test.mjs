import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {dataRoot} from '../src/storage.mjs';
import {reviewOrCommit} from '../src/review.mjs';

test('session creation rejects project control storage in an AI writable root',t=>{
  const root=fixtureRoot('project-control-path-'), source=path.join(root,'source');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:30}));
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,'a.txt'),'user draft');
  assert.throws(()=>createSession(source,path.join(root,'sessions'),{writableRoots:[path.join(dataRoot,'projects')]}),/project|control|writable root/i);
});

test('an unregistered v2 legacy pending session is found in a shared custom store',{skip:process.platform!=='win32'},t=>{
  const root=fixtureRoot('legacy-project-owner-'), source=path.join(root,'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'a.txt'),'user draft');
  const store=path.join(root,'sessions'), a=createSession(source,store), b=createSession(source,store);
  a.execute('a',{operation:'write',path:'a.txt',content:'AI a'});
  b.execute('b',{operation:'write',path:'b.txt',content:'AI b'});
  const confirm=s=>reviewOrCommit(s.directory,reviewOrCommit(s.directory).reviewId).commit;
  const commitA=confirm(a), commitB=confirm(b);
  const {origin}=JSON.parse(fs.readFileSync(a.auditPath,'utf8').split('\n')[0]);
  const key=createHash('sha256').update(JSON.stringify([origin.device,origin.inode])).digest('hex');
  const project=path.join(dataRoot,'projects',key);
  t.after(()=>{
    assert.equal(path.dirname(project),path.join(dataRoot,'projects'));
    fs.rmSync(project,{recursive:true,force:true,maxRetries:3,retryDelay:30});
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:30});
  });
  const script=fileURLToPath(new URL('../scripts/session-git.mjs',import.meta.url));
  const pending=path.join(a.directory,'apply-pending.json'), preload=path.join(root,'kill.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';const rename=fs.renameSync;
fs.renameSync=function(from,to){const result=rename(from,to);
if(to===${JSON.stringify(pending)}&&JSON.parse(fs.readFileSync(to)).completed.length===1)process.kill(process.pid,'SIGKILL');return result;};`);
  const crashed=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,script,'apply',a.directory,commitA],{windowsHide:true,encoding:'utf8'});
  assert.notEqual(crashed.status,0);
  const old=JSON.parse(fs.readFileSync(pending));old.version=2;delete old.helperVersion;
  fs.writeFileSync(pending,JSON.stringify(old));
  fs.unlinkSync(path.join(project,'owner.json'));
  fs.unlinkSync(path.join(project,'sessions',a.id+'.json'));
  const cli=(session,command,...args)=>spawnSync(process.execPath,[script,command,session.directory,...args],{windowsHide:true,encoding:'utf8'});
  const blocked=cli(b,'apply',commitB);
  assert.equal(blocked.status,1);assert.match(blocked.stderr,/Pending project recovery/);assert.ok(blocked.stderr.includes(a.id));
  assert.equal(fs.existsSync(path.join(source,'b.txt')),false);
  const recovered=cli(a,'recover-apply');assert.equal(recovered.status,0,recovered.stderr);
  assert.equal(fs.readFileSync(path.join(source,'a.txt'),'utf8'),'user draft');
  const retried=cli(b,'apply',commitB);assert.equal(retried.status,0,retried.stderr);
  assert.equal(fs.readFileSync(path.join(source,'b.txt'),'utf8'),'AI b');
});

test('session creation rejects an original project inside manager control storage',t=>{
  const root=fixtureRoot('control-source-'),control=path.join(dataRoot,'projects','source-'+randomUUID());
  fs.mkdirSync(control);
  t.after(()=>{fs.rmdirSync(control);fs.rmSync(root,{recursive:true,force:true});});
  assert.throws(()=>createSession(control,path.join(root,'sessions')),/control storage.*overlap/i);
});

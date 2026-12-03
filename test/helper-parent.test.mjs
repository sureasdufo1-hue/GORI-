import {spawnSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const helper=fileURLToPath(new URL('../src/helpers/3/restore-reviewed.ps1',import.meta.url));
const version3={skip:process.platform!=='win32'};

function fixture(t) {
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'guarded-parent-')));
  const root=path.join(base,'project');
  const parent=path.join(root,'nested');
  fs.mkdirSync(parent,{recursive:true});
  const ticket=path.join(base,'write-ticket');
  const nonce='test-request';
  fs.writeFileSync(ticket,nonce);
  const rootIdentity=identity(root);
  t.after(()=>{
    const relative=path.relative(fs.realpathSync(os.tmpdir()),base);
    assert.match(relative,/^guarded-parent-[^\\/]+$/);
    fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
  });
  function run(file,next,extra={}) {
    const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    return spawnSync(shell,['-NoProfile','-NonInteractive','-File',helper],{windowsHide:true,encoding:'utf8',
      input:JSON.stringify({protocol:3,root:path.toNamespacedPath(root),rootIdentity,
        parentIdentities:[identity(parent)],file:path.toNamespacedPath(file),identity:null,hash:null,
        next:next===null?null:Buffer.from(next).toString('base64'),ticket,nonce,...extra})
    });
  }
  return {base,root,parent,run};
}

function identity(directory) {
  const stat=fs.statSync(directory,{bigint:true});
  return [stat.dev,stat.ino].join('/');
}

test('guarded nested write and deletion preserve the reviewed file identity',version3,t=>{
  const {parent,run}=fixture(t);
  const file=path.join(parent,'notes.txt');
  const created=run(file,'first');
  assert.equal(created.status,0,created.stderr);
  const stat=fs.statSync(file,{bigint:true});
  const stamp=[stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs].join('/');
  const hash=createHash('sha256').update('first').digest('hex');
  assert.equal(created.stdout.trim(),stamp);
  const updated=run(file,'second',{identity:stamp,hash});
  assert.equal(updated.status,0,updated.stderr);
  assert.equal(fs.readFileSync(file,'utf8'),'second');
  const deleted=run(file,null,{identity:updated.stdout.trim(),hash:createHash('sha256').update('second').digest('hex')});
  assert.equal(deleted.status,0,deleted.stderr);
  assert.equal(fs.existsSync(file),false);
});

test('guarded creation refuses a stale root or parent identity',version3,t=>{
  const {base,root,parent,run}=fixture(t);
  const file=path.join(parent,'notes.txt');
  const wrong=identity(base);
  for(const expectation of [{rootIdentity:wrong},{parentIdentities:[identity(root)]}]){
    const result=run(file,'new',{...expectation});
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/directory identity changed/i);
    assert.equal(fs.existsSync(file),false);
  }
});

test('guarded creation refuses a junction even when its resolved identity matches',version3,t=>{
  const {base,root,run}=fixture(t);
  const ordinary=path.join(base,'other-folder');
  fs.mkdirSync(ordinary);
  const junction=path.join(root,'shortcut');
  fs.symlinkSync(ordinary,junction,'junction');
  const result=run(path.join(junction,'notes.txt'),'new',{parentIdentities:[identity(ordinary)]});
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/reparse|directory type/i);
  assert.deepEqual(fs.readdirSync(ordinary),[]);
});

test('a file in the project root uses an empty parent identity list',version3,t=>{
  const {root,run}=fixture(t);
  const file=path.join(root,'top.txt');
  const result=run(file,'new',{parentIdentities:[]});
  assert.equal(result.status,0,result.stderr);
  assert.equal(fs.readFileSync(file,'utf8'),'new');
});

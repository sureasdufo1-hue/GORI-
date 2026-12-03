import {spawnSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {restoreReviewed,requireHelper,currentHelperVersion} from '../src/restore-reviewed.mjs';

test('guarded restore creates exclusively and deletes only a reviewed regular file',{skip:process.platform!=='win32'},t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'reviewed-file-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'user.txt'), bytes=Buffer.from('user bytes');
  restoreReviewed(file,null,null,bytes,directory);
  assert.throws(()=>restoreReviewed(file,null,null,Buffer.alloc(0),directory),/stopped/i);
  const st=fs.statSync(file,{bigint:true});
  const identity=[st.dev,st.ino,st.ctimeNs,st.mtimeNs].join('/');
  const hash=createHash('sha256').update(bytes).digest('hex');
  const writer=fs.openSync(file,'r+');
  try {
    assert.throws(()=>restoreReviewed(file,identity,hash,null,directory),/stopped/i);
    assert.deepEqual(fs.readFileSync(file),bytes);
  } finally { fs.closeSync(writer); }
  restoreReviewed(file,identity,hash,null,directory);
  assert.equal(fs.existsSync(file),false);
});
test('a delayed helper cannot write after its manager request has been retired',{skip:process.platform!=='win32'},t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'retired-write-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'late.txt');
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const helper=requireHelper(currentHelperVersion);
  const ticket=path.join(directory,'write-ticket');
  fs.writeFileSync(ticket,'new request');
  const result=spawnSync(shell,['-NoProfile','-NonInteractive','-File',helper],{windowsHide:true,encoding:'utf8',
    input:JSON.stringify({protocol:2,file,identity:null,hash:null,next:'YQ==',ticket,nonce:'retired request'})});
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/request retired/i);
  assert.ok(!fs.existsSync(file));
});

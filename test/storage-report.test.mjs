import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {fixtureRoot,dataRoot} from '../src/session.mjs';

function fixture(t) {
  const root=fixtureRoot('storage-report-'),storage=path.join(root,'sessions');
  t.after(()=>{
    assert.equal(path.dirname(root),path.join(dataRoot,'fixtures'));assert.ok(path.basename(root).startsWith('storage-report-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  return {root,storage};
}
test('storage reporting counts ordinary session and staging bytes without exposing paths or reading content',async t=>{
  const f=fixture(t),{getStorageReport}=await import('../src/storage-report.mjs');
  const id='11111111-1111-4111-8111-111111111111',workspace=path.join(f.storage,id,'workspace');
  fs.mkdirSync(workspace,{recursive:true});fs.mkdirSync(path.join(f.storage,'.creating-fixture'));
  const files=[['metadata.txt','abc'],[id+'/audit.jsonl','12345'],[id+'/workspace/private-name.txt','1234567'],['.creating-fixture/pending','xy']];
  for(const [name,bytes]of files)fs.writeFileSync(path.join(f.storage,name),bytes);
  const report=getStorageReport({storage:f.storage});
  assert.equal(report.managedRoot,dataRoot);assert.equal(report.sessionStorage,f.storage);
  assert.deepEqual(report.usage,{sessions:1,files:4,bytes:17,complete:true,skipped:0});
  assert.equal(report.disk.status,'available');assert.ok(report.disk.freeBytes>0);assert.ok(report.disk.totalBytes>=report.disk.freeBytes);
  assert.ok(!JSON.stringify(report).includes('private-name.txt'));assert.ok(!JSON.stringify(report).includes('1234567'));
  for(const [name,bytes]of files)assert.equal(fs.readFileSync(path.join(f.storage,name),'utf8'),bytes);
});
test('first-run storage query creates no files and bounds traversal',async t=>{
  const f=fixture(t),{getStorageReport}=await import('../src/storage-report.mjs');
  const empty=getStorageReport({storage:f.storage});assert.equal(fs.existsSync(f.storage),false);
  assert.deepEqual(empty.usage,{sessions:0,files:0,bytes:0,complete:true,skipped:0});assert.equal(empty.disk.status,'available');
  fs.mkdirSync(f.storage);for(const name of ['a','b','c','d'])fs.writeFileSync(path.join(f.storage,name),'123');
  const limited=getStorageReport({storage:f.storage,entryLimit:2});
  assert.equal(limited.usage.complete,false);assert.equal(limited.usage.files,2);assert.equal(limited.usage.bytes,6);
  assert.throws(()=>getStorageReport({storage:f.storage,entryLimit:10001}),/limit/i);
});
test('storage report skips links and hardlinks and rejects a storage alias',async t=>{
  const f=fixture(t),{getStorageReport}=await import('../src/storage-report.mjs');
  fs.mkdirSync(f.storage);const elsewhere=path.join(f.root,'elsewhere');fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere,'outside.txt'),'OUTSIDE CONTENT');
  fs.symlinkSync(elsewhere,path.join(f.storage,'linked'),process.platform==='win32'?'junction':'dir');
  fs.linkSync(path.join(elsewhere,'outside.txt'),path.join(f.storage,'hardlink.txt'));
  const report=getStorageReport({storage:f.storage});
  assert.deepEqual(report.usage,{sessions:0,files:0,bytes:0,complete:false,skipped:2});
  assert.ok(!JSON.stringify(report).includes('outside.txt'));assert.ok(!JSON.stringify(report).includes('OUTSIDE CONTENT'));
  const alias=path.join(f.root,'alias');fs.symlinkSync(f.storage,alias,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>getStorageReport({storage:alias}),/alias|link|canonical/i);
});

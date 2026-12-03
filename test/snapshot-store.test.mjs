import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createSession,fixtureRoot,restoreSavedSession} from '../src/session.mjs';
import {parseBaselineEntries,verifyBaselineIntegrity} from '../src/snapshot-store.mjs';
import {sessionStatus} from '../src/operator-session.mjs';

test('CAS baseline deduplicates identical blobs, restores files, and detects blob tampering',()=>{
  const root=fixtureRoot('cas-snapshot-');
  const source=path.join(root,'source');
  const storage=path.join(root,'sessions');
  fs.mkdirSync(path.join(source,'sub'),{recursive:true});
  fs.writeFileSync(path.join(source,'a.txt'),'IDENTICAL CONTENT\n');
  fs.writeFileSync(path.join(source,'sub','b.txt'),'IDENTICAL CONTENT\n');
  fs.writeFileSync(path.join(source,'c.txt'),'DIFFERENT CONTENT\n');

  try {
    const session=createSession(source,storage);
    const rawBaseline=fs.readFileSync(session.baselinePath,'utf8');
    const manifest=JSON.parse(rawBaseline);

    assert.equal(manifest.version,2);
    assert.equal(manifest.storage,'cas');
    assert.equal(manifest.entries.filter(e=>e.type==='file').length,3);

    // Identical files share one blob in blobs/
    const aEntry=manifest.entries.find(e=>e.path==='a.txt');
    const bEntry=manifest.entries.find(e=>e.path==='sub/b.txt');
    assert.equal(aEntry.sha256,bEntry.sha256);

    const parsed=parseBaselineEntries(session.directory,rawBaseline);
    assert.equal(Buffer.from(parsed.find(e=>e.path==='a.txt').content,'base64').toString('utf8'),'IDENTICAL CONTENT\n');

    // Modify workspace and restore from CAS baseline
    session.execute('call-1',{operation:'write',path:'a.txt',content:'CHANGED\n'});
    assert.equal(fs.readFileSync(path.join(session.workspace,'a.txt'),'utf8'),'CHANGED\n');
    restoreSavedSession(session.directory);
    assert.equal(fs.readFileSync(path.join(session.workspace,'a.txt'),'utf8'),'IDENTICAL CONTENT\n');

    // Tamper with a CAS blob -> integrity check fails and sessionStatus flags checkpoint-invalid
    const blobPath=path.join(session.directory,'blobs',aEntry.sha256.slice(0,2),aEntry.sha256);
    fs.writeFileSync(blobPath,'TAMPERED!');
    const start=JSON.parse(fs.readFileSync(session.auditPath,'utf8').split('\n')[0]);
    assert.equal(verifyBaselineIntegrity(session.directory,start.baselineHash),false);
    const status=sessionStatus(session.directory);
    assert.equal(status.status,'checkpoint-invalid');
    assert.equal(status.errorCode,'BASELINE_INTEGRITY');
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

test('inline v1 baseline remains backward compatible',()=>{
  const root=fixtureRoot('inline-snapshot-');
  const source=path.join(root,'source');
  const storage=path.join(root,'sessions');
  fs.mkdirSync(source,{recursive:true});
  fs.writeFileSync(path.join(source,'legacy.txt'),'LEGACY\n');
  try {
    const session=createSession(source,storage,{snapshotFormat:'inline'});
    const manifest=JSON.parse(fs.readFileSync(session.baselinePath,'utf8'));
    assert.equal(Array.isArray(manifest),true);
    session.execute('call-1',{operation:'write',path:'legacy.txt',content:'EDITED\n'});
    restoreSavedSession(session.directory);
    assert.equal(fs.readFileSync(path.join(session.workspace,'legacy.txt'),'utf8'),'LEGACY\n');
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

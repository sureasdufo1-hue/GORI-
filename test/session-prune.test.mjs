import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {pruneSessions} from '../src/session-prune.mjs';
import {acquireRunLock} from '../src/run-lock.mjs';
import {listenDashboard} from '../src/dashboard-server.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));

function makeSource(root,name='source') {
  const dir=path.join(root,name);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'note.txt'),'INITIAL\n');
  return dir;
}

function markStatus(sessionDir,sessionId,status,updatedAt) {
  fs.writeFileSync(path.join(sessionDir,'run.json'),JSON.stringify({
    sessionId,status,updatedAt:updatedAt??new Date().toISOString(),errorCode:null
  }));
}

test('pruneSessions protects active, pending-apply, recovery-pending and unreviewed sessions while pruning eligible ones',async()=>{
  const root=fixtureRoot('prune-test-');
  const storage=path.join(root,'sessions');
  fs.mkdirSync(storage,{recursive:true});
  try {
    const source=makeSource(root);
    const oldTime='2025-01-01T00:00:00.000Z';
    const recentTime='2026-12-02T00:00:00.000Z';
    const now=Date.parse('2026-12-03T00:00:00.000Z');

    // 1. Old completed session with no unreviewed changes -> prunable
    const sCompletedOld=createSession(source,storage);
    markStatus(sCompletedOld.directory,sCompletedOld.id,'completed',oldTime);

    // 2. Recent completed session -> kept when olderThanDays=7 or keepLatest=1
    const sCompletedRecent=createSession(source,storage);
    markStatus(sCompletedRecent.directory,sCompletedRecent.id,'completed',recentTime);

    // 3. Completed session with unreviewed change -> protected unless includeUnreviewed=true
    const sUnreviewed=createSession(source,storage);
    sUnreviewed.execute('call-1',{operation:'write',path:'note.txt',content:'MODIFIED\n'});
    markStatus(sUnreviewed.directory,sUnreviewed.id,'completed',oldTime);

    // 4. Session with apply-pending.json -> always protected
    const sApplyPending=createSession(source,storage);
    markStatus(sApplyPending.directory,sApplyPending.id,'completed',oldTime);
    fs.writeFileSync(path.join(sApplyPending.directory,'apply-pending.json'),'{}');

    // 5. Session with recovery.json -> always protected
    const sRecovery=createSession(source,storage);
    markStatus(sRecovery.directory,sRecovery.id,'failed',oldTime);
    fs.writeFileSync(path.join(sRecovery.directory,'recovery.json'),'{}');

    // 6. Running session holding run lock -> always protected
    const sRunning=createSession(source,storage);
    markStatus(sRunning.directory,sRunning.id,'running',oldTime);
    const lock=acquireRunLock(sRunning.directory);
    try {
      // Dry run first
      const dry=pruneSessions({storage,olderThanDays:7,dryRun:true,now});
      assert.equal(dry.dryRun,true);
      assert.deepEqual(dry.pruned.map(x=>x.sessionId),[sCompletedOld.id]);
      assert.deepEqual(dry.kept.map(x=>x.sessionId),[sCompletedRecent.id]);
      assert.equal(dry.kept[0].reason,'recent');
      assert.ok(dry.freedBytes>0);
      assert.equal(fs.existsSync(sCompletedOld.directory),true);

      const skippedMap=new Map(dry.skipped.map(x=>[x.sessionId,x.reason]));
      assert.equal(skippedMap.get(sUnreviewed.id),'unreviewed-changes');
      assert.equal(skippedMap.get(sApplyPending.id),'apply-pending');
      assert.equal(skippedMap.get(sRecovery.id),'recovery-pending');
      assert.equal(skippedMap.get(sRunning.id),'running');

      // Real prune
      const actual=pruneSessions({storage,olderThanDays:7,dryRun:false,now});
      assert.equal(actual.dryRun,false);
      assert.deepEqual(actual.pruned.map(x=>x.sessionId),[sCompletedOld.id]);
      assert.equal(fs.existsSync(sCompletedOld.directory),false);
      assert.equal(fs.existsSync(sCompletedRecent.directory),true);
      assert.equal(fs.existsSync(sUnreviewed.directory),true);
      assert.equal(fs.existsSync(sApplyPending.directory),true);
      assert.equal(fs.existsSync(sRecovery.directory),true);
      assert.equal(fs.existsSync(sRunning.directory),true);

      // CLI dry-run with --include-unreviewed and --keep-latest 1
      const cliOut=JSON.parse(execFileSync(process.execPath,[
        cli,'session','prune','--storage',storage,'--keep-latest','1','--include-unreviewed','--dry-run'
      ],{encoding:'utf8',windowsHide:true}));
      assert.equal(cliOut.dryRun,true);
      assert.deepEqual(cliOut.kept.map(x=>x.sessionId),[sCompletedRecent.id]);
      assert.deepEqual(cliOut.pruned.map(x=>x.sessionId),[sUnreviewed.id]);
    } finally {
      lock.close();
    }

    // Dashboard POST /api/storage/prune
    const {server,url}=await listenDashboard({storage,port:0});
    try {
      const boot=await fetch(url+'/api/bootstrap').then(r=>r.json());
      const res=await fetch(url+'/api/storage/prune',{
        method:'POST',
        headers:{'Content-Type':'application/json','Origin':url,'X-HookAI-Token':boot.csrfToken},
        body:JSON.stringify({keepLatest:1,includeUnreviewed:true,dryRun:false})
      });
      assert.equal(res.status,200);
      const body=await res.json();
      assert.deepEqual(body.pruned.map(x=>x.sessionId),[sUnreviewed.id]);
      assert.equal(fs.existsSync(sUnreviewed.directory),false);
      assert.equal(fs.existsSync(sCompletedRecent.directory),true);
    } finally {
      await new Promise(resolve=>server.close(resolve));
    }
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

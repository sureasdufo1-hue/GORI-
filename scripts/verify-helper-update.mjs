import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

export function verifyUpdate({root,session,commit,scenario,before,state,write}) {
  const shipped=fileURLToPath(new URL('../src/',import.meta.url));
  const app=path.join(root,'manager'), src=path.join(app,'src'), scripts=path.join(app,'scripts');
  fs.cpSync(shipped,src,{recursive:true});
  fs.mkdirSync(scripts);
  const cli=path.join(scripts,'session-git.mjs');
  fs.copyFileSync(fileURLToPath(new URL('./session-git.mjs',import.meta.url)),cli);
  const catalog=path.join(src,'write-helpers.json');
  assert.ok(fs.existsSync(catalog),'manager must ship a versioned helper catalog');
  const current=JSON.parse(fs.readFileSync(catalog)), previous={current:'1',releases:{'1':current.releases['1']}};
  fs.writeFileSync(catalog,JSON.stringify(previous));
  const v1=path.join(src,'helpers','1'), v2=path.join(src,'helpers','2');
  const incoming=path.join(app,'incoming');
  fs.renameSync(v2,incoming);
  const publisher=fileURLToPath(new URL('./publish-write-helpers.mjs',import.meta.url));
  const publish=()=>{
    const result=spawnSync(process.execPath,[publisher,src],{encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  const trace=path.join(root,'helper-calls.jsonl'), pending=path.join(session.directory,'apply-pending.json');
  const preload=path.join(root,'update-boundary.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';import cp from 'node:child_process';import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawnSync, rename=fs.renameSync;
cp.spawnSync=function(cmd,args,opts) {
  const script=args?.find(a=>String(a).endsWith('restore-reviewed.ps1'));
  if(script) fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({command:process.argv[2],version:path.basename(path.dirname(script))})+'\\n');
  return spawn(cmd,args,opts);
};syncBuiltinESMExports();
fs.renameSync=function(from,to) {
  const result=rename(from,to);
  if(process.argv[2]==='apply' && to===${JSON.stringify(pending)}) {
    const j=JSON.parse(fs.readFileSync(to));
    if(j.completed.length===1 && ${scenario==='update-during'} && !fs.existsSync(${JSON.stringify(v2)})) {
      cp.execFileSync(process.execPath,[${JSON.stringify(publisher)},${JSON.stringify(src)}],{windowsHide:true});
    }
    if(j.completed.length===2 && ${scenario==='update-restart'}) process.kill(process.pid,'SIGKILL');
  }
  return result;
};`);
  const run=(...args)=>spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,args[0],session.directory,...args.slice(1)],{encoding:'utf8',windowsHide:true});
  const calls=()=>fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse);
  const applied=run('apply',commit);
  if(scenario==='update-during') {
    assert.equal(applied.status,0,applied.stderr);
    assert.equal(JSON.parse(fs.readFileSync(catalog)).current,'2');
    assert.deepEqual(calls().map(c=>c.version),['1','1','1']);
    const after=state();assert.deepEqual(after,{...before,a:'AI A',b:null,c:'AI C'});
    return {publishedAfter:'a.txt',catalogAfter:current.current,receipt:JSON.parse(applied.stdout),calls:calls(),exit:applied.status,after};
  }
  assert.notEqual(applied.status,0);
  assert.deepEqual(state(),{...before,a:'AI A',b:null});
  const original=fs.readFileSync(pending);
  const journal=JSON.parse(original);
  assert.equal(journal.version,3);assert.equal(journal.helperVersion,'1');
  const published=publish();
  write('a.txt','user edit after crash');
  const partial=state(), count=calls().length;
  const unavailable=path.join(app,'unavailable');
  fs.renameSync(v1,unavailable);
  const missing=run('recover-apply');
  assert.equal(missing.status,1);assert.match(missing.stderr,/helper 1/i);
  assert.equal(calls().length,count);assert.deepEqual(fs.readFileSync(pending),original);
  assert.deepEqual(state(),partial);
  const reinstalled=publish();
  const recovered=run('recover-apply');
  assert.equal(recovered.status,2,recovered.stderr);
  const report=JSON.parse(recovered.stdout);
  assert.deepEqual(report.restored,['b.txt']);assert.deepEqual(report.conflicts,['a.txt']);
  const after=state();assert.deepEqual(after,{...before,a:'user edit after crash'});
  assert.deepEqual(calls().slice(count).map(c=>c.version),['1']);
  // Reconstruct the format emitted by the previous manager in this isolated fixture.
  const legacy=JSON.parse(original);legacy.version=2;delete legacy.helperVersion;
  fs.writeFileSync(pending,JSON.stringify(legacy));
  fs.unlinkSync(path.join(session.source,'b.txt'));
  const migrated=run('recover-apply');
  assert.equal(migrated.status,2,migrated.stderr);
  assert.deepEqual(JSON.parse(migrated.stdout).restored,['b.txt']);
  assert.deepEqual(state(),after);
  return {published,reinstalled,crashExit:applied.status,journalVersion:journal.version,helperVersion:journal.helperVersion,
    missing:{exit:missing.status,message:missing.stderr.trim(),writes:0,partial},report,after,legacyReport:JSON.parse(migrated.stdout),calls:calls()};
}

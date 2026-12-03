import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {requestApproval,readDecision,decideApproval} from '../src/approval-store.mjs';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const processJob=pathToFileURL(fileURLToPath(new URL('../src/process-job.mjs',import.meta.url))).href;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('kernel producer ownership blocks live descendants and permits recovery after manager death with a torn log',{skip:process.platform!=='win32'},async t=>{
  const root=fixtureRoot('process-job-'),source=path.join(root,'source');
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,'note.txt'),'USER DRAFT');
  const storage=path.join(root,'sessions');
  const sessionPathLength=path.join(storage,'0'.repeat(36)).length;
  const session=createSession(source,path.join(storage,'x'.repeat(Math.max(1,233-sessionPathLength))));
  assert.ok(session.directory.length>=234);
  session.execute('before-run',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  const heartbeat=path.join(root,'heartbeat'),writerInfo=path.join(root,'writer.json'),ready=path.join(root,'manager.json');
  const writer=path.join(root,'writer.cjs'),producer=path.join(root,'producer.cjs'),worker=path.join(root,'manager.mjs');
  fs.writeFileSync(writer,`const fs=require('node:fs');const [heartbeat,info]=process.argv.slice(2);
fs.writeFileSync(info,JSON.stringify({pid:process.pid}));let count=0;
fs.writeFileSync(heartbeat,String(count));const loop=setInterval(()=>{
  try{fs.writeFileSync(heartbeat,String(++count));}catch{clearInterval(loop);process.exit(0);}
},100);setTimeout(()=>{clearInterval(loop);process.exit(0)},60000);`);
  fs.writeFileSync(producer,`const cp=require('node:child_process');
const child=cp.spawn(process.execPath,process.argv.slice(2),{detached:true,stdio:'ignore',windowsHide:true});
child.unref();setInterval(()=>{},1000);`);
  fs.writeFileSync(worker,`import fs from 'node:fs';
import {prepareProducerJob} from ${JSON.stringify(processJob)};
const job=await prepareProducerJob(${JSON.stringify(session.directory)});
const producer=job.spawn(process.execPath,${JSON.stringify([producer,writer,heartbeat,writerInfo])},{cwd:${JSON.stringify(session.workspace)}});
producer.on('error',error=>{console.error(error);process.exit(1)});
fs.writeFileSync(${JSON.stringify(ready)},JSON.stringify({managerPid:process.pid,job:job.name}));
const keepAlive=setInterval(()=>{},1000);
process.on('SIGTERM',async()=>{clearInterval(keepAlive);await job.terminate();process.exit(0)});
`);
  const manager=spawn(process.execPath,[worker],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let output='';manager.stdout.on('data',b=>output+=b);manager.stderr.on('data',b=>output+=b);
  const exited=new Promise((resolve,reject)=>{manager.on('error',reject);manager.on('close',resolve)});
  const deadline=Date.now()+30000;
  t.after(()=>{
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  });
  try {
    while(!fs.existsSync(ready) || !fs.existsSync(writerInfo) || !fs.existsSync(heartbeat) || Number(fs.readFileSync(heartbeat,'utf8'))<2) {
      assert.equal(manager.exitCode,null,'manager failed before producer readiness: '+output);
      assert.ok(Date.now()<deadline,'detached producer did not establish a progressing heartbeat');
      await sleep(30);
    }
    const identity=JSON.parse(fs.readFileSync(ready));
    assert.equal(identity.managerPid,manager.pid);assert.ok(identity.job);
    const writerPid=JSON.parse(fs.readFileSync(writerInfo)).pid;assert.notEqual(writerPid,manager.pid);
    // There is deliberately no manager SQLite lock, and the direct producer
    // shares no standard streams with its writer. The detached descendant must still forbid recovery.
    assert.ok(!fs.existsSync(path.join(session.directory,'run-lock.sqlite')));
    const connection=path.join(session.directory,'connection.jsonl');
    fs.writeFileSync(connection,'{"method":"server/starting"}\n{"method":"server/exit"');
    const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8'});
    for(const command of ['restore','review']) {
      const blocked=invoke(command,session.directory);
      assert.equal(blocked.status,1);assert.match(blocked.stderr,/active|running|producer|job|process tree/i);
    }
    assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'AI DRAFT');
    const pending=requestApproval(session.directory,{
      sessionId:session.id,actionId:'sample-pending-request',approvalId:randomUUID(),
      workspaceHash:'a'.repeat(64),requestHash:'b'.repeat(64),expiresAt:new Date(Date.now()+120000).toISOString(),
      request:{tool:'controlled_file',operation:'delete',path:'note.txt'}
    });
    assert.equal(pending.status,'pending');
    assert.ok(manager.kill('SIGKILL'),'the owned manager must be terminated');
    await exited;
    const {assertManagedProducerStopped}=await import(processJob);
    let drained=false;
    while(!drained) {
      try { drained=assertManagedProducerStopped(session.directory)===true; } catch {}
      assert.ok(Date.now()<deadline,'kernel producer job did not drain after manager death');
      if(!drained) await sleep(30);
    }
    const afterExit=fs.readFileSync(heartbeat,'utf8');
    await sleep(250);
    assert.equal(fs.readFileSync(heartbeat,'utf8'),afterExit);
    const restored=invoke('restore',session.directory);assert.equal(restored.status,0,restored.stderr);
    assert.equal(JSON.parse(restored.stdout).status,'restored');
    assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'USER DRAFT');
    assert.equal(fs.readFileSync(path.join(source,'note.txt'),'utf8'),'USER DRAFT');
    assert.equal(fs.readFileSync(heartbeat,'utf8'),afterExit);
    assert.equal(readDecision(session.directory,pending.approvalId).status,'cancelled');
    assert.throws(()=>decideApproval(session.directory,pending.approvalId,'approve'),/finished|terminal|cancel|stop/i);
  } finally {
    if(manager.exitCode===null) manager.kill('SIGKILL');
    await exited;
  }
});


test('a prepared producer lease cannot launch after fresh-process restoration revokes it',{skip:process.platform!=='win32'},async t=>{
  const root=fixtureRoot('process-job-delayed-'),source=path.join(root,'source');
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,'note.txt'),'USER DRAFT');
  const session=createSession(source,path.join(root,'sessions'));
  session.execute('change',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:50}));
  const {prepareProducerJob}=await import(processJob);
  const job=await prepareProducerJob(session.directory);
  const marker=path.join(root,'unexpected-producer');
  const lease=JSON.parse(fs.readFileSync(path.join(session.directory,'producer-job.json'),'utf8'));
  const binary=path.join(session.directory,lease.helperFile),ticket=path.join(session.directory,'producer-launch.ticket');
  const nonce=fs.readFileSync(ticket,'utf8');
  const identity=spawnSync(binary,['identity',String(process.pid)],{windowsHide:true,encoding:'utf8'});
  assert.equal(identity.status,0,identity.stderr);assert.match(identity.stdout.trim(),/^\d+$/);
  const nativeLaunch=['run',job.name,String(process.pid),identity.stdout.trim(),ticket,nonce,process.execPath,
    '-e',"require('node:fs').writeFileSync(process.argv[1],'native late writer')",marker];
  try {
    const restored=spawnSync(process.execPath,[cli,'session','restore',session.directory],{windowsHide:true,encoding:'utf8'});
    assert.equal(restored.status,0,restored.stderr);assert.equal(JSON.parse(restored.stdout).status,'restored');
    let refused=false;
    try {
      const child=job.spawn(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'late writer')",marker],{cwd:session.workspace});
      const result=await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(new Error('Delayed producer refusal timed out')),10000);
        child.once('error',error=>{clearTimeout(timeout);resolve({error});});
        child.once('close',code=>{clearTimeout(timeout);resolve({code});});
      });
      refused=Boolean(result.error || result.code!==0);
    } catch(error) {
      assert.match(error.message,/lease|retir|revok|recover|stale|cancel|closed|ENOENT/i);refused=true;
    }
    assert.equal(refused,true);
    const native=spawnSync(binary,nativeLaunch,{cwd:session.workspace,windowsHide:true,encoding:'utf8',timeout:10000});
    assert.equal(native.status,1,native.stderr);
    assert.ok(native.stderr.includes('producer-launch.ticket') || /launch ticket|revoked|retired/i.test(native.stderr),native.stderr);
    assert.equal(fs.existsSync(marker),false);
    assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'USER DRAFT');
    assert.equal(fs.readFileSync(path.join(source,'note.txt'),'utf8'),'USER DRAFT');
  } finally { try { await job.terminate(); } catch {} }
});


test('a modified producer supervisor blocks recovery despite a completed connection log',{skip:process.platform!=='win32'},async t=>{
  const root=fixtureRoot('process-job-integrity-'),source=path.join(root,'source');
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,'note.txt'),'USER DRAFT');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:50}));
  const session=createSession(source,path.join(root,'sessions'));
  session.execute('change',{operation:'write',path:'note.txt',content:'AI DRAFT'});
  const {prepareProducerJob,assertManagedProducerStopped}=await import(processJob);
  await prepareProducerJob(session.directory);
  fs.writeFileSync(path.join(session.directory,'connection.jsonl'),
    JSON.stringify({method:'server/starting'})+'\n'+JSON.stringify({method:'server/exit',confirmed:true})+'\n');
  const leasePath=path.join(session.directory,'producer-job.json');
  const {helperFile,...legacyLease}=JSON.parse(fs.readFileSync(leasePath,'utf8'));
  const legacyBinary=path.join(session.directory,'producer-supervisor.exe');
  fs.renameSync(path.join(session.directory,helperFile),legacyBinary);
  fs.writeFileSync(leasePath,JSON.stringify(legacyLease));
  assert.equal(assertManagedProducerStopped(session.directory),true);
  fs.appendFileSync(legacyBinary,'modified supervisor bytes');
  assert.throws(()=>assertManagedProducerStopped(session.directory),error=>error.code==='CODEX_STOP_UNCONFIRMED');
  const result=spawnSync(process.execPath,[cli,'session','restore',session.directory],{windowsHide:true,encoding:'utf8'});
  assert.equal(result.status,1);assert.match(result.stderr,/CODEX_STOP_UNCONFIRMED|process tree|integrity/i);
  assert.equal(fs.readFileSync(path.join(session.workspace,'note.txt'),'utf8'),'AI DRAFT');
  assert.equal(fs.readFileSync(path.join(source,'note.txt'),'utf8'),'USER DRAFT');
});

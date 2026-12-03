import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot,dataRoot} from '../src/session.mjs';
import {runCodex} from '../src/codex.mjs';

const script=fileURLToPath(new URL('./session-git.mjs',import.meta.url));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

export async function projectProbe(live,scenario,testContext,resumeRoot) {
  const root=resumeRoot?fs.realpathSync(resumeRoot):fixtureRoot('project-coordination-'), source=path.join(root,'source');
  if(resumeRoot) {
    assert.ok(live && path.dirname(root)===path.join(dataRoot,'fixtures') && path.basename(root).startsWith('project-coordination-'));
    assert.equal(fs.readFileSync(path.join(source,'a.txt'),'utf8'),'A USER DRAFT');
    assert.equal(fs.readFileSync(path.join(source,'b.txt'),'utf8'),'B USER DRAFT');
  }
  testContext?.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  if(!resumeRoot) fs.mkdirSync(source);
  const file=name=>path.join(source,name);
  const write=(name,value)=>fs.writeFileSync(file(name),value);
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]).toString().trim();
  if(!resumeRoot) {
    git('init','-q','--template=');
    for(const name of ['a.txt','b.txt']) write(name,'HEAD '+name);
    git('add','a.txt','b.txt');
    git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','Initial');
    for(const name of ['a.txt','b.txt']) write(name,'STAGED '+name);
    git('add','a.txt','b.txt');
    write('a.txt','A USER DRAFT');write('b.txt','B USER DRAFT');write('keep.txt','existing user work');
  }
  const load=store=>{
    const entries=fs.readdirSync(path.join(root,store));assert.equal(entries.length,1);
    const directory=path.join(root,store,entries[0]);
    const start=JSON.parse(fs.readFileSync(path.join(directory,'audit.jsonl'),'utf8').split('\n')[0]);
    assert.equal(start.origin.path,fs.realpathSync(source));
    assert.ok(!fs.existsSync(path.join(directory,'apply-pending.json')));
    assert.ok(!fs.existsSync(path.join(directory,'apply-audit.json')));
    return {id:start.sessionId,directory,source};
  };
  const a=resumeRoot?load('storage-a'):createSession(source,path.join(root,'storage-a'));
  const b=resumeRoot?load('storage-b'):createSession(source,path.join(root,'storage-b'));
  const actionsA=[{operation:'write',path:'a.txt',content:'A AI'},{operation:'write',path:'b.txt',content:'A SECOND AI'}];
  const actionsB=scenario==='concurrent'?[{operation:'write',path:'a.txt',content:'B AI'}]:
    [{operation:'write',path:'b.txt',content:'B AI'},{operation:'write',path:'c.txt',content:'B NEW AI'}];
  const connections=[];
  for(const [session,actions] of [[a,actionsA],[b,actionsB]]) {
    if(live && resumeRoot) connections.push(fs.readFileSync(path.join(session.directory,'connection.jsonl'),'utf8').trim().split('\n').map(JSON.parse));
    else if(live) connections.push(await runCodex(session,{timeoutMs:600000,prompt:'Call controlled_file exactly once for each of these actions, in order. Finish after the results: '+JSON.stringify(actions)}));
    else actions.forEach((action,index)=>session.execute('edit-'+index,action));
  }
  if(live) {
    const threadIds=connections.map(connection=>connection.find(event=>event.method==='thread/start').threadId);
    assert.equal(new Set(threadIds).size,2);
    for(const [index,actions] of [actionsA,actionsB].entries()) {
      assert.equal(connections[index].filter(event=>event.method==='item/tool/call' && event.success).length,actions.length);
      assert.ok(connections[index].some(event=>event.method==='turn/completed' && event.status==='completed'));
    }
  }
  const trace=path.join(root,'helpers.jsonl');
  const ready=path.join(root,'ready'), release=path.join(root,'release');
  const gate=path.join(root,'gate.mjs');
  fs.writeFileSync(gate,`import fs from 'node:fs';import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawnSync, rename=fs.renameSync;
cp.spawnSync=function(command,args,options){
  if(args?.some(arg=>String(arg).endsWith('restore-reviewed.ps1'))) {
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({session:process.argv[3],target:JSON.parse(options.input).file})+'\\n');
  }
  return spawn(command,args,options);
};syncBuiltinESMExports();
fs.renameSync=function(from,to){
  const result=rename(from,to);
  if(process.argv[2]==='apply' && process.argv[3]===${JSON.stringify(a.directory)} && to===${JSON.stringify(path.join(a.directory,'apply-pending.json'))}){
    const journal=JSON.parse(fs.readFileSync(to));
    if(${scenario==='concurrent'} && journal.completed.length===0 && journal.active===null){
      fs.writeFileSync(${JSON.stringify(ready)},'ready');
      const end=Date.now()+45000;
      while(!fs.existsSync(${JSON.stringify(release)})){
        if(Date.now()>end) throw new Error('Fixture release timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
      }
    }
    if(${scenario!=='concurrent'} && journal.completed.length===1) process.kill(process.pid,'SIGKILL');
  }
  return result;
};`);
  const args=(session,command,rest=[])=>['--import',pathToFileURL(gate).href,script,command,session.directory,...rest];
  const cli=(session,command,...rest)=>spawnSync(process.execPath,args(session,command,rest),{encoding:'utf8',windowsHide:true,timeout:90000});
  const ok=result=>{assert.equal(result.status,0,result.stderr||result.stdout);return result;};
  const confirm=session=>{
    const reviewed=ok(cli(session,'review'));
    const token=reviewed.stderr.match(/Review ID: (\w+)/)[1];
    return JSON.parse(ok(cli(session,'commit',token)).stdout).commit;
  };
  const commitA=confirm(a), commitB=confirm(b);
  write('keep.txt','new unrelated user work');
  const indexBefore=fs.readFileSync(file('.git/index'));
  const state=()=>({
    head:git('rev-parse','HEAD'),indexSha256:hash(fs.readFileSync(file('.git/index'))),
    stagedA:git('show',':a.txt'),stagedB:git('show',':b.txt'),
    a:fs.readFileSync(file('a.txt'),'utf8'),b:fs.readFileSync(file('b.txt'),'utf8'),
    c:fs.existsSync(file('c.txt'))?fs.readFileSync(file('c.txt'),'utf8'):null,
    keep:fs.readFileSync(file('keep.txt'),'utf8')
  });
  const original=state();
  const calls=()=>fs.existsSync(trace)?fs.readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  const journals=()=>({
    a:fs.existsSync(path.join(a.directory,'apply-pending.json'))?JSON.parse(fs.readFileSync(path.join(a.directory,'apply-pending.json'))):null,
    b:fs.existsSync(path.join(b.directory,'apply-pending.json'))?JSON.parse(fs.readFileSync(path.join(b.directory,'apply-pending.json'))):null
  });
  const unchangedIndex=()=>assert.deepEqual(fs.readFileSync(file('.git/index')),indexBefore);
  let result;
  if(scenario==='concurrent') {
    const child=spawn(process.execPath,args(a,'apply',[commitA]),{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    const finished=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>resolve({status:code,stdout,stderr}));});
    try {
      const deadline=Date.now()+45000;
      while(!fs.existsSync(ready)){
        assert.ok(child.exitCode===null,'A exited before the fixture pause: '+stderr);
        assert.ok(Date.now()<deadline,'A did not reach pending journal');
        await delay(30);
      }
      const beforeB=state(), blocked=cli(b,'apply',commitB);
      assert.equal(blocked.status,1,blocked.stderr);
      assert.match(blocked.stderr,/Project busy/i);
      assert.deepEqual(state(),beforeB);
      assert.equal(calls().filter(c=>c.session===b.directory).length,0);
      const journalsAtBlock=journals();assert.equal(journalsAtBlock.b,null);
      fs.writeFileSync(release,'continue');
      const applied=await finished;ok(applied);
      const afterA=state();
      assert.deepEqual(afterA,{...original,a:'A AI',b:'A SECOND AI'});
      const retried=cli(b,'apply',commitB);assert.equal(retried.status,1);assert.match(retried.stderr,/Apply conflict/);
      assert.deepEqual(state(),afterA);unchangedIndex();
      result={journalsAtBlock,blocked:{exit:blocked.status,message:blocked.stderr.trim(),helperCalls:0},applied:JSON.parse(applied.stdout),afterA,
        retried:{exit:retried.status,message:retried.stderr.trim()},helpers:calls()};
    } finally {
      fs.writeFileSync(release,'continue');
      await finished;
    }
  } else {
    const crashed=cli(a,'apply',commitA);assert.notEqual(crashed.status,0);
    const partial=state();assert.deepEqual(partial,{...original,a:'A AI'},JSON.stringify({stderr:crashed.stderr,status:crashed.status}));
    const journalBefore=fs.readFileSync(path.join(a.directory,'apply-pending.json'));
    const blocked=cli(b,'apply',commitB);assert.equal(blocked.status,1);
    assert.match(blocked.stderr,/Pending project recovery/i);
    assert.ok(blocked.stderr.includes(a.id));assert.match(blocked.stderr,/recover-apply/);
    assert.deepEqual(state(),partial);unchangedIndex();
    assert.deepEqual(fs.readFileSync(path.join(a.directory,'apply-pending.json')),journalBefore);
    assert.equal(calls().filter(c=>c.session===b.directory).length,0);
    const journalsAtBlock=journals();assert.equal(journalsAtBlock.b,null);
    if(scenario==='recover-user') write('b.txt','USER EDIT AFTER CRASH');
    const recovered=ok(cli(a,'recover-apply')), report=JSON.parse(recovered.stdout);
    const afterRecovery=state();
    assert.deepEqual(afterRecovery,{...original,b:scenario==='recover-user'?'USER EDIT AFTER CRASH':original.b});
    assert.deepEqual(report.restored,['a.txt']);assert.deepEqual(report.conflicts,[]);
    const retried=cli(b,'apply',commitB);
    if(scenario==='recover-user'){
      assert.equal(retried.status,1);assert.match(retried.stderr,/Apply conflict: b.txt/);
      assert.deepEqual(state(),afterRecovery);
      assert.equal(calls().filter(c=>c.session===b.directory).length,0);
    } else {
      ok(retried);assert.deepEqual(state(),{...original,b:'B AI',c:'B NEW AI'});
    }
    unchangedIndex();
    result={journalsAtBlock,crash:{exit:crashed.status,partial},blocked:{exit:blocked.status,message:blocked.stderr.trim(),helperCalls:0},
      report,afterRecovery,retried:{exit:retried.status,message:retried.stderr.trim()},final:state(),helpers:calls()};
  }
  unchangedIndex();
  return {live,scenario,resumedConnections:!!resumeRoot,source,sessions:[{id:a.id,directory:a.directory,commit:commitA,connection:connections[0]??[]},
    {id:b.id,directory:b.directory,commit:commitB,connection:connections[1]??[]}],original,result};
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const live=process.argv.includes('--live');
  const selected=process.argv.find(arg=>arg.startsWith('--scenario='))?.slice('--scenario='.length);
  const evidence=[];
  for(const scenario of selected?[selected]:['concurrent','recover','recover-user']){
    assert.ok(['concurrent','recover','recover-user'].includes(scenario),'Unknown scenario');
    const resumeRoot=process.argv.find(arg=>arg.startsWith('--resume='))?.slice('--resume='.length);
    assert.ok(!resumeRoot || selected,'Resume requires a selected scenario');
    evidence.push(await projectProbe(live,scenario,undefined,resumeRoot));
  }
  console.log(JSON.stringify(evidence,null,2));
}

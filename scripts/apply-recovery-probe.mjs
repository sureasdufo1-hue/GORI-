import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {runCodex} from '../src/codex.mjs';

function externalSave(root,target,latest,operation,sequence) {
  const writer=path.join(root,'writer.cjs');
  fs.writeFileSync(writer,`const fs=require('node:fs');
const [target,value,operation]=process.argv.slice(2);
if(operation==='modify') fs.writeFileSync(target,value);
else { fs.writeFileSync(target+'.new',value,{flag:'wx'});fs.renameSync(target+'.new',target); }
console.log(process.pid);`);
  // Interpose only in this fixture, after the CLI's JS validation and before the OS guard opens.
  const gate=path.join(root,'gate.mjs');
  const marker=path.join(root,'writer-'+operation+'-'+sequence);
  fs.writeFileSync(gate,`import cp from 'node:child_process'; import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawnSync;
cp.spawnSync=function(cmd,args,options) {
  if(args?.some(arg=>String(arg).endsWith('restore-reviewed.ps1')) && JSON.parse(options.input).file===${JSON.stringify(path.toNamespacedPath(target))} && !fs.existsSync(${JSON.stringify(marker)})) {
    const writer=spawn(process.execPath,${JSON.stringify([writer,target,latest,operation])},{encoding:'utf8'});
    if(writer.status!==0) throw new Error(writer.stderr);
    fs.writeFileSync(${JSON.stringify(marker)},writer.stdout.trim());
  }
  return spawn(cmd,args,options);
};syncBuiltinESMExports();`);
  return {preload:pathToFileURL(gate).href,marker};
}

export async function probe(live, testContext, scenario='recovery') {
  const resolveConflicts=scenario!=='recovery';
  const root=fixtureRoot('recover-apply-'), source=path.join(root,'source');
  testContext?.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(source);
  const file=name=>path.join(source,name);
  const write=(name,value)=>fs.writeFileSync(file(name),value);
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-C',source,...args]).toString().trim();
  git('init','-q','--template=');
  write('a.txt','HEAD');git('add','a.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  write('a.txt','STAGED');git('add','a.txt');write('a.txt','DRAFT');
  write('b.txt','untracked draft');write('keep.txt','unrelated');
  if(resolveConflicts) {
    write('b.txt','B_STAGED');git('add','b.txt');write('b.txt','B_WORKING_DRAFT');
  }
  const session=createSession(source,live ? undefined : path.join(root,'sessions'));
  const actions=[{operation:'write',path:'a.txt',content:'AI A'},
    {operation:'delete',path:'b.txt',content:''},{operation:'write',path:'c.txt',content:'AI C'}];
  let connection=[];
  if(live) connection=await runCodex(session,{prompt:'Use controlled_file exactly once for each of these actions, in order: '+JSON.stringify(actions)});
  else actions.forEach((action,i)=>session.execute('edit-'+i,action));
  const script=fileURLToPath(new URL('./session-git.mjs',import.meta.url));
  const cli=(args,options={})=>spawnSync(process.execPath,[...(options.preload?['--import',options.preload]:[]),script,args[0],session.directory,...args.slice(1)],{encoding:'utf8',windowsHide:true});
  const ok=r=>{ assert.equal(r.status,0,r.stderr||r.stdout);return r; };
  const review=ok(cli(['review']));
  const {commit}=JSON.parse(ok(cli(['commit',review.stderr.match(/Review ID: (\w+)/)[1]])).stdout);
  const read=name=>fs.existsSync(file(name))?fs.readFileSync(file(name),'utf8'):null;
  const state=()=>({head:git('rev-parse','HEAD'),index:createHash('sha256').update(fs.readFileSync(file('.git/index'))).digest('hex'),
    staged:git('show',':a.txt'),...(resolveConflicts?{stagedB:git('show',':b.txt')} : {}),a:read('a.txt'),b:read('b.txt'),c:read('c.txt'),keep:read('keep.txt')});
  write('keep.txt','new unrelated draft');
  const before=state();
  if(live) assert.equal(connection.filter(event=>event.method==='item/tool/call' && event.success).length,3);
  // The child really dies at an observed durable boundary. No production crash switch.
  const preload=path.join(root,'crash.mjs');
  fs.writeFileSync(preload,`import fs from 'node:fs';
const rename=fs.renameSync;
fs.renameSync=function(from,to) {
  const result=rename(from,to);
  if(String(to).endsWith('apply-pending.json') && JSON.parse(fs.readFileSync(to)).completed?.length===2) process.kill(process.pid,'SIGKILL');
  return result;
};`);
  const crash=()=>{
    const processResult=cli(['apply',commit],{preload:pathToFileURL(preload).href});
    assert.notEqual(processResult.status,0,'apply must be killed before completion');
    const partial=state();assert.deepEqual(partial,{...before,a:'AI A',b:null},JSON.stringify({stderr:processResult.stderr,status:processResult.status}));
    return {partial,exit:processResult.status,signal:processResult.signal};
  };
  if(scenario==='apply-race') {
    const events=[];
    for(const phase of ['apply','recover-apply']) {
      for(const operation of ['modify','replace']) {
        const applying=phase==='apply';
        const name=applying?'b.txt':'a.txt';
        const interruption=applying?null:crash();
        const latest=phase+' external '+operation;
        const {preload,marker}=externalSave(root,file(name),latest,operation,events.length);
        const res=cli(applying?['apply',commit]:['recover-apply'],{preload});
        assert.ok(fs.existsSync(marker),phase+' must guard the target mutation');
        assert.equal(res.status,applying?1:2,res.stderr);
        const after=state();
        const report=JSON.parse(fs.readFileSync(path.join(session.directory,'apply-recovery.json')));
        assert.deepEqual(after,{...before,[applying?'b':'a']:latest},JSON.stringify(report));
        assert.deepEqual(report.conflicts,[name]);
        assert.deepEqual(report.restored,[applying?'a.txt':'b.txt']);
        assert.ok(!fs.existsSync(path.join(session.directory,'apply-audit.json')));
        events.push({phase,operation,name,writerPid:Number(fs.readFileSync(marker,'utf8')),exit:res.status,interruption,message:res.stderr.trim(),after,report});
        // Return only this synthetic fixture to the baseline for the next independent run.
        write(name,applying?before.b:before.a);
        ok(cli(['recover-apply']));
      }
    }
    return {live,connection,session:session.directory,commit,before,events};
  }
  if(scenario==='trace-recovery') {
    const events=[];
    for(const mode of ['current','current','legacy-request']) {
      for(const operation of ['modify','replace']) {
        const sequence=events.length, name='a.txt';
        const interruption=crash(), latest=operation+' external edit '+sequence;
        const gate=externalSave(root,file(name),latest,operation,sequence);
        const trace=path.join(session.directory,'helper-'+sequence+'.jsonl');
        const tracer=path.join(root,'trace.mjs');
        // Reuse the normal writer fixture. Wrap its spawn to trace each actual helper call.
        fs.writeFileSync(tracer,`import ${JSON.stringify(gate.preload)};
import cp from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawnSync;
cp.spawnSync=function(cmd,args,options) {
  if(!args?.some(arg=>String(arg).endsWith('restore-reviewed.ps1'))) return spawn(cmd,args,options);
  const request=JSON.parse(options.input);
  if(${JSON.stringify(mode)}==='legacy-request') { delete request.ticket; delete request.nonce; }
  const result=spawn(cmd,args,{...options,input:JSON.stringify(request)});
  const event={path:path.basename(request.file),ticketPresent:!!request.ticket,noncePresent:!!request.nonce,
    exit:result.status,message:result.stderr.trim()};
  fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(event)+'\\n');
  return result;
};syncBuiltinESMExports();`);
        const res=cli(['recover-apply'],{preload:pathToFileURL(tracer).href});
        const report=JSON.parse(fs.readFileSync(path.join(session.directory,'apply-recovery.json')));
        const helpers=fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse);
        const after=state(), legacy=mode==='legacy-request';
        const event={sequence,mode,operation,writerPid:Number(fs.readFileSync(gate.marker,'utf8')),interruption,
          exit:res.status,helpers,report,after};
        events.push(event);
        // Preserve unexpected observations in the session even if an assertion below fails.
        fs.writeFileSync(path.join(session.directory,'recovery-trace-results.json'),JSON.stringify(events,null,2));
        assert.equal(res.status,2,res.stderr);
        assert.deepEqual(after,{...before,a:latest,b:legacy?null:before.b},JSON.stringify(event));
        assert.deepEqual(helpers.map(h=>[h.path,h.exit]),[['b.txt',legacy?1:0],['a.txt',1]]);
        assert.deepEqual(report.restored,legacy?[]:['b.txt']);
        assert.deepEqual(report.conflicts,legacy?['b.txt','a.txt']:['a.txt']);
        assert.deepEqual(report.writeErrors,helpers.filter(h=>h.exit!==0).map(({path,message})=>({path,message})));
        if(legacy) {
          const retry=cli(['recover-apply']);
          assert.equal(retry.status,2,retry.stderr);
          event.retry={exit:retry.status,report:JSON.parse(retry.stdout),after:state()};
          assert.deepEqual(event.retry.after,{...before,a:latest});
          assert.deepEqual(event.retry.report.restored,['b.txt']);
          assert.deepEqual(event.retry.report.conflicts,['a.txt']);
        }
        write(name,before.a);
        ok(cli(['recover-apply']));
      }
    }
    return {live,connection,session:session.directory,commit,before,events};
  }
  if(scenario==='update-during' || scenario==='update-restart') {
    const {verifyUpdate}=await import('./verify-helper-update.mjs');
    const update=verifyUpdate({root,session,commit,scenario,before,state,write});
    return {live,connection,session:session.directory,commit,before,update};
  }
  const first=crash();
  const clean=JSON.parse(ok(cli(['recover-apply'])).stdout);
  const afterClean=state();assert.deepEqual(afterClean,before);
  assert.deepEqual(clean.conflicts,[]);
  assert.deepEqual(clean.restored,['b.txt','a.txt']);
  const second=crash();
  write('a.txt','post-crash user edit');write('c.txt','AI C');
  if(resolveConflicts) {
    write('b.txt','replacement after crash');
    const recovery=cli(['recover-apply']);
    assert.equal(recovery.status,2,recovery.stderr);
    assert.deepEqual(JSON.parse(recovery.stdout).conflicts.sort(),['a.txt','b.txt']);
    const reviewFile=name=>JSON.parse(ok(cli(['review-conflict',name])).stdout);
    const resolve=(name,choice,id)=>cli(['resolve-conflict',name,choice,id]);
    const a=reviewFile('a.txt'), b=reviewFile('b.txt');
    assert.match(a.restore.diff,/post-crash user edit/);
    assert.match(a.restore.diff,/DRAFT/);
    assert.match(b.restore.diff,/B_WORKING_DRAFT/);
    if(scenario==='race') {
      const events=[];
      for(const [name,operation] of [['a.txt','modify'],['b.txt','replace']]) {
        const reviewed=reviewFile(name);
        const original=state();
        const latest='external '+operation;
        const target=file(name);
        const {preload,marker}=externalSave(root,target,latest,operation,events.length);
        const res=cli(['resolve-conflict',name,'restore',reviewed.reviewId],{preload});
        assert.ok(fs.existsSync(marker),'restore must enter the guarded write boundary');
        assert.equal(res.status,1,res.stderr);assert.match(res.stderr,/changed|busy/i);
        const after=state();assert.deepEqual(after,{...original,[name[0]]:latest});
        const report=JSON.parse(fs.readFileSync(path.join(session.directory,'apply-recovery.json')));
        assert.deepEqual(report.conflicts.sort(),['a.txt','b.txt']);assert.deepEqual(report.resolutions,[]);
        events.push({name,operation,writerPid:Number(fs.readFileSync(marker,'utf8')),exit:res.status,message:res.stderr.trim(),after,conflicts:report.conflicts});
      }
      const recovered=JSON.parse(ok(resolve('a.txt','restore',reviewFile('a.txt').reviewId)).stdout);
      assert.deepEqual(recovered.conflicts,['b.txt']);assert.equal(read('a.txt'),'DRAFT');
      assert.equal(state().index,before.index);
      return {live,connection,session:session.directory,commit,before,events,afterFreshReview:state()};
    }
    write('a.txt','newer user edit');
    const atChange=state();
    const stale=[];
    for(const choice of ['keep','restore']) {
      const result=resolve('a.txt',choice,a.reviewId);
      assert.equal(result.status,1);
      assert.match(result.stderr,/changed since review/i);
      assert.deepEqual(state(),atChange);
      stale.push({choice,exit:result.status,message:result.stderr.trim()});
    }
    const fresh=reviewFile('a.txt');
    const kept=JSON.parse(ok(resolve('a.txt','keep',fresh.reviewId)).stdout);
    assert.deepEqual(kept.conflicts,['b.txt']);
    assert.deepEqual(state(),atChange);
    const restored=JSON.parse(ok(resolve('b.txt','restore',b.reviewId)).stdout);
    assert.deepEqual(restored.conflicts,[]);
    const final=state();
    assert.deepEqual(final,{...before,a:'newer user edit',c:'AI C'});
    assert.deepEqual(JSON.parse(ok(cli(['recover-apply'])).stdout),restored);
    assert.deepEqual(restored.resolutions.map(({path,choice})=>[path,choice]),[['a.txt','keep'],['b.txt','restore']]);
    assert.ok(!fs.existsSync(path.join(session.directory,'apply-pending.json')));
    return {live,session:session.directory,connection,commit,before,crash:second,reviews:[a,b,fresh],stale,atChange,kept,restored,final};
  }
  const recovery=cli(['recover-apply']);
  assert.equal(recovery.status,2,recovery.stderr);
  const preserved=JSON.parse(recovery.stdout);
  const final=state();assert.deepEqual(final,{...before,a:'post-crash user edit',c:'AI C'});
  assert.deepEqual(preserved.conflicts,['a.txt']);
  const retry=cli(['recover-apply']);assert.equal(retry.status,2);assert.deepEqual(state(),final);
  return {live,session:session.directory,connection,commit,before,first,clean,afterClean,second,preserved,final,retryExit:retry.status};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const scenario=['update-during','update-restart','trace-recovery','apply-race','race','resolve'].find(mode=>process.argv.includes('--'+mode));
  const evidence=await probe(process.argv.includes('--live'),undefined,scenario);
  console.log(JSON.stringify(evidence,null,2));
}

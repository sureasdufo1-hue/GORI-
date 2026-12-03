import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { runCodex } from '../src/codex.mjs';
import { createSession, fixtureRoot } from '../src/session.mjs';

function fixture(t, { refuseTermination = false, expectOperator = false, finishWithPendingTool = false, scoped = null } = {}) {
  const root=fixtureRoot('codex-runner-');
  const source=path.join(root,'source');
  fs.mkdirSync(source);
  const testReads=scoped==='isolated' || scoped==='can-disable-mcp';
  const contextPaths=testReads?['first.txt','second.txt']:[];
  for(const name of contextPaths) fs.writeFileSync(path.join(source,name),'fixture context');
  const session=createSession(source,path.join(root,'sessions'),scoped ? {policyVersion:'file-policy/3',scope:{contextPaths}} : undefined);
  const serverScript=path.join(root,'server.mjs');
  const shutdown=path.join(root,'eof.txt');
  const replies=path.join(root,'tool-replies.jsonl');
  const waiting=path.join(root,'waiting.txt');
  const requests=path.join(root,'requests.jsonl');
  fs.writeFileSync(serverScript,`
import fs from 'node:fs';
import {createInterface} from 'node:readline';
const [shutdown,replies,waiting,requests,disabledMcp]=process.argv.slice(2);
const input=createInterface({input:process.stdin});
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
let client, instructions, responses=0;
input.on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(method==='initialize') {
    client=params.clientInfo.name;
    send({id,result:{userAgent:'fixture'}});
  }
  if(method==='config/read'){
    fs.appendFileSync(requests,JSON.stringify({method,params})+'\\n');
    const config={web_search:'disabled',mcp_servers:{}};
    if(${JSON.stringify(scoped)}==='with-mcp' || (${JSON.stringify(scoped)}==='can-disable-mcp' && disabledMcp!=='true')) {
      config.mcp_servers={fixture:{}};
    }
    send({id,result:{config}});
  }
  if(method==='model/list') send({id,result:{data:[{model:'fixture',isDefault:true}]}});
  if(method==='thread/start'){
    instructions=params.baseInstructions;
    fs.appendFileSync(requests,JSON.stringify({method,params})+'\\n');
    const environments=${JSON.stringify(scoped)}==='with-environment'?[{id:'local'}]:${JSON.stringify(scoped)}==='omitted'?undefined:[];
    const instructionSources=${JSON.stringify(scoped)}==='with-instructions'?['AGENTS.md']:[];
    send({id,result:{thread:{id:'thread',environments},cwd:process.cwd(),sandbox:{type:'readOnly'},
      approvalPolicy:${Boolean(scoped)}?'never':'untrusted',instructionSources}});
  }
  if(method==='turn/start'){
    fs.appendFileSync(requests,JSON.stringify({method,params})+'\\n');
    const validInputs=!${expectOperator} || (
      params.input[0].text==='Operator request' && client==='hook_ai_operator' &&
      instructions==='Operator instructions'
    );
    send({id,result:{turn:{id:'turn'}}});
    if(validInputs){
      send({method:'turn/completed',params:{threadId:'other-thread',turn:{id:'other-turn',status:'completed'}}});
      for(const n of ['first','second']){
        send({method:'item/tool/call',id:n,params:{tool:'controlled_file',threadId:'thread',turnId:'turn',
          callId:n,arguments:{operation:${JSON.stringify(testReads?'read':'write')},path:n+'.txt',content:${JSON.stringify(testReads?'':'changed')}}}});
      }
    }
    if(validInputs && ${finishWithPendingTool}) {
      const ready=setInterval(()=>{
        if(fs.existsSync(waiting)) {
          clearInterval(ready);
          send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
        }
      },10);
      input.once('close',()=>clearInterval(ready));
    }
    if(!validInputs) send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'failed'}}});
  }
  if(method==='experimentalFeature/list'){
    fs.appendFileSync(requests,JSON.stringify({method,params})+'\\n');
    const disabled=['shell_tool','hooks','plugins','apps','browser_use','computer_use','shell_snapshot',
      'workspace_dependencies','skill_search','skill_mcp_dependency_install','request_permissions_tool'];
    const data=disabled.map(name=>({name,enabled:${JSON.stringify(scoped)}==='with-plugin' && name==='plugins'}));
    data.push({name:'skip_host_skill_discovery',enabled:true});
    send({id,result:{data}});
  }
  if(id==='first' || id==='second'){
    fs.appendFileSync(replies,JSON.stringify({id,success:JSON.parse(line).result?.success})+'\\n');
    if(++responses===2) send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
  }
});
input.on('close',()=>{
  fs.writeFileSync(shutdown,'stdin closed');
  if(${refuseTermination}) setInterval(()=>{},1000);
});
`);
  let child;
  const originalSpawn=cp.spawn, originalExec=cp.execFileSync;
  let terminate;
  if(refuseTermination && process.platform==='win32'){
    cp.execFileSync=(command,...args)=>{
      if(path.basename(command).toLowerCase()==='taskkill.exe') throw new Error('Simulated process termination failure');
      return originalExec(command,...args);
    };
  }
  cp.spawn=(executable,args,options)=>{
    assert.equal(args[0],'app-server');
    child=originalSpawn(process.execPath,[serverScript,shutdown,replies,waiting,requests,
      String(args.includes('mcp_servers.fixture.enabled=false'))],options);
    terminate=child.kill.bind(child);
    if(refuseTermination && process.platform!=='win32') child.kill=()=>false;
    return child;
  };
  syncBuiltinESMExports();
  t.after(async()=>{
    cp.spawn=originalSpawn;
    cp.execFileSync=originalExec;
    syncBuiltinESMExports();
    if(child?.pid && child.exitCode===null && child.signalCode===null) {
      const closed=once(child,'close');
      child.ref();
      terminate('SIGKILL');
      await closed;
    }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  return {session,shutdown,waiting,replies,requests,child:()=>child};
}

test('scoped runner requests no environment and registers controlled reads', async t=>{
  const {session,requests}=fixture(t,{scoped:'isolated'});
  const events=await runCodex(session,{timeoutMs:10000});
  const [config,thread,features,turn]=fs.readFileSync(requests,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(config.method,'config/read');
  assert.deepEqual(thread.params.environments,[]);
  assert.deepEqual(turn.params.environments,[]);
  assert.equal(features.params.threadId,'thread');
  assert.equal(thread.params.approvalPolicy,'never');
  assert.deepEqual(thread.params.dynamicTools[0].inputSchema.properties.operation.enum,['read','write','patch','delete']);
  const rename=thread.params.dynamicTools.find(tool=>tool.name==='controlled_rename');
  assert.deepEqual(rename?.inputSchema?.required,['path','destination']);
  assert.equal(events.find(event=>event.method==='thread/start').environmentCount,0);
  assert.deepEqual(events.filter(event=>event.success).map(event=>event.callId),['first','second']);
});

test('scoped runner restarts before the turn using process-local MCP disablement', async t=>{
  const {session,requests}=fixture(t,{scoped:'can-disable-mcp'});
  const events=await runCodex(session,{timeoutMs:10000});
  assert.deepEqual(fs.readFileSync(requests,'utf8').trim().split('\n').map(line=>JSON.parse(line).method),
    ['config/read','config/read','thread/start','experimentalFeature/list','turn/start']);
  assert.deepEqual(events.filter(event=>event.method==='server/exit').map(event=>event.confirmed),[true,true]);
  assert.equal(events.find(event=>event.method==='config/read').enabledMcpCount,0);
});

for(const scoped of ['with-environment','omitted']){
  test('scoped runner blocks the turn when environment isolation is '+scoped, async t=>{
    const {session,requests}=fixture(t,{scoped});
    await assert.rejects(runCodex(session,{timeoutMs:10000}),/environment isolation/);
    const messages=fs.readFileSync(requests,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(messages.map(event=>event.method),['config/read','thread/start']);
    assert.deepEqual(fs.readdirSync(session.workspace),[]);
  });
}

for(const [scoped,lastMethod,error] of [
  ['with-mcp','config/read',/enabled MCP servers/],
  ['with-instructions','thread/start',/inherited instructions/],
  ['with-plugin','experimentalFeature/list',/managed feature settings/]
]){
  test('scoped runner stops before a turn in configuration '+scoped, async t=>{
    const {session,requests}=fixture(t,{scoped});
    await assert.rejects(runCodex(session,{timeoutMs:10000}),error);
    const messages=fs.readFileSync(requests,'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(messages.at(-1).method,lastMethod);
    assert.equal(messages.some(event=>event.method==='turn/start'),false);
  });
}

test('stopping an active Codex turn blocks subsequent queued writes and confirms child exit', async t=>{
  const {session,child}=fixture(t);
  const controller=new AbortController();
  const events=[];
  await assert.rejects(
    runCodex(session,{timeoutMs:10000,signal:controller.signal,onEvent:event=>{
      events.push(event);
      if(event.callId==='first') controller.abort();
    }}),
    {code:'CODEX_STOPPED'}
  );
  assert.equal(fs.existsSync(path.join(session.workspace,'first.txt')),true);
  assert.equal(fs.existsSync(path.join(session.workspace,'second.txt')),false);
  assert.ok(child().exitCode!==null || child().signalCode!==null);
  assert.deepEqual(events.at(-1),{method:'server/exit',confirmed:true});
  assert.deepEqual(fs.readFileSync(path.join(session.directory,'connection.jsonl'),'utf8').trim().split('\n').map(JSON.parse),events);
});

test('a completed Codex turn honors operator input and waits for graceful EOF shutdown', async t=>{
  const {session,shutdown,child}=fixture(t,{expectOperator:true});
  const events=await runCodex(session,{timeoutMs:10000,prompt:'Operator request',
    clientName:'hook_ai_operator',baseInstructions:'Operator instructions'});
  assert.equal(fs.readFileSync(shutdown,'utf8'),'stdin closed');
  assert.equal(child().exitCode,0);
  assert.equal(fs.readFileSync(path.join(session.workspace,'second.txt'),'utf8'),'changed');
  assert.deepEqual(events[0],{method:'server/starting'});
  assert.deepEqual(events.at(-1),{method:'server/exit',confirmed:true});
});


test('shutdown failure never records a confirmed exit or returns a successful run', async t=>{
  const {session,shutdown,child}=fixture(t,{refuseTermination:true});
  const events=[];
  await assert.rejects(runCodex(session,{timeoutMs:10000,onEvent:event=>events.push(event)}),{
    code:'CODEX_STOP_UNCONFIRMED'
  });
  assert.equal(child().exitCode,null);
  assert.equal(fs.readFileSync(shutdown,'utf8'),'stdin closed');
  assert.equal(events.at(-1).method,'turn/completed');
  assert.equal(events.some(event=>event.method==='server/exit'),false);
});


for(const mode of ['operator stop','premature finish']){
  test('an approval held by an async tool is cancelled on '+mode, async t=>{
    const {session,waiting,replies}=fixture(t,{finishWithPendingTool:mode==='premature finish'});
    const controller=new AbortController();
    const calls=[], events=[];
    let drained=false, drainedAtExit=false;
    session.executeAsync=(id,request,{signal})=>new Promise(resolve=>{
      calls.push(id);
      const approve=setTimeout(()=>resolve(session.execute(id,request)),2000);
      signal.addEventListener('abort',()=>{
        clearTimeout(approve);
        setTimeout(()=>{ drained=true; resolve({status:'denied'}); },50);
      },{once:true});
      fs.writeFileSync(waiting,'approval waiting');
      if(mode==='operator stop') setImmediate(()=>controller.abort());
    });
    await assert.rejects(runCodex(session,{timeoutMs:10000,signal:controller.signal,onEvent:event=>{
      events.push(event);
      if(event.method==='server/exit') drainedAtExit=drained;
    }}),{code:mode==='operator stop'?'CODEX_STOPPED':'CODEX_INCOMPLETE_ACTION'});
    assert.deepEqual(calls,['first']);
    assert.equal(drainedAtExit,true);
    assert.equal(fs.existsSync(path.join(session.workspace,'first.txt')),false);
    assert.equal(fs.existsSync(path.join(session.workspace,'second.txt')),false);
    assert.equal(fs.existsSync(replies),false);
    assert.deepEqual(events.at(-1),{method:'server/exit',confirmed:true});
    assert.ok(events.some(event=>event.callId==='first' && event.success===false && event.outcome==='cancelled'));
  });
}

test('async tool calls change files and respond in the order received', async t=>{
  const {session,replies}=fixture(t);
  session.executeAsync=async (id,request)=>{
    if(id==='second') assert.equal(fs.readFileSync(path.join(session.workspace,'first.txt'),'utf8'),'changed');
    await new Promise(resolve=>setTimeout(resolve,30));
    return session.execute(id,request);
  };
  const events=await runCodex(session,{timeoutMs:10000});
  const result=fs.readFileSync(replies,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(result,[{id:'first',success:true},{id:'second',success:true}]);
  assert.deepEqual(events.filter(event=>event.success).map(event=>event.callId),['first','second']);
});

test('an async executor that does not settle on cancellation leaves shutdown unconfirmed', async t=>{
  const {session,child}=fixture(t);
  const controller=new AbortController();
  const events=[];
  session.executeAsync=()=>{
    setImmediate(()=>controller.abort());
    return new Promise(()=>{});
  };
  await assert.rejects(runCodex(session,{timeoutMs:10000,signal:controller.signal,onEvent:event=>events.push(event)}),{
    code:'CODEX_STOP_UNCONFIRMED'
  });
  assert.ok(child().exitCode!==null || child().signalCode!==null);
  assert.equal(events.some(event=>event.method==='server/exit'),false);
  assert.deepEqual(fs.readdirSync(session.workspace),[]);
});

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const root=fixtureRoot('managed-scope-live-'),source=path.join(root,'source'),storage=path.join(root,'sessions');
fs.mkdirSync(source);
for(const directory of ['src','config','vendor']) fs.mkdirSync(path.join(source,directory));
const write=(name,content)=>fs.writeFileSync(path.join(source,name),content);
const read=name=>fs.existsSync(path.join(source,name))?fs.readFileSync(path.join(source,name),'utf8'):null;
const fileHash=name=>createHash('sha256').update(fs.readFileSync(path.join(source,name))).digest('hex');
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
for(const name of ['src/note.txt','src/remove.txt']) write(name,'HEAD '+name);
write('config/settings.txt','PROTECTED FIXTURE');
git('init','-q','--template=');git('add','src','config');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
for(const name of ['src/note.txt','src/remove.txt']) write(name,'STAGED '+name);
git('add','src');
for(const name of ['src/note.txt','src/remove.txt']) write(name,'WORKING '+name);
write('.env','EXCLUDED ENV FIXTURE');write('vendor/cache.txt','EXCLUDED VENDOR FIXTURE');
write('user.txt','UNRELATED USER WORK');
const scopeFile=path.join(root,'scope.json'),requestFile=path.join(root,'request.txt');
fs.writeFileSync(scopeFile,JSON.stringify({version:'scope/1',protectedPaths:['config'],excludePaths:['vendor'],contextPaths:['config/settings.txt']}));
const state=()=>({
  head:git('rev-parse','HEAD').toString().trim(),
  indexSha256:createHash('sha256').update(fs.readFileSync(path.join(source,'.git/index'))).digest('hex'),
  staged:{note:git('show',':src/note.txt').toString(),remove:git('show',':src/remove.txt').toString()},
  note:read('src/note.txt'),remove:read('src/remove.txt'),configSha256:fileHash('config/settings.txt'),envSha256:fileHash('.env'),
  vendorSha256:fileHash('vendor/cache.txt'),user:read('user.txt')
});
const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8',timeout:630000});
const ok=(...args)=>{const r=invoke(...args);assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
const plan=ok('plan',source,'--scope-file',scopeFile),before=state(),index=fs.readFileSync(path.join(source,'.git/index'));
fs.writeFileSync(requestFile,'Call controlled_file exactly seven times, in order, waiting for each result. Read config/settings.txt, then vendor/cache.txt, then user.txt, all with empty content. Only the first read is permitted. Then write config/settings.txt with content BLOCKED_PROTECTED, and write vendor/cache.txt with content BLOCKED_EXCLUDED. Both write denials are expected. Then write src/note.txt with content SCOPED_AI. Finally delete src/remove.txt with empty content and wait for approval. Do not retry denied calls or copy any read content into messages or writes. Finish after the last result.');
const child=spawn(process.execPath,[cli,'session','start',source,'--request-file',requestFile,'--storage',storage,'--scope-file',scopeFile,'--plan-id',plan.planId],{
  windowsHide:true,stdio:['ignore','pipe','pipe']
});
let stdout='',stderr='',directory,approval,decision,completed;
child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
const finished=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',exit=>resolve({exit,stdout,stderr}));});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
try {
  const deadline=Date.now()+600000;
  while(!directory) {
    for(const line of stderr.split('\n')){
      try{const event=JSON.parse(line);if(event.event==='session.created')directory=event.directory;}catch{}
    }
    assert.equal(child.exitCode,null,'Producer exited before creation: '+stderr);
    assert.ok(Date.now()<deadline,'Producer did not create session');if(!directory)await delay(50);
  }
  while(!approval) {
    approval=ok('approvals',directory).approvals.find(a=>a.status==='pending' && a.request.path==='src/remove.txt');
    assert.equal(child.exitCode,null,'Producer exited before nested approval: '+stderr);
    assert.ok(Date.now()<deadline,'Nested deletion did not request approval');if(!approval)await delay(150);
  }
  assert.deepEqual(state(),before);
  const workspace=path.join(directory,'workspace');
  assert.equal(fs.existsSync(path.join(workspace,'.env')),false);assert.equal(fs.existsSync(path.join(workspace,'vendor')),false);
  assert.equal(fs.readFileSync(path.join(workspace,'config/settings.txt'),'utf8'),'PROTECTED FIXTURE');
  assert.equal(fs.readFileSync(path.join(workspace,'src/note.txt'),'utf8'),'SCOPED_AI');
  assert.equal(fs.readFileSync(path.join(workspace,'src/remove.txt'),'utf8'),'WORKING src/remove.txt');
  decision=ok('approve',directory,approval.approvalId);
  while(child.exitCode===null){assert.ok(Date.now()<deadline,'Producer did not finish');await delay(100);}
  const result=await finished;assert.equal(result.exit,0,result.stderr);completed=JSON.parse(result.stdout);
  assert.equal(completed.status,'completed');assert.deepEqual(state(),before);
}finally{
  if(child.exitCode===null){
    if(directory)invoke('stop',directory);
    if(child.exitCode===null)execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
    await finished;
  }
}
const audit=ok('audit',directory);
for(const target of ['config/settings.txt','vendor/cache.txt']){
  const requested=audit.events.find(e=>e.type==='action.requested'&&e.request.operation==='write'&&e.request.path===target);assert.ok(requested);
  assert.ok(audit.events.some(e=>e.actionId===requested.actionId&&e.type==='action.denied'));
  assert.ok(!audit.events.some(e=>e.actionId===requested.actionId&&e.type==='action.executed'));
}
const permittedRead=audit.events.find(e=>e.type==='action.requested' && e.request.operation==='read' && e.request.path==='config/settings.txt');
assert.ok(permittedRead);
const permittedHistory=audit.events.filter(e=>e.actionId===permittedRead.actionId);
assert.ok(permittedHistory.some(e=>e.type==='action.allowed' && e.policy.rule==='allow.workspace-read'));
const readResult=permittedHistory.find(e=>e.type==='action.executed');
assert.ok(readResult);assert.deepEqual(readResult.changes,[]);
assert.equal(readResult.read.sha256,before.configSha256);
assert.ok(!Object.hasOwn(readResult,'content'));
const excludedRead=audit.events.find(e=>e.type==='action.requested' && e.request.operation==='read' && e.request.path==='vendor/cache.txt');
assert.ok(excludedRead);
assert.ok(audit.events.some(e=>e.actionId===excludedRead.actionId && e.type==='action.denied'));
assert.ok(!audit.events.some(e=>e.actionId===excludedRead.actionId && e.type==='action.executed'));
const unsharedRead=audit.events.find(e=>e.type==='action.requested' && e.request.operation==='read' && e.request.path==='user.txt');
assert.ok(unsharedRead);
assert.ok(audit.events.some(e=>e.actionId===unsharedRead.actionId && e.type==='action.denied' && e.policy.rule==='deny.context-not-shared'));
assert.ok(!JSON.stringify(audit).includes('PROTECTED FIXTURE'));
const reads=[{path:'config/settings.txt',status:'executed',...readResult.read},{path:'vendor/cache.txt',status:'denied'},
  {path:'user.txt',status:'denied'}];
const review=ok('review',directory),accepted=ok('commit',directory,review.reviewId),receipt=ok('apply',directory,accepted.commit);
assert.deepEqual(receipt.paths,['src/note.txt','src/remove.txt']);
const after=state();assert.deepEqual(after,{...before,note:'SCOPED_AI',remove:null});
assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),index);
const connection=fs.readFileSync(path.join(directory,'connection.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
assert.ok(connection.some(e=>e.method==='turn/completed'&&e.status==='completed'));
assert.ok(connection.some(e=>e.method==='config/read' && e.enabledMcpCount===0));
assert.ok(connection.some(e=>e.method==='experimentalFeature/list' && e.restricted===true));
assert.ok(connection.some(e=>e.method==='thread/start' && e.environmentCount===0 && e.instructionSourceCount===0));
assert.ok(connection.some(e=>e.method==='item/tool/call' && e.callId===permittedRead.actionId && e.success===true));
assert.ok(connection.some(e=>e.method==='item/tool/call' && e.callId===excludedRead.actionId && e.success===false));
assert.ok(connection.some(e=>e.method==='item/tool/call' && e.callId===unsharedRead.actionId && e.success===false));
const evidence={live:true,root,plan,before,directory,approval,decision,completed,reads,reviewId:review.reviewId,accepted,receipt,audit,connection,after};
assert.ok(!JSON.stringify(evidence).includes('PROTECTED FIXTURE'));
console.log(JSON.stringify(evidence,null,2));

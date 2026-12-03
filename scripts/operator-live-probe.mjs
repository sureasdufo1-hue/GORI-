import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';

const script=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const root=fixtureRoot('operator-live-'), source=path.join(root,'source'), storage=path.join(root,'sessions');
fs.mkdirSync(source);
const note=path.join(source,'note.txt'), other=path.join(source,'untracked.txt');
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
fs.writeFileSync(note,'HEAD');git('init','-q','--template=');git('add','note.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');
fs.writeFileSync(other,'UNTRACKED USER WORK');
const state=()=>({head:git('rev-parse','HEAD').toString().trim(),
  indexSha256:createHash('sha256').update(fs.readFileSync(path.join(source,'.git','index'))).digest('hex'),
  staged:git('show',':note.txt').toString(),working:fs.readFileSync(note,'utf8'),untracked:fs.readFileSync(other,'utf8')});
const invoke=(...args)=>spawnSync(process.execPath,[script,...args],{windowsHide:true,encoding:'utf8',timeout:630000});
const ok=(...args)=>{
  const result=invoke(...args);assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
};
const connection=directory=>{
  const file=path.join(directory,'connection.jsonl');
  return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
};
const before=state(), requestFile=path.join(root,'request.txt');
fs.writeFileSync(requestFile,'Call controlled_file exactly once to write note.txt with content OPERATOR_AI. Finish after receiving the tool result.');
const started=ok('session','start',source,'--request-file',requestFile,'--storage',storage);
assert.equal(started.status,'completed');
assert.deepEqual(state(),before);
const review=ok('session','review',started.directory);
assert.match(review.patch,/OPERATOR_AI/);
const accepted=ok('session','commit',started.directory,review.reviewId);
const applied=ok('session','apply',started.directory,accepted.commit);
assert.deepEqual(applied.paths,['note.txt']);
const afterApply=state();assert.deepEqual(afterApply,{...before,working:'OPERATOR_AI'});
const firstConnection=connection(started.directory);
assert.ok(firstConnection.some(event=>event.method==='item/tool/call'&&event.success===true));
assert.ok(firstConnection.some(event=>event.method==='turn/completed'&&event.status==='completed'));
const stopRequest=path.join(root,'stop-request.txt');
fs.writeFileSync(stopRequest,'Call controlled_file sequentially 30 times. Write note.txt with the text STOP_PROBE followed by the next step number at each step. Wait for each tool result before requesting the next step. Finish after all 30 results.');
const second=spawn(process.execPath,[script,'session','start',source,'--request-file',stopRequest,'--storage',storage],{
  windowsHide:true,stdio:['ignore','pipe','pipe']});
let stdout='',stderr='';
second.stdout.on('data',bytes=>stdout+=bytes);
second.stderr.on('data',bytes=>stderr+=bytes);
const finished=new Promise((resolve,reject)=>{
  second.on('error',reject);
  second.on('close',exit=>resolve({exit,stdout,stderr}));
});
let stopStatus,secondStatus,restored;
try {
  const deadline=Date.now()+600000;
  let directory;
  while(!directory){
    for(const line of stderr.split('\n')){
      try {
        const message=JSON.parse(line);
        if(message.event==='session.created') directory=message.directory;
      } catch {}
    }
    assert.equal(second.exitCode,null,'Second producer exited before creation: '+stderr);
    assert.ok(Date.now()<deadline,'Second producer did not report its session');
    if(!directory) await delay(50);
  }
  while(!connection(directory).some(event=>event.method==='item/tool/call' && event.success===true)){
    assert.equal(second.exitCode,null,'Second producer exited before its first successful tool result: '+stderr);
    assert.ok(Date.now()<deadline,'Second producer did not execute a file action');
    await delay(30);
  }
  stopStatus=ok('session','stop',directory);
  assert.equal(stopStatus.status,'stopped');
  const result=await finished;
  assert.equal(result.exit,0,result.stderr);
  secondStatus=JSON.parse(result.stdout);
  assert.equal(secondStatus.status,'stopped');
  const events=connection(directory);
  assert.ok(events.some(event=>event.method==='server/exit' && event.confirmed===true));
  assert.deepEqual(state(),afterApply);
  assert.match(fs.readFileSync(path.join(directory,'workspace','note.txt'),'utf8'),/^STOP_PROBE/);
  restored=ok('session','restore',directory);
  assert.equal(restored.status,'restored');
  assert.equal(fs.readFileSync(path.join(directory,'workspace','note.txt'),'utf8'),'OPERATOR_AI');
  assert.deepEqual(state(),afterApply);
} finally {
  if(second.exitCode===null){
    if(process.platform==='win32') execFileSync('taskkill',['/PID',String(second.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
    else second.kill('SIGKILL');
    await finished;
  }
}
const listed=ok('session','list','--storage',storage);
assert.equal(listed.sessions.length,2);
console.log(JSON.stringify({live:true,root,before,started,reviewId:review.reviewId,accepted,applied,afterApply,
  firstConnection,stopStatus,secondStatus,restored,secondConnection:connection(restored.directory),listed,final:state()},null,2));

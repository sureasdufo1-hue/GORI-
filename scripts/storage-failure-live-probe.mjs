import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';

if(process.platform!=='win32') throw new Error('This probe requires the Windows managed Codex adapter');

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const root=fs.realpathSync.native(fixtureRoot('storage-failure-live-'));
const source=path.join(root,'source'),storage=path.join(root,'sessions');
const note=path.join(source,'note.txt'),unrelated=path.join(source,'untracked.txt');
const indexPath=path.join(source,'.git','index');
const aiContent='STORAGE FAILURE AI WRITE';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{
  env:gitEnv,windowsHide:true
});

fs.mkdirSync(source);
fs.writeFileSync(note,'HEAD');
git('init','-q','--template=');
git('add','note.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
fs.writeFileSync(note,'STAGED');
git('add','note.txt');
fs.writeFileSync(note,'WORKING DRAFT');
fs.writeFileSync(unrelated,'UNTRACKED USER WORK');

function sourceState() {
  return {head:git('rev-parse','HEAD').toString().trim(),indexSha256:sha(fs.readFileSync(indexPath)),
    staged:git('show',':note.txt').toString(),working:fs.readFileSync(note,'utf8'),
    untracked:fs.readFileSync(unrelated,'utf8')};
}

const before=sourceState(), originalIndex=fs.readFileSync(indexPath);
function assertSourcePreserved() {
  assert.deepEqual(fs.readFileSync(indexPath),originalIndex);
  const state=sourceState();
  assert.deepEqual(state,before);
  return state;
}

const request=path.join(root,'request.txt'),preload=path.join(root,'enospc-preload.mjs');
const injectedTail=path.join(root,'injected-tail.bin');
fs.writeFileSync(request,'Call controlled_file exactly once to write note.txt with the exact text '+aiContent+
  '. If the tool reports a failure, finish without retrying.');
fs.writeFileSync(preload,`import fs from 'node:fs';
import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';

const storage=${JSON.stringify(storage)};
const append=fs.appendFileSync;
let injected=false;
fs.appendFileSync=function(file,data,options) {
  if(injected || typeof file!=='string' || path.basename(file)!=='audit.jsonl' ||
      path.dirname(path.dirname(file))!==storage || options?.flush!==true) {
    return append(file,data,options);
  }
  const bytes=Buffer.from(data);
  if(JSON.parse(bytes).type!=='action.executed') return append(file,data,options);
  const partial=bytes.subarray(0,Math.floor(bytes.length/2));
  injected=true;
  append(file,partial,options);
  fs.writeFileSync(${JSON.stringify(injectedTail)},partial,{flag:'wx',flush:true});
  throw Object.assign(new Error('Injected ENOSPC during action.executed append'),{code:'ENOSPC'});
};
syncBuiltinESMExports();
`);

function invoke(nodeOptions,args,timeout=30000) {
  const result=spawnSync(process.execPath,[...nodeOptions,cli,'session',...args],{
    windowsHide:true,encoding:'utf8',timeout
  });
  if(result.error) throw result.error;
  return result;
}

function ok(...args) {
  const result=invoke([],args);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

const producer=invoke(['--import',pathToFileURL(preload).href],
  ['start',source,'--request-file',request,'--storage',storage],630000);
assert.equal(producer.status,1,producer.stderr);
assert.ok(producer.stdout,producer.stderr);
const started=JSON.parse(producer.stdout);
assert.equal(started.status,'recovery-pending');
assert.equal(started.errorCode,'AUDIT_INCOMPLETE');
assert.equal(started.adapter,'codex');
const directory=started.directory,workspace=path.join(directory,'workspace');
assert.equal(path.dirname(directory),storage);
const auditFile=path.join(directory,'audit.jsonl');
const damagedAudit=fs.readFileSync(auditFile),properLength=damagedAudit.lastIndexOf(10)+1;
const expectedTail=fs.readFileSync(injectedTail);
assert.ok(properLength>0 && expectedTail.length>0);
assert.deepEqual(damagedAudit.subarray(properLength),expectedTail);
assert.equal(fs.readFileSync(path.join(workspace,'note.txt'),'utf8'),aiContent);
const afterFailure=assertSourcePreserved();

const status=ok('status',directory),audit=ok('audit',directory);
assert.equal(status.status,'recovery-pending');
assert.equal(status.errorCode,'AUDIT_INCOMPLETE');
const requests=audit.events.filter(event=>event.type==='action.requested');
assert.equal(requests.length,1);
const [{actionId,request:attempt}]=requests;
assert.equal(attempt.operation,'write');
assert.equal(attempt.path,'note.txt');
assert.equal(attempt.sha256,sha(aiContent));
assert.deepEqual(audit.integrity,{status:'incomplete',tailBytes:expectedTail.length,uncertainActionId:actionId});
assert.ok(!audit.events.some(event=>event.type==='action.executed'));

const connectionText=fs.readFileSync(path.join(directory,'connection.jsonl'),'utf8');
assert.ok(connectionText.endsWith('\n'));
const connection=connectionText.trimEnd().split('\n').map(JSON.parse);
const serverStarted=connection.findLastIndex(event=>event.method==='server/starting');
assert.ok(serverStarted>=0);
assert.equal(connection.at(-1).method,'server/exit');
assert.equal(connection.at(-1).confirmed,true);
const tool=connection.find(event=>event.method==='item/tool/call' && event.callId===actionId);
assert.equal(tool?.tool,'controlled_file');
assert.equal(tool.success,false);

const review=invoke([],['review',directory]);
assert.equal(review.status,1,review.stderr);
const reviewError=JSON.parse(review.stderr.trim().split('\n').at(-1));
assert.equal(reviewError.code,'AUDIT_INCOMPLETE');
assert.ok(!fs.existsSync(path.join(directory,'commit-audit.json')));

const restored=ok('restore',directory),finalStatus=ok('status',directory),recoveredAudit=ok('audit',directory);
assert.equal(restored.status,'restored');
assert.equal(finalStatus.status,'restored');
assert.equal(recoveredAudit.integrity,undefined);
const restoredContents={note:fs.readFileSync(path.join(workspace,'note.txt'),'utf8'),
  untracked:fs.readFileSync(path.join(workspace,'untracked.txt'),'utf8')};
assert.deepEqual(restoredContents,{note:before.working,untracked:before.untracked});
const tailSha256=sha(expectedTail),quarantine='audit-tail-'+tailSha256+'.bin';
assert.deepEqual(fs.readFileSync(path.join(directory,quarantine)),expectedTail);
assert.deepEqual(fs.readFileSync(auditFile).subarray(0,properLength),damagedAudit.subarray(0,properLength));
assert.deepEqual(recoveredAudit.events.findLast(event=>event.type==='recovery.started')?.auditTails,[quarantine]);
assert.equal(recoveredAudit.events.at(-1).type,'recovery.verified');
assert.equal(recoveredAudit.events.at(-1).uncertainActionId,actionId);
const afterRecovery=assertSourcePreserved();

console.log(JSON.stringify({live:true,fixture:'synthetic Git project',sessionId:started.sessionId,
  failure:{code:'ENOSPC',auditEvent:'action.executed',partialBytes:expectedTail.length,sha256:tailSha256},
  producer:{exit:producer.status,status:started.status,errorCode:started.errorCode},
  tool:{path:attempt.path,operation:attempt.operation,success:tool.success,workingCopyAfterFailure:aiContent},
  serverExitConfirmed:true,status:{status:status.status,errorCode:status.errorCode},
  review:{exit:review.status,errorCode:reviewError.code},
  recovery:{status:restored.status,auditTail:quarantine,exactTailPreserved:true,restoredContents},
  original:{before,afterFailure,afterRecovery,indexByteForBytePreserved:true}
},null,2));

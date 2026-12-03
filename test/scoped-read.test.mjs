import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {createSession,fixtureRoot} from '../src/session.mjs';

test('managed read returns approved context without copying its bytes into the audit',async t=>{
  const root=fixtureRoot('scoped-read-'),source=path.join(root,'source');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  fs.mkdirSync(path.join(source,'context'),{recursive:true});
  fs.writeFileSync(path.join(source,'context','note.txt'),'visible contextual data');
  fs.writeFileSync(path.join(source,'.env'),'SECRET_EXCLUDED_BODY');
  const session=createSession(source,path.join(root,'sessions'),{policyVersion:'file-policy/3',
    scope:{protectedPaths:['context'],contextPaths:['context/note.txt','.env']}});
  const allowed=await session.executeAsync('read1',{operation:'read',path:'context/note.txt'});
  assert.equal(allowed.status,'executed');
  assert.equal(allowed.content,'visible contextual data');
  const denied=await session.executeAsync('read2',{operation:'read',path:'.env'});
  assert.equal(denied.status,'denied');
  assert.equal(Object.hasOwn(denied,'content'),false);
  assert.equal(fs.existsSync(path.join(session.workspace,'.env')),false);
  const audit=fs.readFileSync(session.auditPath,'utf8');
  assert.doesNotMatch(audit,/visible contextual data|SECRET_EXCLUDED_BODY/);
  assert.match(audit,/"changes":\[\]/);
});

test('scope protection does not grant permission to send source content to Codex',async t=>{
  const root=fixtureRoot('scoped-read-default-'),source=path.join(root,'source');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'protected.txt'),'local source content');
  const session=createSession(source,path.join(root,'sessions'),{policyVersion:'file-policy/3'});
  const result=await session.executeAsync('read1',{operation:'read',path:'protected.txt'});
  assert.deepEqual(result,{status:'denied',reason:'policy'});
  assert.match(fs.readFileSync(session.auditPath,'utf8'),/deny.context-not-shared/);
});

test('managed read rejects a file exchanged between validation and opening its handle',async t=>{
  const root=fixtureRoot('scoped-read-race-'),source=path.join(root,'source');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'note.txt'),'expected content');
  const session=createSession(source,path.join(root,'sessions'),{policyVersion:'file-policy/3',scope:{contextPaths:['note.txt']}});
  const originalOpen=fs.openSync;
  const target=path.join(session.workspace,'note.txt');
  const incoming=path.join(root,'incoming.txt');
  fs.writeFileSync(incoming,'external edit');
  let exchanged=false;
  fs.openSync=(file,...args)=>{
    if(file===target && !exchanged) {
      exchanged=true;
      fs.renameSync(incoming,target);
    }
    return originalOpen(file,...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(session.executeAsync('read1',{operation:'read',path:'note.txt'}),/changed during scoped read/);
  } finally {
    fs.openSync=originalOpen;
    syncBuiltinESMExports();
  }
  assert.equal(exchanged,true);
  assert.equal(fs.readFileSync(target,'utf8'),'external edit');
  assert.doesNotMatch(fs.readFileSync(session.auditPath,'utf8'),/external edit|action.executed/);
});

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {runCodex} from '../src/codex.mjs';

const root=fixtureRoot('review-'), source=path.join(root,'source');
fs.mkdirSync(source);
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-c','core.hooksPath=NUL','-C',source,...args]);
const note=path.join(source,'note.txt');
git('init','-q','--template=');
fs.writeFileSync(note,'HEAD_CONTENT');git('add','note.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','Initial');
fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER_DRAFT');
fs.writeFileSync(path.join(source,'protected.txt'),'KEEP');
const hash=b=>createHash('sha256').update(b).digest('hex');
const original=()=>({head:git('rev-parse','HEAD').toString().trim(),index:hash(fs.readFileSync(path.join(source,'.git','index'))),
  staged:git('show',':note.txt').toString(),working:fs.readFileSync(note,'utf8'),untracked:fs.readFileSync(path.join(source,'protected.txt'),'utf8'),status:git('status','--porcelain').toString()});
const before=original(), session=createSession(source);
const live=process.argv.includes('--live');
let connection=[];
if(live) connection=await runCodex(session);
else {
  session.execute('deny',{operation:'write',path:'protected.txt',content:'BLOCKED'});
  session.execute('write',{operation:'write',path:'note.txt',content:'AI_CHANGED'});
}
const workspaceNote=path.join(session.workspace,'note.txt');
assert.equal(fs.readFileSync(workspaceNote,'utf8'),'AI_CHANGED');
assert.equal(fs.readFileSync(path.join(session.workspace,'protected.txt'),'utf8'),'KEEP');
const cli=(command,...args)=>spawnSync(process.execPath,[fileURLToPath(new URL('./session-git.mjs',import.meta.url)),command,session.directory,...args],{windowsHide:true});
function review(){
  const r=cli('review');assert.equal(r.status,0,r.stderr.toString());
  return {patch:r.stdout,token:r.stderr.toString().match(/Review ID: ([0-9a-f]{64})/)[1]};
}
const first=review();
fs.writeFileSync(workspaceNote,'UNREVIEWED');
const stale=cli('commit',first.token);
assert.notEqual(stale.status,0);
const internal=(...args)=>git('--git-dir='+path.join(session.directory,'review.git'),...args);
assert.equal(internal('for-each-ref').length,0);
fs.writeFileSync(workspaceNote,'AI_CHANGED');
const reviewed=review(), accepted=cli('commit',reviewed.token);
assert.equal(accepted.status,0,accepted.stderr.toString());
const record=JSON.parse(accepted.stdout);
const actual=internal('diff','--binary','--full-index','--no-color','--no-ext-diff','--no-textconv','--no-renames',record.commit+'^',record.commit,'--');
assert.deepEqual(reviewed.patch,actual);
assert.equal(internal('diff','--name-only',record.commit+'^',record.commit).toString().trim(),'note.txt');
assert.equal(internal('show',record.commit+'^:note.txt').toString(),'USER_DRAFT');
assert.equal(internal('show',record.commit+':note.txt').toString(),'AI_CHANGED');
assert.equal(internal('rev-parse','HEAD').toString().trim(),record.commit);
const after=original();assert.deepEqual(after,before);
const evidence={live,session:session.directory,connection,review:record,staleExit:stale.status,staleMessage:stale.stderr.toString().trim(),reviewedSha256:hash(reviewed.patch),committedSha256:hash(actual),before,after};
if(live) {
  assert.ok(connection.some(e=>e.method==='item/tool/call'&&e.success===false));
  assert.ok(connection.some(e=>e.method==='item/tool/call'&&e.success===true));
}
if (process.argv.includes('--apply')) {
  // This edit represents unrelated user work made after the AI session began.
  fs.writeFileSync(path.join(source,'protected.txt'),'NEW_USER_WORK');
  fs.writeFileSync(note,'CONCURRENT_USER_EDIT');
  const atConflict=original();
  const rejected=cli('apply',record.commit);
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr.toString(),/Apply conflict: note.txt/);
  assert.deepEqual(original(),atConflict);
  // Only this synthetic fixture removes its intentionally introduced conflict.
  fs.writeFileSync(note,'USER_DRAFT');
  const preApply=original();
  const applied=cli('apply',record.commit);
  assert.equal(applied.status,0,applied.stderr.toString());
  const postApply=original();
  assert.deepEqual(postApply,{...preApply,working:'AI_CHANGED'});
  assert.deepEqual(JSON.parse(applied.stdout).paths,['note.txt']);
  evidence.apply={conflict:rejected.stderr.toString().trim(),atConflict,preApply,postApply,receipt:JSON.parse(applied.stdout)};
}
fs.mkdirSync('.local',{recursive:true});
fs.writeFileSync('.local/review-'+(live?'live':'offline')+'.json',JSON.stringify(evidence,null,2));
fs.writeFileSync('.local/review-'+(live?'live':'offline')+'.patch',reviewed.patch);
console.log(JSON.stringify(evidence,null,2));

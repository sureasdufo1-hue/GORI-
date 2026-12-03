import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {diffArgs,repository,reviewOrCommit} from '../src/review.mjs';

test('later audited edit invalidates review; only final net changes survive confirmation',t=>{
  const root=fixtureRoot('review-test-');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'source');fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'a.txt'),'draft');
  const session=createSession(source,path.join(root,'sessions'));
  const write=(id,content)=>session.execute(id,{operation:'write',path:'a.txt',content});
  write('1','intermediate');
  const first=reviewOrCommit(session.directory);
  write('2','final');
  assert.throws(()=>reviewOrCommit(session.directory,first.reviewId),/stale/);
  const last=reviewOrCommit(session.directory);
  assert.match(last.patch.toString(),/-draft/);assert.match(last.patch.toString(),/\+final/);
  assert.doesNotMatch(last.patch.toString(),/intermediate/);
  const accepted=reviewOrCommit(session.directory,last.reviewId);
  assert.deepEqual(reviewOrCommit(session.directory,last.reviewId),accepted);
});

test('review and commit batch Git calls while preserving patch and binary blobs',t=>{
  const root=fixtureRoot('review-batch-');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'source');
  const nested=path.join(source,'nested','한글');
  fs.mkdirSync(nested,{recursive:true});
  for(let i=0;i<32;i++) fs.writeFileSync(path.join(nested,`${i}.txt`),`file ${i}\r\n`);
  const binary=Buffer.concat([Buffer.from([0,255,13,10]),Buffer.from('done\nblob\nmark :1\n')]);
  fs.writeFileSync(path.join(nested,'binary file.bin'),binary);
  fs.writeFileSync(path.join(source,'edit.txt'),'base\r\n');
  const session=createSession(source,path.join(root,'sessions'));
  session.execute('1',{operation:'write',path:'edit.txt',content:'reviewed\r\n'});

  const run=childProcess.execFileSync;
  let gitCalls=0;
  t.mock.method(childProcess,'execFileSync',(command,...args)=>{
    if(command==='git') gitCalls++;
    return run(command,...args);
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});

  const review=reviewOrCommit(session.directory);
  const reviewCalls=gitCalls;
  const accepted=reviewOrCommit(session.directory,review.reviewId);
  const commitCalls=gitCalls-reviewCalls;
  const {git,tree}=repository(session.directory);
  assert.deepEqual(git([...diffArgs,accepted.parent,accepted.commit,'--']),review.patch);
  assert.deepEqual(git(['show',`${accepted.commit}:nested/한글/binary file.bin`]),binary);
  assert.equal(tree([]),git(['mktree','-z'],Buffer.alloc(0)).toString().trim());
  assert.ok(reviewCalls<=6,`review launched Git ${reviewCalls} times`);
  assert.ok(commitCalls<=10,`commit launched Git ${commitCalls} times`);
});

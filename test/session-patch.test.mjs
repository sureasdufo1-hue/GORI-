import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {reviewOrCommit} from '../src/review.mjs';
import {applyCommit} from '../src/apply.mjs';

test('controlled_file patch applies exact edits, rejects ambiguous/missing targets, and flows through review/commit/apply',()=>{
  const root=fixtureRoot('session-patch-');
  const source=path.join(root,'source');
  const storage=path.join(root,'sessions');
  fs.mkdirSync(source,{recursive:true});
  fs.writeFileSync(path.join(source,'app.mjs'),'const a = 1;\nconst b = 2;\nconst dup = 0;\nconst dup = 0;\n');
  fs.writeFileSync(path.join(source,'protected.txt'),'KEEP\n');

  try {
    const session=createSession(source,storage);

    // Protected path is denied by policy
    const deniedProtected=session.execute('p-1',{operation:'patch',path:'protected.txt',edits:[{oldText:'KEEP',newText:'HACK'}]});
    assert.equal(deniedProtected.status,'denied');
    assert.equal(deniedProtected.reason,'policy');

    // Missing target file is denied
    const deniedMissing=session.execute('p-2',{operation:'patch',path:'absent.mjs',edits:[{oldText:'x',newText:'y'}]});
    assert.equal(deniedMissing.status,'denied');
    assert.equal(deniedMissing.reason,'missing-target');

    // Non-matching oldText is denied without mutating file
    const deniedNotFound=session.execute('p-3',{operation:'patch',path:'app.mjs',edits:[{oldText:'const z = 9;',newText:'const z = 10;'}]});
    assert.equal(deniedNotFound.status,'denied');
    assert.equal(deniedNotFound.reason,'patch-not-found');

    // Ambiguous oldText (appears twice) is denied
    const deniedAmbiguous=session.execute('p-4',{operation:'patch',path:'app.mjs',edits:[{oldText:'const dup = 0;',newText:'const dup = 1;'}]});
    assert.equal(deniedAmbiguous.status,'denied');
    assert.equal(deniedAmbiguous.reason,'patch-ambiguous');

    // Valid multi-edit patch succeeds
    const ok=session.execute('p-5',{
      operation:'patch',
      path:'app.mjs',
      edits:[
        {oldText:'const a = 1;',newText:'const a = 10;'},
        {oldText:'const b = 2;',newText:'const b = 20;'}
      ]
    });
    assert.equal(ok.status,'executed');
    assert.equal(
      fs.readFileSync(path.join(session.workspace,'app.mjs'),'utf8'),
      'const a = 10;\nconst b = 20;\nconst dup = 0;\nconst dup = 0;\n'
    );

    // Full review -> commit -> apply pipeline accepts audited patch
    const review=reviewOrCommit(session.directory);
    assert.match(review.patch.toString('utf8'),/-const a = 1;/);
    assert.match(review.patch.toString('utf8'),/\+const a = 10;/);
    const committed=reviewOrCommit(session.directory,review.reviewId);
    const applied=applyCommit(session.directory,committed.commit);
    assert.deepEqual(applied.paths,['app.mjs']);
    assert.equal(
      fs.readFileSync(path.join(source,'app.mjs'),'utf8'),
      'const a = 10;\nconst b = 20;\nconst dup = 0;\nconst dup = 0;\n'
    );
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

test('controlled_file patch works under file-policy/3 scoped sessions',()=>{
  const root=fixtureRoot('scoped-patch-');
  const source=path.join(root,'source');
  const storage=path.join(root,'sessions');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.mkdirSync(path.join(source,'config'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','index.mjs'),'export const v = 1;\n');
  fs.writeFileSync(path.join(source,'config','lock.txt'),'LOCKED\n');

  try {
    const session=createSession(source,storage,{
      policyVersion:'file-policy/3',
      scope:{protectedPaths:['config'],excludePaths:[],contextPaths:[]}
    });
    const denied=session.execute('sp-1',{operation:'patch',path:'config/lock.txt',oldText:'LOCKED',newText:'OPEN'});
    assert.equal(denied.status,'denied');

    const ok=session.execute('sp-2',{operation:'patch',path:'src/index.mjs',oldText:'v = 1',newText:'v = 2'});
    assert.equal(ok.status,'executed');
    assert.equal(fs.readFileSync(path.join(session.workspace,'src','index.mjs'),'utf8'),'export const v = 2;\n');
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

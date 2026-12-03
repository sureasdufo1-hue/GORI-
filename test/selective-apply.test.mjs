import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {reviewOrCommit} from '../src/review.mjs';
import {applyCommit} from '../src/apply.mjs';
import {listenDashboard} from '../src/dashboard-server.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));

function prepareMultiFileSession(root,suffix) {
  const source=path.join(root,'source-'+suffix);
  const storage=path.join(root,'sessions-'+suffix);
  fs.mkdirSync(source,{recursive:true});
  fs.writeFileSync(path.join(source,'a.txt'),'A_ORIG\n');
  fs.writeFileSync(path.join(source,'b.txt'),'B_ORIG\n');
  fs.writeFileSync(path.join(source,'c.txt'),'C_ORIG\n');
  const session=createSession(source,storage);
  session.execute('e-1',{operation:'write',path:'a.txt',content:'A_AI\n'});
  session.execute('e-2',{operation:'write',path:'b.txt',content:'B_AI\n'});
  session.execute('e-3',{operation:'write',path:'c.txt',content:'C_AI\n'});
  const review=reviewOrCommit(session.directory);
  const committed=reviewOrCommit(session.directory,review.reviewId);
  return {source,storage,session,commit:committed.commit};
}

test('applyCommit supports selective file paths while ignoring unselected conflicts and rejecting invalid selections',()=>{
  const root=fixtureRoot('selective-apply-');
  try {
    const {source,session,commit}=prepareMultiFileSession(root,'core');

    // Invalid selections are rejected before touching original files
    assert.throws(()=>applyCommit(session.directory,commit,{paths:[]}),/non-empty array/);
    assert.throws(()=>applyCommit(session.directory,commit,{paths:['nonexistent.txt']}),/not in the committed diff/);
    assert.throws(()=>applyCommit(session.directory,commit,{paths:['a.txt','a.txt']}),/Duplicate/);

    // External edit to unselected b.txt does NOT block applying a.txt and c.txt
    fs.writeFileSync(path.join(source,'b.txt'),'B_USER_EDIT\n');
    const result=applyCommit(session.directory,commit,{paths:['c.txt','a.txt']});
    assert.deepEqual(result.paths,['a.txt','c.txt']);
    assert.equal(result.partial,true);
    assert.equal(fs.readFileSync(path.join(source,'a.txt'),'utf8'),'A_AI\n');
    assert.equal(fs.readFileSync(path.join(source,'b.txt'),'utf8'),'B_USER_EDIT\n');
    assert.equal(fs.readFileSync(path.join(source,'c.txt'),'utf8'),'C_AI\n');

    // CLI --paths test
    const cliCase=prepareMultiFileSession(root,'cli');
    const cliOut=JSON.parse(execFileSync(process.execPath,[
      cli,'session','apply',cliCase.session.directory,cliCase.commit,'--paths','b.txt'
    ],{encoding:'utf8',windowsHide:true}));
    assert.deepEqual(cliOut.paths,['b.txt']);
    assert.equal(cliOut.partial,true);
    assert.equal(fs.readFileSync(path.join(cliCase.source,'a.txt'),'utf8'),'A_ORIG\n');
    assert.equal(fs.readFileSync(path.join(cliCase.source,'b.txt'),'utf8'),'B_AI\n');
    assert.equal(fs.readFileSync(path.join(cliCase.source,'c.txt'),'utf8'),'C_ORIG\n');
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

test('dashboard POST /api/sessions/:id/apply accepts selective paths array',async()=>{
  const root=fixtureRoot('selective-apply-dash-');
  try {
    const {source,storage,session,commit}=prepareMultiFileSession(root,'dash');
    const {server,url}=await listenDashboard({storage,port:0});
    try {
      const boot=await fetch(url+'/api/bootstrap').then(r=>r.json());
      const res=await fetch(`${url}/api/sessions/${session.id}/apply`,{
        method:'POST',
        headers:{'Content-Type':'application/json','Origin':url,'X-HookAI-Token':boot.csrfToken},
        body:JSON.stringify({commitId:commit,paths:['a.txt']})
      });
      assert.equal(res.status,200);
      const body=await res.json();
      assert.deepEqual(body.paths,['a.txt']);
      assert.equal(body.partial,true);
      assert.equal(fs.readFileSync(path.join(source,'a.txt'),'utf8'),'A_AI\n');
      assert.equal(fs.readFileSync(path.join(source,'b.txt'),'utf8'),'B_ORIG\n');
    } finally {
      await new Promise(resolve=>server.close(resolve));
    }
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

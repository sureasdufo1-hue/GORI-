import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {handleMcpMessage} from '../src/mcp-gateway.mjs';
import {reviewOrCommit} from '../src/review.mjs';
import {applyCommit} from '../src/apply.mjs';

const mcpServerScript=fileURLToPath(new URL('../scripts/mcp-server.mjs',import.meta.url));

test('handleMcpMessage enforces policy, exposes controlled tools, and executes writes/patches',async()=>{
  const root=fixtureRoot('mcp-unit-');
  const source=path.join(root,'source');
  const storage=path.join(root,'sessions');
  fs.mkdirSync(source,{recursive:true});
  fs.writeFileSync(path.join(source,'app.ts'),'export const count: number = 1;\n');
  fs.writeFileSync(path.join(source,'protected.txt'),'SAFE\n');

  try {
    const session=createSession(source,storage);

    const init=await handleMcpMessage({jsonrpc:'2.0',id:1,method:'initialize',params:{}},session);
    assert.equal(init.result.protocolVersion,'2024-11-05');
    assert.equal(init.result.serverInfo.name,'hook-ai-mcp');

    const notif=await handleMcpMessage({jsonrpc:'2.0',method:'notifications/initialized'},session);
    assert.equal(notif,null);

    const list=await handleMcpMessage({jsonrpc:'2.0',id:2,method:'tools/list'},session);
    assert.deepEqual(list.result.tools.map(t=>t.name),['controlled_file']);

    // Denied protected file
    const denied=await handleMcpMessage({
      jsonrpc:'2.0',id:3,method:'tools/call',
      params:{name:'controlled_file',arguments:{operation:'write',path:'protected.txt',content:'NOPE'}}
    },session);
    assert.equal(denied.result.isError,true);
    assert.equal(JSON.parse(denied.result.content[0].text).status,'denied');

    // Allowed patch
    const patched=await handleMcpMessage({
      jsonrpc:'2.0',id:4,method:'tools/call',
      params:{name:'controlled_file',arguments:{operation:'patch',path:'app.ts',edits:[{oldText:'count: number = 1',newText:'count: number = 42'}]}}
    },session);
    assert.equal(patched.result.isError,false);
    assert.equal(JSON.parse(patched.result.content[0].text).status,'executed');
    assert.equal(fs.readFileSync(path.join(session.workspace,'app.ts'),'utf8'),'export const count: number = 42;\n');

    // Unknown tool is rejected
    const unknown=await handleMcpMessage({
      jsonrpc:'2.0',id:5,method:'tools/call',
      params:{name:'bash',arguments:{cmd:'whoami'}}
    },session);
    assert.equal(unknown.result.isError,true);
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

test('mcp-server.mjs runs end-to-end over stdio and produces reviewable, applyable session changes',async()=>{
  const root=fixtureRoot('mcp-e2e-');
  const source=path.join(root,'source');
  const storage=path.join(root,'sessions');
  const scopeFile=path.join(root,'scope.json');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.mkdirSync(path.join(source,'config'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','hello.mjs'),'export const msg = "old";\n');
  fs.writeFileSync(path.join(source,'config','secret.txt'),'PROTECTED\n');
  fs.writeFileSync(scopeFile,JSON.stringify({protectedPaths:['config'],excludePaths:[],contextPaths:['src/hello.mjs']}));

  try {
    const child=spawn(process.execPath,[
      mcpServerScript,'--source',source,'--scope-file',scopeFile,'--storage',storage,'--request','MCP E2E test'
    ],{stdio:['pipe','pipe','pipe'],windowsHide:true});

    const stderrLines=createInterface({input:child.stderr});
    const stdoutLines=createInterface({input:child.stdout});
    const nextStdout=()=>new Promise(resolve=>stdoutLines.once('line',line=>resolve(JSON.parse(line))));
    const created=await new Promise(resolve=>stderrLines.once('line',line=>resolve(JSON.parse(line))));
    assert.equal(created.event,'mcp.session.created');
    assert.ok(created.directory);

    const send=msg=>child.stdin.write(JSON.stringify(msg)+'\n');

    send({jsonrpc:'2.0',id:1,method:'initialize',params:{}});
    const init=await nextStdout();
    assert.equal(init.id,1);

    send({jsonrpc:'2.0',id:2,method:'tools/list'});
    const list=await nextStdout();
    assert.deepEqual(list.result.tools.map(t=>t.name),['controlled_file','controlled_rename']);

    send({jsonrpc:'2.0',id:3,method:'tools/call',params:{
      name:'controlled_file',
      arguments:{operation:'read',path:'src/hello.mjs'}
    }});
    const readRes=await nextStdout();
    assert.equal(readRes.result.isError,false);
    assert.equal(JSON.parse(readRes.result.content[0].text).content,'export const msg = "old";\n');

    send({jsonrpc:'2.0',id:4,method:'tools/call',params:{
      name:'controlled_file',
      arguments:{operation:'patch',path:'src/hello.mjs',edits:[{oldText:'"old"',newText:'"mcp-updated"'}]}
    }});
    const patchRes=await nextStdout();
    assert.equal(patchRes.result.isError,false);

    child.stdin.end();
    const exitCode=await new Promise(resolve=>child.once('close',resolve));
    stderrLines.close();
    stdoutLines.close();
    assert.equal(exitCode,0);

    // Review -> Commit -> Apply works identically for MCP sessions
    const review=reviewOrCommit(created.directory);
    const committed=reviewOrCommit(created.directory,review.reviewId);
    const applied=applyCommit(created.directory,committed.commit);
    assert.deepEqual(applied.paths,['src/hello.mjs']);
    assert.equal(fs.readFileSync(path.join(source,'src','hello.mjs'),'utf8'),'export const msg = "mcp-updated";\n');
  } finally {
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  }
});

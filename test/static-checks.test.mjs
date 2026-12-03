import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runStaticChecks} from '../src/static-checks.mjs';

const file=(path,content)=>({path,type:'file',content:Buffer.from(content).toString('base64')});
const directory=path=>({path,type:'directory'});
const outcome=(path,kind,status,reason)=>({path,kind,status,...(reason?{reason}:{})});
const json=(path,status,reason)=>outcome(path,'json-syntax',status,reason);
const js=(path,status,reason)=>outcome(path,'javascript-syntax',status,reason);

test('checks only net new or changed supported files and omits source from diagnostics',async ()=>{
  const baseline=[file('unchanged.json','not json'),file('deleted.mjs','export const ='),
    file('settings.json','{}'),file('notes.txt','previous')];
  const current=[baseline[0],file('settings.json','\ufeff{"enabled":true}'),
    file('broken.json','{"value":PRIVATE_FIXTURE_CONTENT}'),file('notes.txt','updated'),directory('folder.json')];
  const result=await runStaticChecks(baseline,current);
  assert.deepEqual(result,{
    status:'failed',files:[json('broken.json','failed','syntax-error'),json('settings.json','passed')],
    projectTests:{status:'not-run'},checkerVersion:'static-checks/1'
  });
  assert.ok(!JSON.stringify(result).includes('PRIVATE_FIXTURE_CONTENT'));
});

test('reports not-run when there are no changed supported regular files',async ()=>{
  const baseline=[file('unchanged.js','invalid export const'),file('deleted.json','{}')];
  const result=await runStaticChecks(baseline,[baseline[0],file('README.md','new')]);
  assert.deepEqual(result,{status:'not-run',files:[],projectTests:{status:'not-run'},checkerVersion:'static-checks/1'});
});

test('uses captured nearest package type, extension modes, and ambiguous JavaScript syntax detection',async ()=>{
  const baseline=[file('package.json','{"type":"module"}'),
    file('common/package.json','{"type":"commonjs"}'),file('loose/package.json','{"name":"loose"}')];
  const importer='import missing from "./never-resolved.mjs";';
  const current=[...baseline,
    file('script.js',importer),file('common/importer.js',importer),file('loose/importer.js',importer),
    file('common/script.mjs',importer),file('script.cjs','return;'),file('loose/invalid.js','const = 5')];
  const result=await runStaticChecks(baseline,current);
  assert.equal(result.status,'failed');
  assert.deepEqual(result.files,[
    js('common/importer.js','failed','syntax-error'),js('common/script.mjs','passed'),
    js('loose/importer.js','passed'),js('loose/invalid.js','failed','syntax-error'),
    js('script.cjs','passed'),js('script.js','passed')
  ]);
});

test('marks an invalid package context or unreadable snapshot text unavailable',async ()=>{
  const baseline=[file('package.json','{"type":')];
  const result=await runStaticChecks(baseline,[...baseline,file('entry.js','const x=1;'),
    file('text.json',Buffer.from([0xff,0xfe,0xff]))]);
  assert.equal(result.status,'unavailable');
  assert.deepEqual(result.files,[js('entry.js','unavailable','invalid-package-config'),
    json('text.json','unavailable','invalid-utf8')]);
});

test('does not execute checked code or preload inherited NODE_OPTIONS',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hookai-static-proof-'));
  const preload=path.join(root,'preload.cjs'),preloadMarker=path.join(root,'preloaded');
  const projectMarker=path.join(root,'executed');
  const writeMarker=marker=>'require("node:fs").writeFileSync('+JSON.stringify(marker)+',"unexpected");';
  fs.writeFileSync(preload,writeMarker(preloadMarker));
  const old=process.env.NODE_OPTIONS;
  t.after(()=>{
    if(old===undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS=old;
    for(const file of [preload,preloadMarker,projectMarker]) fs.rmSync(file,{force:true});
    fs.rmdirSync(root);
  });
  process.env.NODE_OPTIONS='--require "'+preload.replaceAll('\\','/')+'"';
  const result=await runStaticChecks([],[file('task.cjs',writeMarker(projectMarker))]);
  assert.deepEqual(result.files,[js('task.cjs','passed')]);
  assert.equal(fs.existsSync(preloadMarker),false);
  assert.equal(fs.existsSync(projectMarker),false);
});

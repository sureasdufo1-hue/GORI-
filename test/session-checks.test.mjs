import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {withIdleWorkspace} from '../src/run-lock.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const windows={skip:process.platform!=='win32'};

function fixture(t) {
  const root=fixtureRoot('session-checks-'),source=path.join(root,'source'),marker=path.join(root,'PROJECT_CODE_EXECUTED');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  const write=(name,content)=>fs.writeFileSync(path.join(source,name),content);
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  write('src/main.mjs','export const value = "HEAD";\n');write('settings.json','{"value":"HEAD"}\n');
  git('init','-q','--template=');git('add','src/main.mjs','settings.json');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  write('src/main.mjs','export const value = "STAGED";\n');git('add','src/main.mjs');
  write('src/main.mjs','export const value = "USER DRAFT";\n');write('user.txt','UNRELATED USER WORK');
  write('package.json',JSON.stringify({type:'module',scripts:{test:`node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'BAD')"`}}));
  const index=fs.readFileSync(path.join(source,'.git','index')),head=git('rev-parse','HEAD');
  const session=createSession(source,path.join(root,'sessions'),{policyVersion:'file-policy/3',scope:{}});
  const baseline=fs.readFileSync(session.baselinePath);
  const preserved=()=>{
    assert.deepEqual(fs.readFileSync(session.baselinePath),baseline,'Baseline bytes must remain unchanged');
    assert.deepEqual(fs.readFileSync(path.join(source,'.git','index')),index,'Original index bytes must remain unchanged');
    assert.deepEqual(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':src/main.mjs').toString(),'export const value = "STAGED";\n');
    assert.equal(fs.readFileSync(path.join(source,'src/main.mjs'),'utf8'),'export const value = "USER DRAFT";\n');
    assert.equal(fs.readFileSync(path.join(source,'settings.json'),'utf8'),'{"value":"HEAD"}\n');
    assert.equal(fs.readFileSync(path.join(source,'user.txt'),'utf8'),'UNRELATED USER WORK');
    assert.equal(fs.existsSync(marker),false,'Static checks executed project source or a package script');
  };
  t.after(()=>{try {preserved();} finally {fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});}});
  const invoke=(...args)=>spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8',timeout:30000});
  const ok=(...args)=>{const result=invoke(...args);assert.equal(result.status,0,result.stderr||result.error?.message);return JSON.parse(result.stdout);};
  const edit=(id,name,content)=>assert.equal(session.execute(id,{operation:'write',path:name,content}).status,'executed');
  const validChange=()=>{
    const body=`import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)},'PROJECT_SOURCE_SIDE_EFFECT_38ae');\nexport const value = 2;\n`;
    edit('javascript-change','src/main.mjs',body);edit('json-change','settings.json','{"value":2}\n');
    return body;
  };
  return {root,source,session,marker,invoke,ok,edit,validChange,preserved};
}

test('CLI static checks link changed files to actions and the accepted commit without executing project code',windows,t=>{
  const f=fixture(t),body=f.validChange(),report=f.ok('check',f.session.directory);
  assert.equal(report.status,'passed');assert.ok(typeof report.checkId==='string'&&report.checkId);
  assert.ok(typeof report.checkerVersion==='string'&&report.checkerVersion);
  assert.equal(report.projectTests.status,'not-run');
  const files=new Map(report.files.map(file=>[file.path,file]));
  assert.equal(files.get('src/main.mjs').kind,'javascript-syntax');assert.equal(files.get('src/main.mjs').status,'passed');
  assert.deepEqual(files.get('src/main.mjs').actionIds,['javascript-change']);
  assert.equal(files.get('settings.json').kind,'json-syntax');assert.equal(files.get('settings.json').status,'passed');
  assert.deepEqual(files.get('settings.json').actionIds,['json-change']);
  const events=f.ok('audit',f.session.directory).events,checked=events.filter(event=>event.type==='session.checked');
  assert.equal(checked.length,1);assert.deepEqual(checked[0].checks,report);
  assert.ok(!JSON.stringify(checked[0]).includes(body));
  assert.ok(!JSON.stringify(checked[0]).includes('PROJECT_SOURCE_SIDE_EFFECT_38ae'),'Check audit leaked JavaScript source');
  const review=f.ok('review',f.session.directory);assert.deepEqual(review.checks,report);
  const accepted=f.ok('commit',f.session.directory,review.reviewId);
  assert.equal(accepted.checksId,report.checkId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.session.directory,'commit-audit.json'))).checksId,report.checkId);
  f.preserved();
});

test('review reports checks as not run until requested and each new check invalidates an earlier review',windows,t=>{
  const f=fixture(t);f.validChange();
  const before=f.ok('review',f.session.directory);
  assert.deepEqual(before.checks,{status:'not-run',files:[],projectTests:{status:'not-run'}});
  const first=f.ok('check',f.session.directory),reviewed=f.ok('review',f.session.directory);
  assert.equal(first.status,'passed');assert.deepEqual(reviewed.checks,first);assert.notEqual(reviewed.reviewId,before.reviewId);
  const second=f.ok('check',f.session.directory);assert.equal(second.status,'passed');assert.notEqual(second.checkId,first.checkId);
  const stale=f.invoke('commit',f.session.directory,reviewed.reviewId);
  assert.equal(stale.status,1);assert.match(stale.stderr,/stale|changed|review/i);
  assert.equal(fs.existsSync(path.join(f.session.directory,'commit-audit.json')),false);
  const current=f.ok('review',f.session.directory);assert.deepEqual(current.checks,second);assert.notEqual(current.reviewId,reviewed.reviewId);
  assert.equal(f.ok('commit',f.session.directory,current.reviewId).checksId,second.checkId);f.preserved();
});

test('failed static syntax checks block commit and do not persist rejected source in the check event',windows,t=>{
  const f=fixture(t),javascript='const REJECTED_JAVASCRIPT_BODY_4cb6 = ;\n',json='{"label":"REJECTED_JSON_BODY_82d0",}\n';
  f.edit('bad-javascript','src/main.mjs',javascript);f.edit('bad-json','settings.json',json);
  const report=f.ok('check',f.session.directory);assert.equal(report.status,'failed');assert.equal(report.projectTests.status,'not-run');
  const files=new Map(report.files.map(file=>[file.path,file]));
  for(const [name,kind,id] of [['src/main.mjs','javascript-syntax','bad-javascript'],['settings.json','json-syntax','bad-json']]) {
    assert.equal(files.get(name).kind,kind);assert.equal(files.get(name).status,'failed');assert.deepEqual(files.get(name).actionIds,[id]);
  }
  const checked=f.ok('audit',f.session.directory).events.findLast(event=>event.type==='session.checked');
  assert.deepEqual(checked.checks,report);
  for(const fragment of [javascript,json,'REJECTED_JAVASCRIPT_BODY_4cb6','REJECTED_JSON_BODY_82d0']) {
    assert.ok(!JSON.stringify(checked).includes(fragment),'Syntax diagnostic copied rejected source into check audit');
  }
  const review=f.ok('review',f.session.directory);assert.deepEqual(review.checks,report);
  const refused=f.invoke('commit',f.session.directory,review.reviewId);
  assert.equal(refused.status,1);assert.match(refused.stderr,/check|syntax|failed|검사/i);
  assert.equal(fs.existsSync(path.join(f.session.directory,'commit-audit.json')),false);f.preserved();
});

test('a session with no net changes reports not-run rather than inventing a passed project test',windows,t=>{
  const f=fixture(t),report=f.ok('check',f.session.directory);
  assert.equal(report.status,'not-run');assert.deepEqual(report.files,[]);assert.equal(report.projectTests.status,'not-run');
  const checked=f.ok('audit',f.session.directory).events.findLast(event=>event.type==='session.checked');
  assert.deepEqual(checked.checks,report);f.preserved();
});

test('an unavailable JavaScript checker is distinguished from a completed failed check',windows,t=>{
  const f=fixture(t);f.validChange();
  const preload=path.join(f.root,'unavailable-checker.mjs');
  fs.writeFileSync(preload,`import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawn;
const unavailable=()=>Object.assign(new Error('Synthetic checker unavailable'),{code:'ENOENT'});
cp.spawn=function(file,args,...options){if(Array.isArray(args)&&args.includes('--check'))throw unavailable();return spawn(file,args,...options);};
syncBuiltinESMExports();`);
  const result=spawnSync(process.execPath,['--import',pathToFileURL(preload).href,cli,'session','check',f.session.directory],{
    windowsHide:true,encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout),files=new Map(report.files.map(file=>[file.path,file]));
  assert.equal(report.status,'unavailable');assert.equal(files.get('src/main.mjs').status,'unavailable');
  assert.equal(files.get('settings.json').status,'passed');assert.equal(report.projectTests.status,'not-run');
  const checked=f.ok('audit',f.session.directory).events.findLast(event=>event.type==='session.checked');
  assert.deepEqual(checked.checks,report);f.preserved();
});

test('external changes after a check cannot reuse its review or manufacture fresh audited checks',windows,t=>{
  const f=fixture(t);f.validChange();const checked=f.ok('check',f.session.directory),review=f.ok('review',f.session.directory);
  assert.equal(checked.status,'passed');
  fs.writeFileSync(path.join(f.session.workspace,'src/main.mjs'),'export const externallyEdited = 3;\n');
  for(const args of [['review',f.session.directory],['check',f.session.directory],['commit',f.session.directory,review.reviewId]]) {
    const refused=f.invoke(...args);assert.equal(refused.status,1);assert.match(refused.stderr,/unaudited|changed|stale/i);
  }
  assert.equal(fs.readFileSync(path.join(f.session.workspace,'src/main.mjs'),'utf8'),'export const externallyEdited = 3;\n');
  assert.equal(fs.existsSync(path.join(f.session.directory,'commit-audit.json')),false);f.preserved();
});

test('the idle workspace lock remains held across asynchronous check work',windows,async t=>{
  const {session}=fixture(t);
  let finish;
  const running=withIdleWorkspace(session.directory,()=>new Promise(resolve=>{ finish=resolve; }));
  try {
    assert.throws(()=>withIdleWorkspace(session.directory,()=>{}),/session is still running/i);
  } finally { finish('checked'); }
  assert.equal(await running,'checked');
  assert.equal(withIdleWorkspace(session.directory,()=>true),true);
});

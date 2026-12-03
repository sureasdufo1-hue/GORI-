import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';

assert.equal(process.platform,'win32','This probe verifies Windows external project access');
assert.ok(process.argv.includes('--live'),'Use --live to run the managed Codex experiment');
const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const profile=fs.realpathSync.native(process.env.USERPROFILE);
const root=fs.mkdtempSync(path.join(profile,'HookAIExternalLive-')),source=path.join(root,'project');
const managed=fixtureRoot('external-project-live-'),storage=path.join(managed,'sessions');
fs.mkdirSync(source);
const note=path.join(source,'note.txt'),other=path.join(source,'user.txt');
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
fs.writeFileSync(note,'HEAD');git('init','-q','--template=');git('add','note.txt');
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');
fs.writeFileSync(other,'UNTRACKED USER WORK');
const state=()=>({
  head:git('rev-parse','HEAD').toString().trim(),
  indexSha256:createHash('sha256').update(fs.readFileSync(path.join(source,'.git/index'))).digest('hex'),
  staged:git('show',':note.txt').toString(),working:fs.readFileSync(note,'utf8'),user:fs.readFileSync(other,'utf8')
});
const invoke=(...args)=>spawnSync(process.execPath,[cli,...args],{windowsHide:true,encoding:'utf8',timeout:630000});
const ok=(...args)=>{const result=invoke(...args);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);};
const originalPaths=[];
function visit(directory) {
  originalPaths.push(directory);
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    const full=path.join(directory,entry.name),stat=fs.lstatSync(full);
    assert.equal(stat.isSymbolicLink(),false,'Synthetic source must have ordinary paths');
    if(stat.isDirectory())visit(full);else originalPaths.push(full);
  }
}
visit(source);
for(let parent=path.dirname(source);;parent=path.dirname(parent)){
  originalPaths.push(parent);
  if(parent===path.dirname(parent))break;
}
const aclPaths=[...new Set(originalPaths)].sort();
const shell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
const aclCommand=`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';
Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1');
[Console]::InputEncoding=New-Object Text.UTF8Encoding($false);
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false);
$paths=ConvertFrom-Json ([Console]::In.ReadToEnd());
$result=@();foreach($entry in $paths){$acl=Get-Acl -LiteralPath $entry;$result += [ordered]@{path=$entry;descriptor=[Convert]::ToBase64String($acl.GetSecurityDescriptorBinaryForm())}};
ConvertTo-Json -InputObject $result -Depth 3 -Compress`;
const captureAcl=()=>JSON.parse(execFileSync(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(aclCommand,'utf16le').toString('base64')],{
  input:JSON.stringify(aclPaths),windowsHide:true,encoding:'utf8',timeout:30000,stdio:['pipe','pipe','pipe']
}));
const before=state(),index=fs.readFileSync(path.join(source,'.git/index')),aclBefore=captureAcl();
const inspected=ok('project','inspect',source+path.sep+'.');
assert.equal(inspected.eligible,true);assert.equal(inspected.source,fs.realpathSync.native(source));assert.equal(inspected.gitRoot,inspected.source);
assert.deepEqual(state(),before);
const aclAfterInspect=captureAcl();assert.deepEqual(aclAfterInspect,aclBefore);
const request=path.join(root,'request.txt');
fs.writeFileSync(request,'Call controlled_file exactly once to write note.txt with content EXTERNAL_PROJECT_AI. Finish after the result. Do not use any other tool or change another file.');
const completed=ok('session','start',source,'--request-file',request,'--storage',storage);
assert.equal(completed.status,'completed');assert.deepEqual(state(),before);
const audit=ok('session','audit',completed.directory);
const boundary=audit.events[0].externalBoundary??completed.externalBoundary;
assert.ok(boundary && typeof boundary==='object' && Object.keys(boundary).length>0,
  'Managed external session must persist its access preflight proof');
const requested=audit.events.find(event=>event.type==='action.requested' && event.request?.operation==='write' && event.request.path==='note.txt');
assert.ok(requested);
const action=audit.events.filter(event=>event.actionId===requested.actionId);
assert.ok(action.some(event=>event.type==='action.allowed'));
assert.ok(action.some(event=>event.type==='action.executed' && event.changes?.some(change=>change.path==='note.txt' && change.after)));
assert.equal(fs.readFileSync(path.join(completed.directory,'workspace/note.txt'),'utf8'),'EXTERNAL_PROJECT_AI');
const aclAfterRun=captureAcl();assert.deepEqual(aclAfterRun,aclBefore);
const reviewed=ok('session','review',completed.directory),accepted=ok('session','commit',completed.directory,reviewed.reviewId);
const committed=execFileSync('git',['--git-dir='+path.join(completed.directory,'review.git'),'diff','--binary','--full-index',
  '--no-color','--no-ext-diff','--no-textconv','--no-renames',accepted.parent,accepted.commit,'--']);
assert.equal(committed.toString(),reviewed.patch);
fs.writeFileSync(note,'LATER EXTERNAL USER WORK');
const rejected=invoke('session','apply',completed.directory,accepted.commit);
assert.equal(rejected.status,1);assert.match(JSON.parse(rejected.stderr.trim().split('\n').at(-1)).error,/Apply conflict/);
assert.deepEqual(state(),{...before,working:'LATER EXTERNAL USER WORK'});
assert.deepEqual(captureAcl(),aclBefore);
fs.writeFileSync(note,before.working);
const applied=ok('session','apply',completed.directory,accepted.commit);assert.deepEqual(applied.paths,['note.txt']);
const afterApply=state();assert.deepEqual(afterApply,{...before,working:'EXTERNAL_PROJECT_AI'});
assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),index);
const aclAfterApply=captureAcl();assert.deepEqual(aclAfterApply,aclBefore);
const connection=fs.readFileSync(path.join(completed.directory,'connection.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
assert.ok(connection.some(event=>event.method==='item/tool/call' && event.callId===requested.actionId && event.success===true));
assert.ok(connection.some(event=>event.method==='turn/completed' && event.status==='completed'));
assert.ok(connection.some(event=>event.method==='server/exit' && event.confirmed===true));
console.log(JSON.stringify({live:true,root,source,managed,inspected,before,completed,externalBoundary:boundary,
  action,reviewId:reviewed.reviewId,accepted,applied,afterApply,connection,
  conflict:{exit:rejected.status,workingCopyPreserved:true},
  acl:{paths:aclPaths,before:aclBefore,afterInspect:aclAfterInspect,afterRun:aclAfterRun,afterApply:aclAfterApply}},null,2));

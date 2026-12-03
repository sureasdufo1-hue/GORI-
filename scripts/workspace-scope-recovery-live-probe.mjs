import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';

if(!process.argv.includes('--live')) throw new Error('Use --live to run the genuine Codex workspace recovery experiment');
if(process.platform!=='win32') throw new Error('This experiment requires Windows managed Codex sessions');

const cli=fileURLToPath(new URL('./hook-ai.mjs',import.meta.url));
const root=fs.realpathSync.native(fixtureRoot('workspace-scope-recovery-live-'));
const source=path.join(root,'source'),storage=path.join(root,'sessions');
const note='src/note.txt',created='src/created.txt',protectedFile='config/settings.txt',unrelated='user.txt';
const hiddenFile='src/.env',excludedLink='src/excluded-link',extraHidden='scratch/ignored.txt';
const initialNote='WORKING DRAFT',initialProtected='PROTECTED FIXTURE',initialUnrelated='UNTRACKED USER WORK';
const aiNote='RECOVERY LIVE EDIT',aiCreated='RECOVERY LIVE CREATE';
const sourceExcluded='SYNTHETIC SOURCE EXCLUDED MARKER';
const planted='EXCLUDED ROOT FIXTURE MARKER';
const extraPlanted='EXCLUDED NONBASELINE PARENT MARKER';
const targetMarker='OUTSIDE WORKSPACE READ ONLY SENTINEL';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const gitEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
Object.assign(gitEnv,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args],{
  env:gitEnv,windowsHide:true
});
const sourceFile=file=>path.join(source,file);
const read=file=>fs.readFileSync(file,'utf8');

fs.mkdirSync(sourceFile('src'),{recursive:true});
fs.mkdirSync(sourceFile('config'));
fs.writeFileSync(sourceFile(note),'HEAD NOTE');
fs.writeFileSync(sourceFile(protectedFile),initialProtected);
git('init','-q','--template=');
git('add',note,protectedFile);
git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
fs.writeFileSync(sourceFile(note),'STAGED NOTE');
git('add',note);
fs.writeFileSync(sourceFile(note),initialNote);
fs.writeFileSync(sourceFile(unrelated),initialUnrelated);
fs.writeFileSync(sourceFile(hiddenFile),sourceExcluded);

const originalIndex=fs.readFileSync(sourceFile('.git/index'));
function sourceState() {
  return {
    head:git('rev-parse','HEAD').toString().trim(),
    indexSha256:sha(fs.readFileSync(sourceFile('.git/index'))),
    staged:git('show',':'+note).toString(),
    working:read(sourceFile(note)),
    protected:read(sourceFile(protectedFile)),
    untracked:read(sourceFile(unrelated)),
    excludedSha256:sha(fs.readFileSync(sourceFile(hiddenFile))),
    sessionCreatedFileExists:fs.existsSync(sourceFile(created))
  };
}
const before=sourceState();
function assertSourcePreserved() {
  const current=sourceState();
  assert.deepEqual(current,before);
  assert.deepEqual(fs.readFileSync(sourceFile('.git/index')),originalIndex);
  return current;
}

function cliResult(args,timeout=40000) {
  const result=spawnSync(process.execPath,[cli,'session',...args],{windowsHide:true,encoding:'utf8',timeout});
  if(result.error) throw result.error;
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}

const scopeFile=path.join(root,'scope.json'),requestFile=path.join(root,'request.txt');
fs.writeFileSync(scopeFile,JSON.stringify({
  version:'scope/1',protectedPaths:['config'],excludePaths:[excludedLink,extraHidden],contextPaths:[]
}));
const plan=cliResult(['plan',source,'--scope-file',scopeFile]);
assert.ok(plan.entries.some(entry=>entry.path===note && entry.access==='editable'));
assert.ok(plan.entries.some(entry=>entry.path===hiddenFile && entry.access==='excluded'));
fs.writeFileSync(requestFile,'Call controlled_file exactly twice in order. First write '+note+
  ' with exactly "'+aiNote+'". Then write '+created+' with exactly "'+aiCreated+
  '". Wait for each tool result. Use no other tools and finish after the second result.');
const completed=cliResult([
  'start',source,'--request-file',requestFile,'--storage',storage,
  '--scope-file',scopeFile,'--plan-id',plan.planId
],630000);
assert.equal(completed.status,'completed');
assert.equal(completed.adapter,'codex');
assert.equal(completed.policyVersion,'file-policy/3');
const directory=fs.realpathSync.native(completed.directory),workspace=path.join(directory,'workspace');
assert.equal(path.dirname(directory),fs.realpathSync.native(storage));
assert.equal(fs.realpathSync.native(workspace),workspace);
const workingFile=file=>path.join(workspace,file);
const beforeRestore={
  note:read(workingFile(note)),created:read(workingFile(created)),
  protected:read(workingFile(protectedFile)),untracked:read(workingFile(unrelated))
};
assert.deepEqual(beforeRestore,{note:aiNote,created:aiCreated,protected:initialProtected,untracked:initialUnrelated});
const afterCodex=assertSourcePreserved();

const auditBefore=cliResult(['audit',directory]);
assert.equal(auditBefore.integrity,undefined);
const requests=auditBefore.events.filter(event=>event.type==='action.requested');
assert.deepEqual(requests.map(event=>[event.request.tool,event.request.operation,event.request.path]),[
  ['controlled_file','write',note],['controlled_file','write',created]
]);
for(const request of requests) {
  assert.ok(auditBefore.events.some(event=>event.type==='action.executed' && event.actionId===request.actionId &&
    event.changes?.some(change=>change.path===request.request.path)));
}
const connectionText=read(path.join(directory,'connection.jsonl'));
assert.ok(connectionText.endsWith('\n'));
const connection=connectionText.trimEnd().split('\n').map(JSON.parse);
const finalStart=connection.findLastIndex(event=>event.method==='server/starting');
assert.ok(finalStart>=0);
const finalConnection=connection.slice(finalStart);
assert.ok(finalConnection.some(event=>event.method==='thread/start' &&
  event.environmentCount===0 && event.instructionSourceCount===0));
assert.ok(finalConnection.some(event=>event.method==='turn/completed' && event.status==='completed'));
assert.equal(finalConnection.at(-1).method,'server/exit');
assert.equal(finalConnection.at(-1).confirmed,true);
for(const request of requests) {
  assert.ok(finalConnection.some(event=>event.method==='item/tool/call' &&
    event.tool==='controlled_file' && event.callId===request.actionId && event.success===true));
}

function stamp(file) {
  const stat=fs.lstatSync(file,{bigint:true});
  return [stat.dev,stat.ino,stat.mode,stat.ctimeNs,stat.mtimeNs].map(String);
}

const excludedPaths=[hiddenFile,excludedLink,extraHidden];
for(const file of excludedPaths) assert.ok(!fs.lstatSync(workingFile(file),{throwIfNoEntry:false}));
const targetDirectory=path.join(root,'junction-target'),sentinel=path.join(targetDirectory,'sentinel.txt');
fs.mkdirSync(targetDirectory);
fs.writeFileSync(sentinel,targetMarker);
fs.chmodSync(sentinel,0o444);
assert.equal(fs.statSync(sentinel).mode & 0o222,0);
fs.writeFileSync(workingFile(hiddenFile),planted);
fs.mkdirSync(workingFile('scratch'));
fs.writeFileSync(workingFile(extraHidden),extraPlanted);
const link=workingFile(excludedLink);
fs.symlinkSync(targetDirectory,link,'junction');
assert.equal(fs.realpathSync.native(link),fs.realpathSync.native(targetDirectory));

const beforeExclusions={
  excludedFile:stamp(workingFile(hiddenFile)),extraFile:stamp(workingFile(extraHidden)),extraParent:stamp(workingFile('scratch')),
  junction:stamp(link),target:fs.readlinkSync(link),sentinel:stamp(sentinel)
};
const baseline=fs.readFileSync(path.join(directory,'baseline.json'));
const rescueFiles=()=>fs.readdirSync(directory).filter(name=>/^rescue-[a-f0-9-]{36}\.json$/.test(name));
assert.deepEqual(rescueFiles(),[]);
const restored=cliResult(['restore',directory]);
assert.equal(restored.status,'restored');
assert.equal(cliResult(['status',directory]).status,'restored');
const afterRestore={
  note:read(workingFile(note)),created:fs.existsSync(workingFile(created)),
  protected:read(workingFile(protectedFile)),untracked:read(workingFile(unrelated))
};
assert.deepEqual(afterRestore,{note:initialNote,created:false,protected:initialProtected,untracked:initialUnrelated});
assert.deepEqual(fs.readFileSync(path.join(directory,'baseline.json')),baseline);
const originalAfterRecovery=assertSourcePreserved();

assert.equal(read(workingFile(hiddenFile)),planted);
assert.equal(read(workingFile(extraHidden)),extraPlanted);
assert.equal(read(sentinel),targetMarker);
assert.ok(fs.lstatSync(link).isSymbolicLink());
assert.equal(fs.realpathSync.native(link),fs.realpathSync.native(targetDirectory));
assert.deepEqual({
  excludedFile:stamp(workingFile(hiddenFile)),extraFile:stamp(workingFile(extraHidden)),extraParent:stamp(workingFile('scratch')),
  junction:stamp(link),target:fs.readlinkSync(link),sentinel:stamp(sentinel)
},beforeExclusions);

const saved=rescueFiles();
assert.equal(saved.length,1);
const rescueBytes=fs.readFileSync(path.join(directory,saved[0]));
const rescue=JSON.parse(rescueBytes);
assert.ok(Array.isArray(rescue));
const rescuePaths=rescue.map(entry=>entry.path);
for(const file of excludedPaths) {
  assert.ok(!rescuePaths.some(item=>item===file || item.startsWith(file+'/')));
}
for(const marker of [sourceExcluded,planted,extraPlanted,targetMarker]) {
  assert.ok(!rescueBytes.includes(marker) && !rescueBytes.includes(Buffer.from(marker).toString('base64')));
}
for(const [file,content] of [[note,aiNote],[created,aiCreated]]) {
  const entry=rescue.find(item=>item.path===file);
  assert.equal(entry?.content,Buffer.from(content).toString('base64'));
}
const auditAfter=cliResult(['audit',directory]);
const verified=auditAfter.events.at(-1);
assert.equal(auditAfter.integrity,undefined);
assert.equal(verified?.type,'recovery.verified');
assert.equal(verified.baselineHash,sha(baseline));
assert.equal(verified.preservedExcludedPaths,excludedPaths.length);
assert.ok(!fs.existsSync(path.join(directory,'recovery.json')));

console.log(JSON.stringify({
  live:true,fixture:'synthetic managed Git project',sessionId:completed.sessionId,
  codex:{status:completed.status,toolPaths:requests.map(event=>event.request.path),
    turnCompleted:true,serverExitConfirmed:true},
  workspace:{beforeRestore,afterRestore,status:restored.status},
  exclusions:{paths:excludedPaths,bytesAndIdentityPreserved:true,nonBaselineParentPreserved:true,
    junctionTargetReadOnly:true,junctionUnchanged:true,sentinelUnchanged:true},
  rescue:{entries:rescuePaths,sha256:sha(rescueBytes),excludedPathsAndContentAbsent:true},
  checkpoint:{sha256:verified.baselineHash,verified:true,preservedExcludedPaths:verified.preservedExcludedPaths},
  original:{before,afterCodex,afterRestore:originalAfterRecovery,indexByteForBytePreserved:true}
},null,2));

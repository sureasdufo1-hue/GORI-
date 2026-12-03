import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import childProcess,{execFileSync,spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {fileURLToPath} from 'node:url';
import {dataRoot,fixtureRoot} from '../src/session.mjs';
import {inspectExternalProject,recheckExternalProject} from '../src/external-project.mjs';

const cli=fileURLToPath(new URL('../scripts/hook-ai.mjs',import.meta.url));
const windows=process.platform==='win32';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const profile=fs.realpathSync.native(process.env.USERPROFILE);
  const root=fs.mkdtempSync(path.join(profile,'HookAIExternalTest-')),source=path.join(root,'project');
  const managed=fixtureRoot('external-project-store-'),storage=path.join(managed,'sessions');
  fs.mkdirSync(source);
  const note=path.join(source,'note.txt'),other=path.join(source,'user.txt');
  const git=(...args)=>execFileSync('git',['--no-optional-locks','-c','core.autocrlf=false','-C',source,...args]);
  fs.writeFileSync(note,'HEAD');git('init','-q','--template=');git('add','note.txt');
  git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','initial');
  fs.writeFileSync(note,'STAGED');git('add','note.txt');fs.writeFileSync(note,'USER DRAFT');
  fs.writeFileSync(other,'UNTRACKED USER WORK');
  const request=path.join(root,'request.txt');fs.writeFileSync(request,'Write note.txt with test content in the isolated workspace.');
  const originalIndex=fs.readFileSync(path.join(source,'.git/index'));
  t.after(()=>{
    assert.equal(path.dirname(root),profile);assert.ok(path.basename(root).startsWith('HookAIExternalTest-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:30});
    fs.rmSync(managed,{recursive:true,force:true,maxRetries:4,retryDelay:30});
  });
  const invoke=(...args)=>{
    // External inspection runs several Windows ACL and sandbox subprocesses.
    const result=spawnSync(process.execPath,[cli,...args],{windowsHide:true,encoding:'utf8',timeout:120000});
    assert.ifError(result.error);
    return result;
  };
  const acl=()=>execFileSync('icacls',[source,'/T','/C','/L']);
  const files=()=>{
    const entries=[];
    const visit=(directory,relative='')=>{
      for(const item of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
        const name=relative?relative+'/'+item.name:item.name,full=path.join(directory,item.name),stat=fs.lstatSync(full);
        if(stat.isSymbolicLink()){entries.push([name,'link',fs.readlinkSync(full)]);continue;}
        if(stat.isDirectory()){entries.push([name,'directory']);visit(full,name);}
        else entries.push([name,digest(fs.readFileSync(full))]);
      }
    };
    visit(source);return entries;
  };
  const unchanged=()=>{
    assert.equal(fs.readFileSync(note,'utf8'),'USER DRAFT');assert.equal(fs.readFileSync(other,'utf8'),'UNTRACKED USER WORK');
    if(fs.lstatSync(path.join(source,'.git')).isDirectory())assert.deepEqual(fs.readFileSync(path.join(source,'.git/index')),originalIndex);
  };
  const reject=expected=>{
    const beforeAcl=acl(),beforeFiles=files(),parentAcl=execFileSync('icacls',[root]),profileAcl=execFileSync('icacls',[profile]);
    const inspected=invoke('project','inspect',source);
    assert.equal(inspected.status,1);assert.match(JSON.parse(inspected.stderr).error,expected);
    const started=invoke('session','start',source,'--request-file',request,'--storage',storage);
    assert.equal(started.status,1);assert.match(JSON.parse(started.stderr).error,expected);
    assert.ok(!started.stderr.includes('session.created'));assert.equal(started.stdout,'');
    assert.equal(fs.existsSync(storage),false,'Rejected source must not create session or launch Codex');
    assert.deepEqual(acl(),beforeAcl);assert.deepEqual(execFileSync('icacls',[root]),parentAcl);assert.deepEqual(execFileSync('icacls',[profile]),profileAcl);assert.deepEqual(files(),beforeFiles);unchanged();
  };
  return {root,source,managed,storage,note,git,invoke,acl,files,unchanged,reject};
}

test('external ordinary Git root is inspected read-only and canonicalized',{skip:!windows},t=>{
  const f=fixture(t),beforeAcl=f.acl(),beforeFiles=f.files();
  const result=f.invoke('project','inspect',f.source+path.sep+'.');
  assert.equal(result.status,0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.source,fs.realpathSync.native(f.source));assert.equal(report.gitRoot,report.source);assert.equal(report.eligible,true);
  assert.deepEqual(f.acl(),beforeAcl);assert.deepEqual(f.files(),beforeFiles);f.unchanged();
  assert.equal(fs.existsSync(f.storage),false);
});

test('external project proof cannot be reused after an otherwise safe ACL change',{skip:!windows},t=>{
  const f=fixture(t),proof=inspectExternalProject(f.source);
  const role=proof.externalBoundary.accounts.offline;
  // A read grant remains in the safe ACL envelope but must invalidate the captured fingerprint.
  execFileSync('icacls',[f.note,'/grant','*'+role+':(R)'],{windowsHide:true});
  const changedAcl=f.acl();
  assert.throws(()=>recheckExternalProject(f.source,proof.externalBoundary),/access permissions changed/);
  assert.deepEqual(f.acl(),changedAcl);
  f.unchanged();
});

test('external verification removes a probe folder held briefly by a Windows working-directory handle',{skip:!windows},async t=>{
  const f=fixture(t),beforeAcl=f.acl(),beforeFiles=f.files();
  const run=execFileSync,remove=fs.rmSync;
  const ready=path.join(f.root,'holder-ready'),release=path.join(f.root,'holder-release');
  const wait=new Int32Array(new SharedArrayBuffer(4));
  let folder,identity,closed,firstError,completedProbes=0;
  childProcess.execFileSync=(file,args,options)=>{
    const result=run(file,args,options);
    if(args?.[0]!=='sandbox'||!String(result).startsWith('OK ')||++completedProbes!==2) return result;
    const workspace=args[args.indexOf('-C')+1];
    folder=path.dirname(workspace);
    assert.equal(path.basename(workspace),'workspace');
    assert.equal(path.dirname(folder),path.join(fs.realpathSync.native(dataRoot),'access-probes'));
    assert.match(path.basename(folder),/^check-[A-Za-z0-9]+$/);
    assert.equal(fs.realpathSync.native(folder),folder);
    identity=fs.lstatSync(folder,{bigint:true}).ino;
    const holder=spawn(process.execPath,['-e',[
      'const fs=require("node:fs"); const [ready,release]=process.argv.slice(1);',
      'fs.writeFileSync(ready,"held",{flag:"wx"});',
      'const timer=setInterval(()=>{if(fs.existsSync(release)){clearInterval(timer);setTimeout(()=>process.exit(0),200);}},20);',
      'setTimeout(()=>process.exit(2),10000).unref();'
    ].join(' '),ready,release],{cwd:workspace,windowsHide:true,stdio:'ignore'});
    closed=once(holder,'close');
    const deadline=Date.now()+5000;
    while(!fs.existsSync(ready)&&Date.now()<deadline) Atomics.wait(wait,0,0,25);
    assert.ok(fs.existsSync(ready),'Owned fixture child should hold the working directory');
    return result;
  };
  syncBuiltinESMExports();
  fs.rmSync=(target,options)=>{
    try { return remove(target,options); }
    catch(error) {
      if(target===folder&&!firstError) {
        firstError=error.code;
        fs.writeFileSync(release,'release',{flag:'wx'});
      }
      throw error;
    }
  };
  try {
    const result=inspectExternalProject(f.source);
    assert.equal(result.eligible,true);
    assert.equal(completedProbes,2);
    assert.ok(['EPERM','EBUSY','ENOTEMPTY'].includes(firstError),String(firstError));
    assert.ok(!fs.existsSync(folder));
    assert.doesNotThrow(()=>recheckExternalProject(f.source,result.externalBoundary));
    assert.deepEqual(f.acl(),beforeAcl);
    assert.deepEqual(f.files(),beforeFiles);
    f.unchanged();
  } finally {
    childProcess.execFileSync=run;
    syncBuiltinESMExports();
    fs.rmSync=remove;
    if(closed) await closed;
    if(folder&&fs.existsSync(folder)) {
      assert.equal(fs.realpathSync.native(folder),folder);
      assert.equal(fs.lstatSync(folder,{bigint:true}).ino,identity);
      remove(folder,{recursive:true,force:true});
    }
  }
});

for(const permission of ['writable-child','parent-delete-child']) {
  test('external project rejects executor '+permission+' without altering ACLs or launching Codex',{skip:!windows},t=>{
    const f=fixture(t);
    const shell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const sid=execFileSync(shell,['-NoProfile','-NonInteractive','-Command',"(Get-LocalUser -Name CodexSandboxOffline -ErrorAction Stop).SID.Value"],{encoding:'utf8',windowsHide:true}).trim();
    assert.match(sid,/^S-1-5-/);
    const target=permission==='writable-child'?f.note:f.root,rights=permission==='writable-child'?'W':'DC';
    execFileSync('icacls',[target,'/grant','*'+sid+':('+rights+')'],{windowsHide:true});
    f.reject(/permission|access|writ|delet|sandbox|executor|protected|unsafe/i);
  });
}

for(const kind of ['file','junction']) {
  test('external project rejects a .git '+kind+' before any ACL or session changes',{skip:!windows},t=>{
    const f=fixture(t),gitDirectory=path.join(f.source,'.git'),savedGit=path.join(f.root,'git-data');
    fs.renameSync(gitDirectory,savedGit);
    if(kind==='file')fs.writeFileSync(gitDirectory,'gitdir: '+savedGit+'\n');
    else fs.symlinkSync(savedGit,gitDirectory,'junction');
    f.reject(/git|reparse|junction|directory|ordinary/i);
  });
}

test('external directory without an ordinary Git root is rejected before launch',{skip:!windows},t=>{
  const f=fixture(t),gitDirectory=path.join(f.source,'.git'),savedGit=path.join(f.root,'git-data');
  fs.renameSync(gitDirectory,savedGit);
  const beforeAcl=f.acl(),beforeFiles=f.files();
  const request=path.join(f.root,'request.txt');
  const result=f.invoke('session','start',f.source,'--request-file',request,'--storage',f.storage);
  assert.equal(result.status,1);assert.match(result.stderr,/Git|source|project|HookAI/i);
  assert.ok(!result.stderr.includes('session.created'));assert.equal(fs.existsSync(f.storage),false);
  assert.deepEqual(f.acl(),beforeAcl);assert.deepEqual(f.files(),beforeFiles);
});

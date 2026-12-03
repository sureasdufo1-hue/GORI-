import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {dataRoot} from './storage.mjs';
import {isolateWindowsSession} from './windows-isolation.mjs';

const commonRights=0x000d0110; // DELETE, WRITE_DAC, WRITE_OWNER, attributes and extended attributes.
const addOrWrite=0x6, deleteChild=0x40;
const hash=data=>createHash('sha256').update(data).digest('hex');

function rejected(message,cause) {
  return Object.assign(new Error('External project boundary: '+message,{cause}),{code:'EXTERNAL_PROJECT_UNSAFE'});
}

function canonicalLocal(value) {
  const lexical=path.resolve(value);
  if(!/^[a-z]:\\/i.test(lexical)) throw rejected('expected a local Windows drive');
  const real=fs.realpathSync.native(lexical);
  if(real.toLowerCase()!==lexical.toLowerCase()) throw rejected('path aliases and reparse points are unsupported');
  return real;
}

function collect(source) {
  const entries=[];
  function add(file,mask) {
    if(entries.length===16384) throw rejected('source contains more than 16384 objects to verify');
    const stat=fs.lstatSync(file,{bigint:true});
    if(stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink!==1n))) {
      throw rejected('unsupported source file link or type: '+file);
    }
    if(canonicalLocal(file).toLowerCase()!==file.toLowerCase()) throw rejected('source path changed');
    entries.push({file,mask,device:String(stat.dev),inode:String(stat.ino),directory:stat.isDirectory()});
    return stat;
  }
  const parents=[];
  for(let cursor=path.dirname(source);;cursor=path.dirname(cursor)) {
    parents.unshift(cursor);
    if(cursor===path.dirname(cursor)) break;
  }
  for(const parent of parents) {
    if(!add(parent,commonRights|deleteChild).isDirectory()) throw rejected('source parent is not a directory');
  }
  function visit(file,depth) {
    if(depth>64) throw rejected('source directory nesting exceeds 64 levels');
    const type=fs.lstatSync(file,{bigint:true}).isDirectory();
    const stat=add(file,commonRights|addOrWrite|(type?deleteChild:0));
    if(type!==stat.isDirectory()) throw rejected('source entry type changed');
    if(!type) return;
    for(const name of fs.readdirSync(file).sort()) {
      if(name.toLowerCase()==='.git' && depth!==0) throw rejected('nested .git metadata is unsupported');
      visit(path.join(file,name),depth+1);
    }
  }
  visit(source,0);
  return entries;
}

function ordinaryGitDirectory(source) {
  const gitDir=path.join(source,'.git');
  const gitStat=fs.lstatSync(gitDir,{throwIfNoEntry:false});
  if(!gitStat?.isDirectory() || gitStat.isSymbolicLink()) throw rejected('an ordinary Git source root with a local .git directory is required');
  canonicalLocal(gitDir);
  return gitDir;
}

export function verifyExternalGit(source) {
  const gitDir=ordinaryGitDirectory(source);
  const config=path.join(gitDir,'config');
  const configStat=fs.lstatSync(config,{throwIfNoEntry:false});
  if(!configStat?.isFile() || configStat.nlink!==1) throw rejected('an ordinary local Git configuration is required');
  canonicalLocal(config);
  const index=path.join(gitDir,'index'),indexStat=fs.lstatSync(index,{throwIfNoEntry:false});
  if(indexStat) {
    if(!indexStat.isFile() || indexStat.nlink!==1) throw rejected('linked Git index is unsupported');
    canonicalLocal(index);
  }
  if(['commondir','gitdir','worktrees','modules','objects/info/alternates','objects/info/http-alternates']
      .some(name=>fs.lstatSync(path.join(gitDir,name),{throwIfNoEntry:false}))) {
    throw rejected('linked or redirected .git metadata is unsupported');
  }
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL'});
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8',env,windowsHide:true,timeout:10000,maxBuffer:256*1024});
  try {
    const configKeys=git('config','--file',config,'--no-includes','--null','--name-only','--list').split('\0');
    if(configKeys.some(key=>/^(include(?:if)?\.|core\.worktree$|extensions\.worktreeconfig$)/i.test(key))) {
      throw rejected('Git config includes and redirected work trees are unsupported');
    }
    const [inside,top,metadata]=git('-C',source,'-c','core.fsmonitor=false','rev-parse','--is-inside-work-tree',
      '--show-toplevel','--absolute-git-dir').trimEnd().split(/\r?\n/);
    if(inside!=='true' || canonicalLocal(top)!==source || canonicalLocal(metadata)!==gitDir) {
      throw rejected('the selected folder must be the contained Git root');
    }
  } catch(error) { if(error.code==='EXTERNAL_PROJECT_UNSAFE') throw error; throw rejected('could not verify the local Git root',error); }
}

const powerShell=()=>path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const helper=name=>fileURLToPath(new URL('./external-access/'+name,import.meta.url));
const manifest=entries=>entries.map(({file,mask})=>`${mask.toString(16)}\t${Buffer.from(file,'utf8').toString('base64')}`).join('\n')+'\n';

function readAcl(entries) {
  const result=execFileSync(powerShell(),['-NoProfile','-NonInteractive','-File',helper('acl-proof.ps1')],{
    encoding:'utf8',input:manifest(entries),windowsHide:true,stdio:['pipe','pipe','pipe'],timeout:90000,maxBuffer:256*1024
  });
  const proof=JSON.parse(result);
  if(proof?.checked!==entries.length || !/^[a-f0-9]{64}$/.test(proof.fingerprint) ||
      !/^S-1-[0-9-]+$/.test(proof.accounts?.offline) || !/^S-1-[0-9-]+$/.test(proof.accounts?.online) ||
      proof.accounts.offline===proof.accounts.online) throw rejected('invalid Windows ACL proof');
  return proof;
}

function removeProbeDirectory(folder,original) {
  const wait=new Int32Array(new SharedArrayBuffer(4));
  for(let attempt=0;;attempt++) {
    const current=fs.lstatSync(folder,{bigint:true,throwIfNoEntry:false});
    if(!current) return;
    if(!current.isDirectory() || current.dev!==original.dev || current.ino!==original.ino ||
        fs.realpathSync.native(folder)!==folder) throw rejected('verification directory changed before cleanup');
    try {
      fs.rmSync(folder,{recursive:true,force:true});
      return;
    } catch(error) {
      // A lingering Windows directory handle can fail the entire recursive removal immediately.
      if(attempt>=8 || !['EPERM','EBUSY','ENOTEMPTY'].includes(error.code)) throw error;
      Atomics.wait(wait,0,0,50*(attempt+1));
    }
  }
}

function executeTokenProbes(entries,accounts) {
  const store=path.join(dataRoot,'access-probes');
  fs.mkdirSync(store,{recursive:true});
  const folder=fs.mkdtempSync(path.join(fs.realpathSync.native(store),'check-'));
  const identity=fs.lstatSync(folder,{bigint:true});
  const dummy=path.join(folder,'source'),workspace=path.join(folder,'workspace');
  try {
    fs.mkdirSync(dummy);fs.mkdirSync(workspace);
    for(const name of ['audit.jsonl','baseline.json']) fs.writeFileSync(path.join(folder,name),'');
    const isolation=isolateWindowsSession({source:dummy,directory:folder,workspace});
    if(isolation.executor!==accounts.offline) throw rejected('sandbox account changed during verification');
    const control=path.join(workspace,'permission-control.txt');
    fs.writeFileSync(control,'permission control');
    const binary=path.join(folder,'permission-probe.exe');
    const compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
    execFileSync(compiler,['/nologo','/target:exe','/out:'+binary,helper('PermissionProbe.cs')],{
      windowsHide:true,stdio:'pipe',timeout:30000
    });
    const digest=hash(fs.readFileSync(binary));
    execFileSync(path.join(process.env.SystemRoot,'System32','icacls.exe'),[binary,'/grant',
      '*'+accounts.offline+':(RX)','*'+accounts.online+':(RX)'],{windowsHide:true,stdio:'pipe',timeout:10000});
    const cli=process.env.CODEX_SANDBOX_BIN||'codex';
    const version=execFileSync(cli,['--version'],{encoding:'utf8',windowsHide:true,stdio:'pipe',timeout:10000}).trim();
    if(!/^codex-cli [\d.a-z-]+$/i.test(version)) throw rejected('unverified Codex sandbox executable');
    const input=manifest(entries);
    const profile='hookai_external_'+randomUUID().replaceAll('-','');
    for(const kind of ['offline','online']) {
      if(hash(fs.readFileSync(binary))!==digest) throw rejected('permission probe executable changed');
      const nonce=randomUUID();
      const output=execFileSync(cli,['sandbox','-P',profile,'-C',workspace,
        '-c','windows.sandbox="elevated"','-c','sandbox_workspace_write.writable_roots=[]',
        '-c','permissions.'+profile+'.filesystem={'+JSON.stringify(folder)+'="read",'+JSON.stringify(workspace)+'="write"}',
        '-c','permissions.'+profile+'.network.enabled='+(kind==='online'),
        '--',binary,accounts[kind],nonce,control],{
        input,encoding:'utf8',cwd:workspace,windowsHide:true,stdio:['pipe','pipe','pipe'],timeout:90000,maxBuffer:256*1024
      });
      if(output.trim()!==`OK ${accounts[kind]} ${nonce} ${entries.length}`) throw rejected('Codex '+kind+' access proof was incomplete');
    }
    if(hash(fs.readFileSync(binary))!==digest) throw rejected('permission probe executable changed');
    return version;
  } finally {
    removeProbeDirectory(folder,identity);
  }
}

function collectProof(source) {
  ordinaryGitDirectory(source);
  const entries=collect(source),acl=readAcl(entries);
  verifyExternalGit(source);
  return {entries,acl,identity:hash(JSON.stringify(entries))};
}

function protectErrors(check) {
  try { return check(); }
  catch(error) {
    if(error.code==='EXTERNAL_PROJECT_UNSAFE') throw error;
    const diagnostic=error.stderr?.toString().trim();
    let detail;
    if(diagnostic) {
      try {
        const message=JSON.parse(diagnostic);
        if(message.code==='EXTERNAL_ACL_UNPROVEN' && typeof message.error==='string') detail='ACL permission check: '+message.error;
      } catch { /* The native sandbox probe uses a separate diagnostic format. */ }
      detail??=diagnostic.split(/\r?\n/).find(line=>/^PROBE_[A-Z]+(?: |$)/.test(line));
    }
    throw rejected(detail?.slice(0,420)||'Windows permissions or the Codex sandbox could not be verified',error);
  }
}

export function inspectExternalProject(value) {
  return protectErrors(()=>{
    if(process.platform!=='win32') throw rejected('external project verification requires Windows');
    const source=canonicalLocal(value);
    if(source===path.dirname(source)) throw rejected('a drive root cannot be a project');
    const contains=(root,entry)=>{
      const relative=path.relative(root,entry);
      return relative==='' || (relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative));
    };
    for(const protectedRoot of [dataRoot,os.tmpdir(),process.env.TEMP,process.env.TMP].filter(Boolean)) {
      if(contains(protectedRoot,source)||contains(source,protectedRoot)) {
        throw rejected('source overlaps manager storage or a temporary directory');
      }
    }
    const before=collectProof(source);
    const sandboxCli=executeTokenProbes(before.entries,before.acl.accounts);
    const boundary={version:1,identity:before.identity,aclFingerprint:before.acl.fingerprint,
      accounts:before.acl.accounts,checked:before.acl.checked,sandboxCli};
    recheckExternalProject(source,boundary);
    return {source,gitRoot:source,eligible:true,externalBoundary:boundary};
  });
}

export function recheckExternalProject(source,expected) {
  protectErrors(()=>{
    const {acl,identity}=collectProof(source);
    if(identity!==expected.identity) throw rejected('project paths or file identity changed after verification');
    if(acl.fingerprint!==expected.aclFingerprint || acl.accounts.offline!==expected.accounts.offline ||
        acl.accounts.online!==expected.accounts.online) throw rejected('project access permissions changed after verification');
  });
}

import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {projectStorage} from './storage.mjs';

const leaseFile='producer-job.json';
const binaryFile='producer-job.exe';
const legacyBinaryFile='producer-supervisor.exe';
const ticketFile='producer-launch.ticket';
const jobNamePattern=/^Global\\HookAI-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

function unconfirmed(cause) {
  return Object.assign(new Error('Codex process tree shutdown could not be confirmed; workspace stays protected',{cause}),
    {code:'CODEX_STOP_UNCONFIRMED'});
}

function readLease(directory) {
  let text;
  try { text=fs.readFileSync(path.join(directory,leaseFile),'utf8'); }
  catch(error) { if(error.code==='ENOENT') return null; throw error; }
  const lease=JSON.parse(text);
  if(lease?.version!==1 || lease.sessionId!==path.basename(directory) || !jobNamePattern.test(lease.name) ||
      (lease.helperFile!==undefined && lease.helperFile!==binaryFile) ||
      !/^[a-f0-9]{64}$/.test(lease.helperSha256)) throw new Error('Invalid producer job record');
  return lease;
}

function verifiedBinary(directory,lease) {
  const binary=path.join(directory,lease.helperFile??legacyBinaryFile);
  const stat=fs.lstatSync(binary);
  if(!stat.isFile() || stat.nlink!==1 || sha(fs.readFileSync(binary))!==lease.helperSha256) {
    throw new Error('Producer supervisor integrity check failed');
  }
  return binary;
}

function invoke(binary,args) {
  return execFileSync(binary,args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:18000}).trim();
}

function requireEmpty(binary,name) {
  if(invoke(binary,['query',name])!=='0') throw new Error('Producer job still has active processes');
}

export function assertManagedProducerStopped(directory) {
  try {
    const lease=readLease(directory);
    if(!lease) return false;
    const binary=verifiedBinary(directory,lease);
    // The native supervisor opens this before it can create the job and denies
    // delete sharing. If it hasn't opened it yet, removal makes a late launch fail.
    try { fs.unlinkSync(path.join(directory,ticketFile)); }
    catch(error) { if(error.code!=='ENOENT') throw error; }
    requireEmpty(binary,lease.name);
    return true;
  } catch(error) { throw unconfirmed(error); }
}

function compileSupervisor(directory) {
  const compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  const source=fileURLToPath(new URL('./process-job/ProcessJob.cs',import.meta.url));
  const staging=path.join(directory,'producer-supervisor-'+randomUUID()+'.exe');
  const binary=path.join(directory,binaryFile);
  // Framework csc also creates temporary files alongside its output. Use the
  // manager's protected project metadata rather than the nested session path.
  fs.mkdirSync(projectStorage,{recursive:true});
  const build=fs.mkdtempSync(path.join(fs.realpathSync.native(projectStorage),'.job-'));
  const compiled=path.join(build,'job.exe');
  let copied=false;
  try {
    execFileSync(compiler,['/nologo','/target:exe','/optimize+','/out:'+compiled,source],{
      windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:30000
    });
    fs.copyFileSync(compiled,staging,fs.constants.COPYFILE_EXCL);
    copied=true;
    const handle=fs.openSync(staging,'r+');
    try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    fs.renameSync(staging,binary);
  } finally {
    if(copied) fs.rmSync(staging,{force:true});
    fs.rmSync(compiled,{force:true});
    fs.rmdirSync(build);
  }
  return binary;
}

function resolveExecutable(executable,cwd) {
  const hasPath=path.isAbsolute(executable) || /[\\/]/.test(executable);
  const name=path.extname(executable)?executable:executable+'.exe';
  const candidates=hasPath?[path.resolve(cwd,name)]:
    (process.env.Path??process.env.PATH??'').split(path.delimiter).filter(Boolean).map(folder=>path.join(folder,name));
  for(const candidate of candidates) {
    if(path.extname(candidate).toLowerCase()!=='.exe' || !fs.existsSync(candidate)) continue;
    const file=fs.realpathSync.native(candidate);
    if(fs.statSync(file).isFile()) return file;
  }
  throw new Error('A native Codex executable is required for managed Windows sessions');
}

export function prepareProducerJob(directory) {
  if(process.platform!=='win32') throw new Error('Managed process jobs require Windows');
  directory=fs.realpathSync.native(directory);
  if(readLease(directory)) throw new Error('A producer job already exists for this session');
  const binary=compileSupervisor(directory);
  const pid=String(process.pid), creation=invoke(binary,['identity',pid]);
  if(!/^\d{1,20}$/.test(creation)) throw new Error('Invalid Windows manager identity');
  const lease={version:1,sessionId:path.basename(directory),name:'Global\\HookAI-'+randomUUID(),
    helperFile:binaryFile,helperSha256:sha(fs.readFileSync(binary))};
  const ticket=path.join(directory,ticketFile),nonce=randomUUID();
  fs.writeFileSync(ticket,nonce,{flag:'wx',flush:true});
  const temporary=path.join(directory,leaseFile+'.'+randomUUID()+'.tmp');
  try {
    fs.writeFileSync(temporary,JSON.stringify(lease),{flag:'wx',flush:true});
    fs.renameSync(temporary,path.join(directory,leaseFile));
  } finally { fs.rmSync(temporary,{force:true}); }
  const checkedBinary=()=>verifiedBinary(directory,lease);
  return {
    name:lease.name,
    spawn(executable,args,{cwd}) {
      let saved;
      try { saved=fs.readFileSync(ticket,'utf8'); }
      catch(error) { if(error.code!=='ENOENT') throw error; }
      if(saved!==nonce) throw new Error('Producer launch ticket was retired');
      return spawn(checkedBinary(),['run',lease.name,pid,creation,ticket,nonce,resolveExecutable(executable,cwd),...args],
        {cwd,windowsHide:true,stdio:['pipe','pipe','pipe']});
    },
    verifyEmpty() {
      try { requireEmpty(checkedBinary(),lease.name); }
      catch(error) { throw unconfirmed(error); }
    },
    assertStopped() { assertManagedProducerStopped(directory); },
    terminate() { return invoke(checkedBinary(),['terminate',lease.name]); }
  };
}

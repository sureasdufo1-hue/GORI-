import fs from 'node:fs';
import path from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {dataRoot} from '../storage.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const nativeSource=fileURLToPath(new URL('./ProjectTestRunner.cs',import.meta.url));
const grantScript=fileURLToPath(new URL('./grant-isolation.ps1',import.meta.url));
const unavailable=(reason,more={})=>({status:'unavailable',reason,...more});
function plain(file,{directory=true}={}) {
  const parent=path.dirname(file);if(parent!==file) plain(parent);
  const stat=fs.lstatSync(file);
  if(stat.isSymbolicLink() || fs.realpathSync.native(file)!==file ||
      (directory?!stat.isDirectory():!stat.isFile()||stat.nlink!==1)) throw new Error('Unsupported test container path');
  return stat;
}
function tree(directory) {
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})) {
    const file=path.join(directory,entry.name);plain(file,{directory:entry.isDirectory()});
    if(entry.isDirectory()) tree(file);
  }
}
function inside(parent,child) {
  const relative=path.relative(parent,child);
  return relative&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
}
function native(binary,args) {
  return execFileSync(binary,args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:15000,maxBuffer:8192}).trim();
}

// This adapter only launches a reviewed test in an immutable captured tree.
// It never executes project code as the manager and never removes retained data.
export async function runProjectTestContainer({runDirectory,workspace,scratch,testPath}) {
  if(process.platform!=='win32') return unavailable('windows-required',{processTreeStopped:true});
  let binary,jobName,launched=false;
  try {
    for(const value of [runDirectory,workspace,scratch,testPath]) if(typeof value!=='string'||!path.isAbsolute(value)) throw new Error('Absolute paths required');
    const root=fs.realpathSync.native(dataRoot);plain(runDirectory);plain(workspace);plain(scratch);plain(testPath,{directory:false});
    if(!inside(root,runDirectory)||path.dirname(workspace)!==runDirectory||path.dirname(scratch)!==runDirectory||workspace===scratch||
        !inside(workspace,testPath)||!/\.(?:mjs|cjs|js)$/i.test(testPath)) throw new Error('Test container paths outside owned scope');
    tree(workspace);tree(scratch);
    fs.writeFileSync(path.join(runDirectory,'container-prepared'),'',{flag:'wx',flush:true});
    const compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
    binary=path.join(runDirectory,'project-test-runner.exe');
    execFileSync(compiler,['/nologo','/target:exe','/optimize+','/out:'+binary,nativeSource],{windowsHide:true,stdio:'pipe',timeout:30000});
    const name='hookai-test-'+randomUUID(),sid=native(binary,['sid',name]);
    if(!/^S-1-15-2-(?:\d+-){6}\d+$/.test(sid)) throw new Error('Invalid container SID proof');
    const runtime=path.join(runDirectory,'runtime');fs.mkdirSync(runtime);
    const trustedNode=fs.realpathSync.native(process.execPath);plain(trustedNode,{directory:false});
    const originalHash=hash(fs.readFileSync(trustedNode)),node=path.join(runtime,'node.exe');
    fs.copyFileSync(trustedNode,node,fs.constants.COPYFILE_EXCL);
    if(hash(fs.readFileSync(node))!==originalHash||hash(fs.readFileSync(trustedNode))!==originalHash) throw new Error('Runtime copy integrity failure');
    const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const grant=JSON.parse(execFileSync(shell,['-NoProfile','-NonInteractive','-File',grantScript],{
      input:JSON.stringify({runDirectory,workspace,scratch,runtime,sid}),encoding:'utf8',windowsHide:true,stdio:['pipe','pipe','pipe'],timeout:30000
    }));
    if(grant.granted!==true) throw new Error('Container ACL verification missing');
    const managerPid=String(process.pid),creation=native(binary,['identity',managerPid]);
    if(!/^\d+$/.test(creation)) throw new Error('Manager identity unavailable');
    jobName='Global\\HookAI-Test-'+randomUUID();
    const ticket=path.join(runDirectory,'container-launch.ticket'),nonce=randomUUID();
    fs.writeFileSync(ticket,nonce,{flag:'wx',flush:true});
    const lease={version:1,jobName,managerPid:Number(managerPid),managerCreation:creation,sid,containerName:name,
      helperSha256:hash(fs.readFileSync(binary)),runtimeSha256:originalHash};
    fs.writeFileSync(path.join(runDirectory,'container-lease.json'),JSON.stringify(lease),{flag:'wx',flush:true});
    const result=await new Promise(resolve=>{
      const child=spawn(binary,['run',jobName,managerPid,creation,ticket,nonce,name,node,testPath,scratch,workspace,'60000'],{
        // Only the trusted supervisor survives Node's parent-owned libuv Job.
        // It watches this exact manager and drains its separate test Job on exit.
        cwd:runDirectory,windowsHide:true,detached:true,stdio:['ignore','pipe','pipe']
      });
      launched=true;let output='',overflow=false,error;
      const timer=setTimeout(()=>{
        try {native(binary,['terminate',jobName]);} catch {}
        if(child.exitCode===null&&child.signalCode===null) child.kill('SIGKILL');
      },90000);
      child.stdout.setEncoding('utf8').on('data',chunk=>{if(output.length+chunk.length>8192)overflow=true;else output+=chunk;});
      child.stderr.on('data',()=>{});child.once('error',value=>error=value);
      child.once('close',()=>{clearTimeout(timer);resolve({output,overflow,error});});
    });
    let report;
    try {report=result.error||result.overflow?null:JSON.parse(result.output);}
    catch {report=null;}
    try {fs.unlinkSync(ticket);} catch(error) {if(error.code!=='ENOENT') throw error;}
    const stopped=native(binary,['query',jobName])==='0';
    if(!stopped) return unavailable('process-tree-unconfirmed',{processTreeStopped:false});
    const receipt=path.join(runDirectory,'container-result.json');
    let matchingReceipt=false;
    try {const stat=plain(receipt,{directory:false});matchingReceipt=stat.size<=8192&&fs.readFileSync(receipt,'utf8').trim()===result.output.trim();} catch {}
    if(!report||!['passed','failed','unavailable'].includes(report.status)||
        !matchingReceipt||hash(fs.readFileSync(binary))!==lease.helperSha256||
        (report.status!=='unavailable'&&(report.appContainer!==true||report.lowPrivilege!==true||report.isolation!=='appcontainer-offline'||
          report.processTreeStopped!==true||report.profileRemoved!==true))) {
      return unavailable('container-result-unverified',{processTreeStopped:true,profileRemoved:false});
    }
    if(report.profileRemoved===true&&native(binary,['profile-state',name])!=='absent')
      return unavailable('profile-cleanup-unconfirmed',{processTreeStopped:true,profileRemoved:false});
    return {...report,...(report.reason&&{reason:report.reason.toLowerCase().replaceAll('_','-')}),processTreeStopped:true};
  } catch {
    let stopped=!launched;
    if(launched&&binary&&jobName) try {stopped=native(binary,['query',jobName])==='0';} catch {stopped=false;}
    return unavailable('container-isolation-unavailable',{processTreeStopped:stopped,...(launched&&{profileRemoved:false})});
  }
}

import fs from 'node:fs';
import path from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {desktopOpenName,plainPath} from '../scripts/launch-installed.mjs';
import {listenDashboard} from './dashboard-server.mjs';

const run=promisify(execFile);
const releasePattern=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?-[a-f0-9]{64}$/;
const loopback=url=>typeof url==='string' && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) && Number(url.slice(url.lastIndexOf(':')+1))<=65535;
const hash=value=>createHash('sha256').update(value).digest('hex');
const powershell=()=>path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const shellArgs=script=>['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')];

const writeShortcut=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false,$true)
$request=[Console]::In.ReadToEnd()|ConvertFrom-Json
$shell=New-Object -ComObject WScript.Shell
$link=$shell.CreateShortcut($request.filename)
$link.TargetPath=$request.executable
$link.WorkingDirectory=$request.root
$link.Arguments=$request.arguments
$link.Description='HookAI'
$link.WindowStyle=7
$link.Save()
`;

export function createStartMenuShortcut(installation) {
  if(!process.env.APPDATA || !path.isAbsolute(process.env.APPDATA)) {
    throw new Error('Windows 사용자 시작 메뉴를 찾을 수 없습니다. APPDATA를 확인하세요.');
  }
  const programs=path.resolve(process.env.APPDATA,'Microsoft','Windows','Start Menu','Programs');
  plainPath(path.join(installation.root,desktopOpenName),{directory:false});
  plainPath(programs,{missing:true});
  fs.mkdirSync(programs,{recursive:true});
  plainPath(programs);
  const shortcut=path.join(programs,'HookAI.lnk'),temporary=path.join(programs,'HookAI-'+randomUUID()+'.lnk');
  plainPath(shortcut,{directory:false,missing:true});
  try {
    const executable=path.join(process.env.SystemRoot,'System32','cmd.exe');
    execFileSync(powershell(),shellArgs(writeShortcut),{encoding:'utf8',windowsHide:true,timeout:10000,
      input:JSON.stringify({filename:temporary,executable,arguments:'/d /c '+desktopOpenName,root:installation.root})});
    plainPath(temporary,{directory:false});
    fs.renameSync(temporary,shortcut);
  } finally { fs.rmSync(temporary,{force:true}); }
  return shortcut;
}

function writeRecord(file,record) {
  plainPath(file,{missing:true,directory:false});
  const temporary=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temporary,JSON.stringify(record)+'\n',{flag:'wx',flush:true});
    fs.renameSync(temporary,file);
  } finally { fs.rmSync(temporary,{force:true}); }
}

function acquire(file) {
  plainPath(file,{missing:true,directory:false});
  const lock=new DatabaseSync(path.toNamespacedPath(file));
  try { lock.exec('BEGIN EXCLUSIVE');return lock; }
  catch(error) {
    lock.close();
    if(error.errcode===5) return null;
    throw error;
  }
}

async function bootstrapHash(url) {
  if(!loopback(url)) throw new Error('HookAI의 로컬 주소를 확인할 수 없습니다.');
  const response=await fetch(url+'/api/bootstrap',{redirect:'error',signal:AbortSignal.timeout(2000)});
  if(!response.ok) throw new Error('HookAI 관리 화면의 응답을 확인할 수 없습니다.');
  const {csrfToken}=await response.json();
  if(!/^[A-Za-z0-9_-]{43}$/.test(csrfToken)) throw new Error('HookAI 관리 화면의 응답을 확인할 수 없습니다.');
  return hash(csrfToken);
}

async function existingDashboard(file) {
  const stat=plainPath(file,{missing:true,directory:false});
  if(!stat || stat.size>4096) return null;
  try {
    const record=JSON.parse(fs.readFileSync(file,'utf8'));
    if(record.format==='hookai-desktop/1' && releasePattern.test(record.releaseId) &&
       /^[a-f0-9]{64}$/.test(record.bootstrapSha256) &&
       record.bootstrapSha256===await bootstrapHash(record.url)) return record;
  } catch {}
  return null;
}

function openDefaultBrowser(url) {
  if(!loopback(url)) throw new Error('HookAI의 로컬 주소를 확인할 수 없습니다.');
  const code="$ErrorActionPreference='Stop'; Start-Process -FilePath $env:HOOKAI_DESKTOP_URL";
  return run(powershell(),shellArgs(code),{windowsHide:true,timeout:10000,env:{...process.env,HOOKAI_DESKTOP_URL:url}});
}

function showMessage(message) {
  const code="Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show($env:HOOKAI_DESKTOP_MESSAGE, 'HookAI 준비 상태', 'OK', 'Information')";
  return run(powershell(),shellArgs(code),{windowsHide:true,env:{...process.env,HOOKAI_DESKTOP_MESSAGE:message}});
}

export async function desktopReadiness(installation) {
  const options={cwd:installation.root,windowsHide:true,timeout:5000,maxBuffer:128*1024};
  const codex=process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex';
  const ready=(file,args)=>run(file,args,options).then(()=>true,()=>false);
  const [gitFound,codexFound]=await Promise.all([ready('git',['--version']),ready(codex,['--version'])]);
  const messages=[];
  if(!gitFound) messages.push('Git을 설치하고 Windows PATH에 추가한 뒤 HookAI를 다시 여세요.');
  if(!codexFound) messages.push('Windows용 Codex를 설치하고 실행 경로를 확인하세요.');
  else if(!await ready(codex,['login','status'])) {
    messages.push('Codex 로그인 상태를 확인하지 못했습니다. Codex 앱에서 로그인한 뒤 다시 실행해 주세요.');
  }
  return messages;
}

export async function openDesktop(installation,{openBrowser=openDefaultBrowser,checkReadiness=desktopReadiness,notify=showMessage}={}) {
  const recordFile=path.join(installation.root,'desktop-instance.json');
  const lockFile=path.join(installation.root,'desktop-lock.sqlite');
  const deadline=Date.now()+12000;
  function report(runningRelease) {
    // Historical sessions remain available while environment checks run separately.
    void Promise.resolve().then(()=>checkReadiness(installation)).then(messages=>{
      if(runningRelease!==installation.releaseId) {
        messages.unshift('기존 HookAI가 열려 있어 같은 화면을 엽니다. 진행 중인 세션을 마친 뒤 Windows에서 로그아웃하고 다시 열면 설치한 버전을 사용합니다.');
      }
      if(messages.length) return notify(messages.join('\r\n\r\n'));
    }).catch(error=>console.error(error.message));
  }
  for(;;) {
    const lock=acquire(lockFile);
    if(lock) {
      let dashboard;
      try {
        dashboard=await listenDashboard();
        dashboard.server.once('close',()=>lock.close());
        const {url}=dashboard;
        writeRecord(recordFile,{format:'hookai-desktop/1',releaseId:installation.releaseId,url,
          bootstrapSha256:await bootstrapHash(url)});
        await openBrowser(url);
        report(installation.releaseId);
        return {url,reused:false};
      } catch(error) {
        if(dashboard) dashboard.server.close();
        else lock.close();
        throw error;
      }
    }
    const running=await existingDashboard(recordFile);
    if(running) {
      await openBrowser(running.url);
      report(running.releaseId);
      return {url:running.url,reused:true};
    }
    if(Date.now()>=deadline) throw new Error('HookAI가 실행 중이지만 관리 화면에 연결할 수 없습니다. 잠시 후 시작 메뉴에서 다시 열어 주세요.');
    await delay(120);
  }
}

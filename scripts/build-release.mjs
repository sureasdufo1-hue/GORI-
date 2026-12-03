import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {requireRuntime,plainPath,packageManifest,manifestBytes,releaseIdentity,verifyRelease} from './launch-installed.mjs';

const sourceDefault=fileURLToPath(new URL('../',import.meta.url));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const setup=`# HookAI Windows 설치

이 ZIP은 HookAI 관리 프로그램 파일과 버전별 복구 도우미를 포함합니다.
Node.js, Git, Codex 실행 파일과 사용자 데이터는 포함하지 않습니다.

## 사전 준비

- Windows, Windows PowerShell 5.1 및 .NET Framework
- Node.js 22.13 이상
- Git과 Windows용 Codex를 미리 설치하고, Codex 로그인을 준비하세요.
- 프로그램 설치와 화면 실행에는 npm install이나 패키지 다운로드가 필요하지 않습니다.
  실제 AI 작업에는 준비된 Codex와 해당 서비스 연결이 필요합니다.
- App Server 실행 파일은 CODEX_BIN으로 지정할 수 있습니다. 지정하지 않으면 CODEX_APP_RUNTIME_CLI_PATH,
  PATH의 codex 순으로 사용합니다. 실행 파일은 프로그램이 요구하는 App Server 기능을 지원해야 합니다.
- 일반 Git 프로젝트 권한 검사의 Windows 샌드박스 실행 파일은 CODEX_SANDBOX_BIN으로 지정할 수 있습니다.
  지정하지 않으면 PATH의 codex를 사용합니다.

## 설치 또는 업그레이드

ZIP을 모두 풀고 **HookAI-Setup.cmd**를 두 번 클릭하세요.
사용자별 설치가 완료되면 시작 메뉴에 **HookAI**가 추가되고 기본 브라우저에서 대시보드가 열립니다.

PowerShell에서 설치할 때는 다음 명령을 사용할 수 있습니다.

\`\`\`powershell
node .\\scripts\\install.mjs
\`\`\`

프로그램은 %LOCALAPPDATA%\\Programs\\HookAI에 설치됩니다.
각 릴리스의 파일과 모든 복구 도우미를 검증한 뒤 활성 릴리스를 바꿉니다.
이전 릴리스와 복구 도우미는 보존됩니다. 새 ZIP에서도 같은 명령으로 업그레이드합니다.

## 실행

Windows 시작 메뉴에서 **HookAI**를 여세요. 이미 관리 화면이 실행 중이면 같은 로컬 화면이 열립니다.
브라우저 창을 닫으면 화면만 닫힙니다. 실행 중인 작업을 멈추려면 세션 상세에서 **세션 중지**를 선택하세요.

로컬 주소를 PowerShell에서 확인하고 싶다면 다음 명령을 사용하세요.

\`\`\`powershell
node "$env:LOCALAPPDATA\\Programs\\HookAI\\launch-installed.mjs"
\`\`\`

출력된 http://127.0.0.1 주소를 브라우저에서 여세요.
브라우저를 닫아도 실행 중인 세션은 계속됩니다. 작업을 멈출 때는 화면의 세션 중지를 사용하세요.

설치 파일만 다시 검증하려면 다음 명령을 사용하세요.

\`\`\`powershell
node "$env:LOCALAPPDATA\\Programs\\HookAI\\launch-installed.mjs" --verify-only
\`\`\`

## 데이터와 무결성

세션, 감사 기록, 체크포인트와 저장한 프로젝트는 별도 %LOCALAPPDATA%\\HookAI 폴더에 보존됩니다.
이전 세션의 복구가 끝나기 전에는 프로그램의 이전 릴리스와 데이터 폴더를 제거하지 마세요.
ZIP의 SHA-256은 배포자가 제공한 값과 비교하세요.

\`\`\`powershell
Get-FileHash -Algorithm SHA256 .\\받은파일.zip
\`\`\`
`;

const zipCode=String.raw`
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false,$true)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$request=[Console]::In.ReadToEnd()|ConvertFrom-Json
if($request.mode -eq 'create') {
  $stream=[IO.File]::Open($request.archive,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try {
    $zip=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Create,$true)
    try {
      foreach($name in $request.files) {
        $entry=$zip.CreateEntry($name,[IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime=[DateTimeOffset]::new(2000,1,1,0,0,0,[TimeSpan]::Zero)
        $entry.ExternalAttributes=0
        $inputFile=[IO.File]::OpenRead((Join-Path $request.root $name))
        try {$outputFile=$entry.Open();try{$inputFile.CopyTo($outputFile)}finally{$outputFile.Dispose()}}
        finally{$inputFile.Dispose()}
      }
    } finally {$zip.Dispose()}
    $stream.Flush($true)
  } finally {$stream.Dispose()}
} elseif($request.mode -eq 'extract') {
  [IO.Compression.ZipFile]::ExtractToDirectory($request.archive,$request.destination)
} else {throw 'Unsupported archive operation'}
`;

function zip(request) {
  const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  try {
    execFileSync(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(zipCode,'utf16le').toString('base64')],{
      input:JSON.stringify(request),windowsHide:true,encoding:'utf8',timeout:60000,stdio:['pipe','pipe','pipe']});
  } catch(error) { throw new Error('Windows ZIP operation failed: '+String(error.stderr??error.message).trim().slice(-2000)); }
}
function inventory(root) {
  const files=[];let entries=0;
  function visit(relative) {
    const directory=path.join(root,...relative.split('/').filter(Boolean));plainPath(directory);
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      if(++entries>1024) throw new Error('Release archive entry limit exceeded');
      const name=relative?relative+'/'+entry.name:entry.name,file=path.join(root,...name.split('/'));
      if(entry.isDirectory()) visit(name);
      else { plainPath(file,{directory:false});const bytes=fs.readFileSync(file);files.push({path:name,bytes:bytes.length,sha256:digest(bytes)}); }
    }
  }
  visit('');return files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
function exactPackage(root,expected,hash) {
  verifyRelease(root,hash);
  if(JSON.stringify(inventory(root))!==JSON.stringify(expected)) throw new Error('Extracted release differs from its exact file inventory');
}

export function buildRelease({source=sourceDefault,output}={}) {
  requireRuntime();source=path.resolve(source);
  const manifest=packageManifest(source),releaseId=releaseIdentity(manifest),checkpoint=manifestBytes(manifest);
  const manifestSha256=digest(checkpoint);
  const file=path.resolve(output??path.join(sourceDefault,'.local','artifacts','HookAI-'+releaseId+'.zip'));
  if(path.extname(file).toLowerCase()!=='.zip') throw new Error('Release output must use the .zip extension');
  if(fs.lstatSync(file,{throwIfNoEntry:false})) throw new Error('Release output already exists; refusing to overwrite it');
  const parent=path.dirname(file);plainPath(parent,{missing:true});
  for(const runtime of ['src','scripts']) {
    const relative=path.relative(path.join(source,runtime),file);
    if(!relative || (!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep))) throw new Error('Archive output must be outside runtime source folders');
  }
  fs.mkdirSync(parent,{recursive:true});plainPath(parent);
  const staging=fs.mkdtempSync(path.join(parent,'.build-release-')),packaged=path.join(staging,'package');
  try {
    fs.mkdirSync(packaged);
    for(const entry of manifest.files) {
      const sourceFile=path.join(source,...entry.path.split('/'));plainPath(sourceFile,{directory:false});
      const bytes=fs.readFileSync(sourceFile);
      if(bytes.length!==entry.bytes || digest(bytes)!==entry.sha256) throw new Error('Runtime package changed during release build');
      const destination=path.join(packaged,...entry.path.split('/'));fs.mkdirSync(path.dirname(destination),{recursive:true});
      fs.writeFileSync(destination,bytes,{flag:'wx',flush:true});
    }
    fs.writeFileSync(path.join(packaged,'manifest.json'),checkpoint,{flag:'wx',flush:true});
    fs.writeFileSync(path.join(packaged,'SETUP.md'),setup,{flag:'wx',flush:true});
    const expected=[...manifest.files,{path:'manifest.json',bytes:checkpoint.length,sha256:manifestSha256},
      {path:'SETUP.md',bytes:Buffer.byteLength(setup),sha256:digest(setup)}].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
    exactPackage(packaged,expected,manifestSha256);
    const archive=path.join(staging,'release.zip');
    zip({mode:'create',root:packaged,archive,files:expected.map(entry=>entry.path)});
    const extracted=path.join(staging,'extracted');zip({mode:'extract',archive,destination:extracted});
    exactPackage(extracted,expected,manifestSha256);
    const bytes=fs.readFileSync(archive),sha256=digest(bytes);
    // Exclusive publication prevents overwriting a concurrently created output.
    fs.linkSync(archive,file);
    return {file,sha256,bytes:bytes.length,version:manifest.packageVersion,releaseId,manifestSha256,files:expected.length,verified:true};
  } finally {
    if(path.dirname(staging)!==parent || !path.basename(staging).startsWith('.build-release-') ||
        fs.realpathSync.native(staging)!==staging || fs.lstatSync(staging).isSymbolicLink()) throw new Error('Unexpected release staging directory');
    fs.rmSync(staging,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  }
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const args=process.argv.slice(2),options={};
    if(args.length===1&&['--help','-h'].includes(args[0])) {
      console.log('Usage: node scripts/build-release.mjs [--source <runtime package>] [--output <new .zip file>]');
    } else {
      for(let index=0;index<args.length;index+=2) {
        const name=args[index],value=args[index+1];
        if(!['--source','--output'].includes(name)||Object.hasOwn(options,name.slice(2))||!value||value.startsWith('--')) throw new Error('Invalid release options. Use --help for usage');
        options[name.slice(2)]=value;
      }
      console.log(JSON.stringify(buildRelease(options)));
    }
  } catch(error) {console.error(error.message);process.exitCode=1;}
}

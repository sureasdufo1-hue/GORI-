import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';

export const runtimeScripts=['install.mjs','launch-installed.mjs','dashboard.mjs','hook-ai.mjs','session-git.mjs',
  'audit.mjs','resume-recovery.mjs','publish-write-helpers.mjs'];
export const optionalRuntimeScripts=['mcp-server.mjs'];
export const desktopSetupName='HookAI-Setup.cmd';
export const desktopOpenName='HookAI-Open.cmd';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const versionPattern=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;
const hashPattern=/^[a-f0-9]{64}$/;
const allowedSource=/\.(?:mjs|json|ps1|cs|html|css)$/;
const dashboardImage=/^src\/dashboard\/(?:gori-icon|mascot\/(?:idle|working|approval|review|recovery|applied))\.png$/;
export function dataDirectory() { return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'.local','share'),'HookAI'); }
export function defaultAppDirectory() {
  if(!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required for per-user installation');
  return path.join(process.env.LOCALAPPDATA,'Programs','HookAI');
}
export function requireRuntime() {
  const [major,minor]=process.versions.node.split('.').map(Number);
  if(process.platform!=='win32') throw new Error('Per-user HookAI installation requires Windows');
  if(major<22 || (major===22 && minor<13)) throw new Error('Node.js 22.13 or newer is required');
}
export function plainPath(location,{missing=false,directory=true}={}) {
  const parent=path.dirname(location);
  if(parent!==location) plainPath(parent,{missing});
  const stat=fs.lstatSync(location,{throwIfNoEntry:false});
  if(!stat) {
    if(missing) return null;
    throw new Error('Required installation path is missing');
  }
  if(stat.isSymbolicLink() || fs.realpathSync.native(location)!==location ||
      (directory?!stat.isDirectory():!stat.isFile() || stat.nlink!==1)) throw new Error('Installation aliases, links, and unsupported files are refused');
  return stat;
}
const contains=(parent,child)=>{
  const relative=path.relative(parent,child);
  return !relative || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep));
};
function resolveExisting(value) {
  if(!path.isAbsolute(value)) throw new Error('Temporary write roots must be absolute paths');
  try { return fs.realpathSync.native(value); }
  catch(error) {
    if(error.code!=='ENOENT' || fs.lstatSync(value,{throwIfNoEntry:false})) throw error;
    const parent=path.dirname(value);
    if(parent===value) throw error;
    return path.join(resolveExisting(parent),path.basename(value));
  }
}
export function applicationDirectory(value=defaultAppDirectory()) {
  if(typeof value!=='string' || !path.isAbsolute(value)) throw new Error('Expected an absolute application directory');
  const root=path.resolve(value),data=path.resolve(dataDirectory());
  if(process.platform==='win32' && !/^[A-Za-z]:\\$/.test(path.parse(root).root)) throw new Error('A local drive application directory is required');
  plainPath(root,{missing:true});plainPath(data,{missing:true});
  if(contains(root,data) || contains(data,root)) throw new Error('Application installation must not overlap HookAI session data');
  const temporary=[os.tmpdir(),process.env.TEMP,process.env.TMP,process.env.TMPDIR,
    ...(process.env.LOCALAPPDATA?[path.join(process.env.LOCALAPPDATA,'Temp')]:[])];
  for(const candidate of new Set(temporary.filter(Boolean))) {
    const writable=resolveExisting(candidate);
    if(contains(root,writable) || contains(writable,root)) throw new Error('Application installation must not overlap a temporary AI write root');
  }
  return root;
}
function relativeFile(name) {
  return typeof name==='string' && name.length<=240 && name.split('/').every(part=>
    /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) && !/[. ]$/.test(part)) &&
    (name==='package.json' || name===desktopSetupName || name===desktopOpenName ||
      runtimeScripts.some(script=>name==='scripts/'+script) || optionalRuntimeScripts.some(script=>name==='scripts/'+script) ||
      (name.startsWith('src/') && (allowedSource.test(name) || dashboardImage.test(name))));
}
function readFile(root,name,limit=8*1024*1024) {
  if(!relativeFile(name) && name!=='manifest.json' && name!=='active.json') throw new Error('Unsupported runtime package path');
  const file=path.join(root,...name.split('/')),stat=plainPath(file,{directory:false});
  if(stat.size>limit) throw new Error('Runtime package file exceeds its size limit');
  return fs.readFileSync(file);
}
export function helperCatalog(root) {
  const catalog=JSON.parse(readFile(root,'src/write-helpers.json',128*1024));
  if(!catalog || typeof catalog.releases!=='object' || !catalog.releases || Array.isArray(catalog.releases) ||
      typeof catalog.current!=='string' || !Object.hasOwn(catalog.releases,catalog.current) ||
      Object.keys(catalog.releases).length>64) throw new Error('Invalid write helper catalog');
  for(const [version,files] of Object.entries(catalog.releases)) {
    if(!/^[1-9][0-9]{0,5}$/.test(version) || !files || typeof files!=='object' ||
        Object.keys(files).sort().join(',')!=='ReviewedRestore.cs,restore-reviewed.ps1') throw new Error('Invalid write helper release');
    for(const name of ['ReviewedRestore.cs','restore-reviewed.ps1']) {
      if(!hashPattern.test(files[name]) || digest(readFile(root,'src/helpers/'+version+'/'+name).toString('utf8').replace(/\r\n/g,'\n'))!==files[name]) {
        throw new Error('Write helper '+version+' failed package integrity validation');
      }
    }
  }
  return catalog;
}
export function packageManifest(root) {
  root=path.resolve(root);plainPath(root);
  const names=['package.json',...runtimeScripts.map(name=>'scripts/'+name)];
  // Older releases had no desktop entry or MCP server. Their recorded manifests stay valid.
  for(const name of [desktopSetupName,desktopOpenName,...optionalRuntimeScripts.map(script=>'scripts/'+script)]) {
    if(fs.lstatSync(path.join(root,...name.split('/')),{throwIfNoEntry:false})) names.push(name);
  }
  let entries=0;
  function visit(relative) {
    if(relative.split('/').length>16) throw new Error('Runtime package nesting limit exceeded');
    const directory=path.join(root,...relative.split('/'));plainPath(directory);
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      if(++entries>1024) throw new Error('Runtime package entry limit exceeded');
      const name=relative+'/'+entry.name;
      if(!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(entry.name) || entry.isSymbolicLink()) throw new Error('Unsupported runtime package entry');
      if(entry.isDirectory()) visit(name);
      else {
        if(!relativeFile(name)) throw new Error('Unsupported runtime package file');
        names.push(name);
      }
      if(names.length>512) throw new Error('Runtime package file limit exceeded');
    }
  }
  visit('src');
  names.sort();
  let bytes=0;
  const files=names.map(name=>{
    const content=readFile(root,name);bytes+=content.length;
    if(bytes>48*1024*1024) throw new Error('Runtime package size limit exceeded');
    return {path:name,bytes:content.length,sha256:digest(content)};
  });
  const pkg=JSON.parse(readFile(root,'package.json'));
  if(pkg.name!=='hook-ai-prototype' || pkg.type!=='module' || !versionPattern.test(pkg.version)) throw new Error('Invalid HookAI runtime package');
  for(const required of ['src/dashboard-server.mjs','src/session.mjs','src/operator-session.mjs','src/storage.mjs']) {
    if(!names.includes(required)) throw new Error('Required runtime module is missing');
  }
  helperCatalog(root);
  return {format:'hookai-package/1',packageVersion:pkg.version,files};
}
export function manifestBytes(manifest) { return Buffer.from(JSON.stringify(manifest)+'\n'); }
export function releaseIdentity(manifest) { return manifest.packageVersion+'-'+digest(manifestBytes(manifest)); }
export function verifyRelease(directory,expectedHash) {
  plainPath(directory);
  const bytes=readFile(directory,'manifest.json',512*1024),manifest=JSON.parse(bytes);
  if((expectedHash && digest(bytes)!==expectedHash) || manifest.format!=='hookai-package/1' ||
      !versionPattern.test(manifest.packageVersion) || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length>512 ||
      manifest.files.some(file=>!file || !relativeFile(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes<0 || !hashPattern.test(file.sha256))) {
    throw new Error('Installed package manifest integrity failure');
  }
  const actual=packageManifest(directory);
  if(!manifestBytes(actual).equals(bytes)) throw new Error('Installed immutable runtime files differ from the manifest');
  return {manifest,manifestSha256:digest(bytes)};
}
export function verifyInstallation(value=defaultAppDirectory()) {
  requireRuntime();
  const root=applicationDirectory(value);plainPath(root);
  const active=JSON.parse(readFile(root,'active.json',8192));
  if(active.format!=='hookai-install/1' || typeof active.releaseId!=='string' ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?-[a-f0-9]{64}$/.test(active.releaseId) || !hashPattern.test(active.manifestSha256)) {
    throw new Error('Invalid active installation pointer');
  }
  const directory=path.join(root,'releases',active.releaseId);
  const {manifest,manifestSha256}=verifyRelease(directory,active.manifestSha256);
  if(releaseIdentity(manifest)!==active.releaseId) throw new Error('Active runtime release identity mismatch');
  return {root,directory,releaseId:active.releaseId,version:manifest.packageVersion,manifestSha256,storage:path.join(dataDirectory(),'sessions')};
}
export async function launchInstalled({root,port=0,verifyOnly=false}={}) {
  if(!Number.isInteger(port) || port<0 || port>65535) throw new Error('Expected --port from 0 through 65535');
  const installation=verifyInstallation(root);
  if(verifyOnly) return installation;
  const {listenDashboard}=await import(pathToFileURL(path.join(installation.directory,'src','dashboard-server.mjs')).href);
  const {url}=await listenDashboard({port});
  return {url,...installation};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const args=process.argv.slice(2),options={};
    if(args.length===1 && ['--help','-h'].includes(args[0])) {
      console.log('Usage: node launch-installed.mjs [--root <absolute app directory>] [--port <0-65535> | --verify-only | --open]');
    } else {
      let open=false;
      for(let index=0;index<args.length;index++) {
        const name=args[index];
        if(name==='--open' && !open) { open=true;continue; }
        if(name==='--verify-only' && !options.verifyOnly) { options.verifyOnly=true;continue; }
        if(!['--root','--port'].includes(name) || Object.hasOwn(options,name.slice(2)) || !args[index+1] || args[index+1].startsWith('--')) {
          throw new Error('Invalid launcher options. Use --help for usage');
        }
        const value=args[++index];
        if(name==='--port' && !/^\d{1,5}$/.test(value)) throw new Error('Expected a numeric local port');
        options[name.slice(2)]=name==='--port'?Number(value):value;
      }
      if(open) {
        if(options.verifyOnly || options.port!==undefined) throw new Error('--open selects the desktop dashboard address automatically');
        const installation=verifyInstallation(options.root);
        const {openDesktop}=await import(pathToFileURL(path.join(installation.directory,'src','windows-desktop.mjs')).href);
        console.log((await openDesktop(installation)).url);
      } else {
        const result=await launchInstalled(options);console.log(options.verifyOnly?JSON.stringify(result):result.url);
      }
    }
  } catch(error) { console.error(error.message);process.exitCode=1; }
}

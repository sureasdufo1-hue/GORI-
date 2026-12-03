import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {applicationDirectory,desktopOpenName,plainPath,requireRuntime,packageManifest,manifestBytes,releaseIdentity,
  verifyInstallation,verifyRelease,helperCatalog} from './launch-installed.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceDefault=fileURLToPath(new URL('../',import.meta.url));
function publish(file,bytes) {
  const temporary=file+'.'+randomUUID()+'.tmp';
  try { fs.writeFileSync(temporary,bytes,{flag:'wx',flush:true});fs.renameSync(temporary,file); }
  finally { fs.rmSync(temporary,{force:true}); }
}
export function install({root,source=sourceDefault}={}) {
  requireRuntime();
  root=applicationDirectory(root);source=path.resolve(source);
  const manifest=packageManifest(source),catalog=helperCatalog(source),releaseId=releaseIdentity(manifest);
  fs.mkdirSync(root,{recursive:true});plainPath(root);
  const lockFile=path.join(root,'install-lock.sqlite');
  if(fs.existsSync(lockFile)) plainPath(lockFile,{directory:false});
  const lock=new DatabaseSync(path.toNamespacedPath(lockFile));
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { throw new Error('Another installation is active; retry after it finishes'); }
    if(fs.existsSync(path.join(root,'active.json'))) {
      const previous=verifyInstallation(root),old=helperCatalog(previous.directory);
      for(const [version,files] of Object.entries(old.releases)) {
        if(!Object.hasOwn(catalog.releases,version) || Object.keys(files).some(name=>files[name]!==catalog.releases[version][name])) {
          throw new Error('Upgrade must retain every previous journal helper without redefining it: '+version);
        }
      }
    }
    const releases=path.join(root,'releases');fs.mkdirSync(releases,{recursive:true});plainPath(releases);
    const directory=path.join(releases,releaseId),manifestHash=digest(manifestBytes(manifest));
    if(fs.existsSync(directory)) verifyRelease(directory,manifestHash);
    else {
      const staging=fs.mkdtempSync(path.join(releases,'.install-')),created=[];
      try {
        for(const entry of manifest.files) {
          const original=path.join(source,...entry.path.split('/'));plainPath(original,{directory:false});
          const bytes=fs.readFileSync(original);
          if(bytes.length!==entry.bytes || digest(bytes)!==entry.sha256) throw new Error('Package changed during installation');
          const file=path.join(staging,...entry.path.split('/'));fs.mkdirSync(path.dirname(file),{recursive:true});
          fs.writeFileSync(file,bytes,{flag:'wx',flush:true});created.push(file);
        }
        const checkpoint=path.join(staging,'manifest.json');
        fs.writeFileSync(checkpoint,manifestBytes(manifest),{flag:'wx',flush:true});created.push(checkpoint);
        verifyRelease(staging,manifestHash);
        fs.renameSync(staging,directory);
      } finally {
        // Remove only files this installation created, never an existing release.
        if(fs.existsSync(staging)) {
          plainPath(staging);
          for(const file of created.reverse()) fs.rmSync(file,{force:true});
          const folders=new Set(created.flatMap(file=>{
            const parents=[];let parent=path.dirname(file);
            while(parent!==staging) { parents.push(parent);parent=path.dirname(parent); }
            return parents;
          }));
          for(const folder of [...folders].sort((a,b)=>b.length-a.length)) {
            try { fs.rmdirSync(folder); } catch(error) { if(!['ENOENT','ENOTEMPTY'].includes(error.code)) throw error; }
          }
          try { fs.rmdirSync(staging); } catch(error) { if(error.code!=='ENOTEMPTY') throw error; }
        }
      }
    }
    // The standalone bootstrap understands the same pointer format for old and
    // new releases. Publish it first; interruption still leaves the old active
    // release intact. Existing releases and helper versions are never removed.
    const launcher=path.join(root,'launch-installed.mjs');
    if(fs.existsSync(launcher)) plainPath(launcher,{directory:false});
    publish(launcher,fs.readFileSync(path.join(directory,'scripts','launch-installed.mjs')));
    if(manifest.files.some(entry=>entry.path===desktopOpenName)) {
      const desktopLauncher=path.join(root,desktopOpenName);
      plainPath(desktopLauncher,{missing:true,directory:false});
      publish(desktopLauncher,fs.readFileSync(path.join(directory,desktopOpenName)));
    }
    const active=Buffer.from(JSON.stringify({format:'hookai-install/1',releaseId,manifestSha256:manifestHash})+'\n');
    publish(path.join(root,'active.json'),active);
    return {...verifyInstallation(root),launcher};
  } finally { lock.close(); }
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const args=process.argv.slice(2),options={};
    if(args.length===1 && ['--help','-h'].includes(args[0])) {
      console.log('Usage: node scripts/install.mjs [--root <absolute app directory>] [--source <runtime package directory>] [--desktop]');
    } else {
      let desktop=false;
      for(let index=0;index<args.length;index+=2) {
        const name=args[index],value=args[index+1];
        if(name==='--desktop' && !desktop) { desktop=true;index--;continue; }
        if(!['--root','--source'].includes(name) || Object.hasOwn(options,name.slice(2)) || !value || value.startsWith('--')) {
          throw new Error('Invalid installer options. Use --help for usage');
        }
        options[name.slice(2)]=value;
      }
      const installed=install(options);
      if(desktop) {
        const {createStartMenuShortcut}=await import(pathToFileURL(path.join(installed.directory,'src','windows-desktop.mjs')).href);
        installed.shortcut=createStartMenuShortcut(installed);
      }
      console.log(JSON.stringify(installed));
    }
  } catch(error) { console.error(error.message);process.exitCode=1; }
}

import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {requireHelper} from '../src/restore-reviewed.mjs';

const release=JSON.parse(fs.readFileSync(new URL('../src/write-helpers.json',import.meta.url)));
const files=['restore-reviewed.ps1','ReviewedRestore.cs'];
const text=file=>fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');

function installBundle(root,version) {
  const source=path.dirname(requireHelper(version));
  const destination=path.join(root,version);
  if(fs.existsSync(destination)) {
    const missing=[];
    for(const file of files) {
      if(!fs.existsSync(path.join(destination,file))) {
        missing.push(file);
        continue;
      }
      if(text(path.join(destination,file))!==text(path.join(source,file))) {
        throw new Error('Installed write helper '+version+' differs from release: '+file);
      }
    }
    for(const file of missing) {
      const target=path.join(destination,file), staged=target+'.'+randomUUID();
      try {
        fs.writeFileSync(staged,fs.readFileSync(path.join(source,file)),{flag:'wx',flush:true});
        if(text(staged)!==text(path.join(source,file))) throw new Error('Copy verification failed: '+file);
        // Publish a complete file without replacing a concurrent repair.
        fs.linkSync(staged,target);
      } finally { fs.rmSync(staged,{force:true}); }
    }
    return;
  }
  const staged=fs.mkdtempSync(path.join(root,'.install-'));
  try {
    for(const file of files) {
      fs.writeFileSync(path.join(staged,file),fs.readFileSync(path.join(source,file)),{flag:'wx',flush:true});
      if(text(path.join(staged,file))!==text(path.join(source,file))) throw new Error('Copy verification failed: '+file);
    }
    fs.renameSync(staged,destination);
  } finally {
    if(fs.existsSync(staged)) {
      for(const file of files) fs.rmSync(path.join(staged,file),{force:true});
      fs.rmdirSync(staged);
    }
  }
}

function publish(destination) {
  destination=fs.realpathSync(destination);
  const catalog=path.join(destination,'write-helpers.json');
  const lock=new DatabaseSync(path.toNamespacedPath(path.join(destination,'helper-publish.sqlite')));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    if(fs.existsSync(catalog)) {
      const previous=JSON.parse(fs.readFileSync(catalog));
      for(const version of Object.keys(previous.releases)) {
        if(!Object.hasOwn(release.releases,version) || files.some(f=>previous.releases[version][f]!==release.releases[version][f])) {
          throw new Error('Publication would discard or redefine write helper '+version);
        }
      }
      if(Number(previous.current)>Number(release.current)) throw new Error('Refusing helper catalog downgrade');
    }
    const root=path.join(destination,'helpers');
    fs.mkdirSync(root,{recursive:true});
    for(const version of Object.keys(release.releases)) installBundle(root,version);
    const temp=catalog+'.'+randomUUID();
    try {
      fs.writeFileSync(temp,JSON.stringify(release,null,2)+'\n',{flag:'wx',flush:true});
      fs.renameSync(temp,catalog);
    } finally { fs.rmSync(temp,{force:true}); }
    return {current:release.current,available:Object.keys(release.releases)};
  } finally { lock.close(); }
}

try {
  if(process.argv.length!==3) throw new Error('Usage: node scripts/publish-write-helpers.mjs "<installed manager src directory>"');
  console.log(JSON.stringify(publish(process.argv[2])));
} catch(error) { console.error(error.message);process.exitCode=1; }

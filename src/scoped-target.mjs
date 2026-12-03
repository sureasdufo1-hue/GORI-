import fs from 'node:fs';
import path from 'node:path';
import {safeRelativePath} from './scope.mjs';

const folded=value=>process.platform==='win32'?value.toLowerCase():value;
const fileIdentity=stat=>stat?[stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs].join('/'):null;
const directoryIdentity=stat=>[stat.dev,stat.ino].join('/');

export function verifyPathSpelling(file) {
  if(folded(fs.realpathSync.native(file))!==folded(file)) throw new Error('Path alias or junction is not supported');
}

// Capture manager-side expectations. The Windows helper verifies them again
// with held directory handles before it opens the target for mutation.
export function scopedTarget(root,name,requiredRoot) {
  if(!safeRelativePath(name)) throw new Error('Invalid project path');
  const parts=name.split('/');
  let parent=root;
  const rootStat=fs.lstatSync(root,{bigint:true});
  if(!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Original directory changed');
  verifyPathSpelling(root);
  const rootIdentity=directoryIdentity(rootStat);
  if(requiredRoot && rootIdentity!==requiredRoot) throw new Error('Original directory identity changed');
  const parentIdentities=[];
  for(const part of parts.slice(0,-1)) {
    parent=path.join(parent,part);
    const stat=fs.lstatSync(parent,{bigint:true,throwIfNoEntry:false});
    if(!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Existing regular parent directory required: '+name);
    verifyPathSpelling(parent);
    parentIdentities.push(directoryIdentity(stat));
  }
  const file=path.join(parent,parts.at(-1));
  const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(stat) {
    if(!stat.isFile() || stat.nlink!==1n) throw new Error('Unsupported project file: '+name);
    verifyPathSpelling(file);
  }
  return {file,identity:fileIdentity(stat),root,rootIdentity,parentIdentities};
}

export function readScopedFile(guard, name, maxBytes) {
  if(guard.identity===null) return null;
  const changed=()=>new Error('File changed during scoped read: '+name);
  const handle=fs.openSync(guard.file,'r');
  try {
    const stat=fs.fstatSync(handle,{bigint:true});
    if(!stat.isFile() || stat.nlink!==1n || fileIdentity(stat)!==guard.identity) throw changed();
    if(stat.size>BigInt(maxBytes)) throw new Error('Scoped read size limit: '+name);
    const bytes=Buffer.alloc(Number(stat.size));
    let offset=0;
    while(offset<bytes.length) {
      const count=fs.readSync(handle,bytes,offset,bytes.length-offset,offset);
      if(!count) throw changed();
      offset+=count;
    }
    if(fileIdentity(fs.fstatSync(handle,{bigint:true}))!==guard.identity) throw changed();
    const current=scopedTarget(guard.root,name,guard.rootIdentity);
    if(current.identity!==guard.identity || current.parentIdentities.some((value,index)=>value!==guard.parentIdentities[index])) throw changed();
    return bytes;
  } finally { fs.closeSync(handle); }
}

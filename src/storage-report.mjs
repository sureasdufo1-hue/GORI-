import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {dataRoot,defaultStorage} from './storage.mjs';

const sessionId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const folded=value=>process.platform==='win32'?value.toLowerCase():value;
function canonicalDirectory(value) {
  if(typeof value!=='string' || !path.isAbsolute(value)) throw new Error('An absolute managed storage path is required');
  const lexical=path.resolve(value),parent=path.dirname(lexical);
  const realParent=parent!==lexical?canonicalDirectory(parent):null;
  const stat=fs.lstatSync(lexical,{throwIfNoEntry:false});
  if(!stat) return path.join(realParent,path.basename(lexical));
  const real=fs.realpathSync.native(lexical);
  if(!stat.isDirectory() || stat.isSymbolicLink() || folded(real)!==folded(lexical)) throw new Error('Storage aliases and links are unsupported');
  return real;
}
function volume(managedRoot) {
  let existing=managedRoot;
  while(!fs.existsSync(existing)) existing=path.dirname(existing);
  try {
    const stat=fs.statfsSync(existing,{bigint:true});
    const freeBytes=Number(stat.bavail*stat.bsize),totalBytes=Number(stat.blocks*stat.bsize);
    if(!Number.isSafeInteger(freeBytes) || !Number.isSafeInteger(totalBytes) || freeBytes<0 || totalBytes<freeBytes) throw new Error();
    return {status:'available',freeBytes,totalBytes};
  } catch { return {status:'unavailable',freeBytes:null,totalBytes:null}; }
}

export function getStorageReport({storage=defaultStorage,entryLimit=10000}={}) {
  if(!Number.isInteger(entryLimit) || entryLimit<1 || entryLimit>10000) throw new Error('Storage entry limit must be from 1 through 10000');
  const managedRoot=canonicalDirectory(dataRoot),sessionStorage=canonicalDirectory(storage);
  const relative=path.relative(managedRoot,sessionStorage);
  if(!relative || path.isAbsolute(relative) || relative==='..' || relative.startsWith('..'+path.sep)) {
    throw new Error('Session storage must be inside the managed root');
  }
  const usage={sessions:0,files:0,bytes:0,complete:true,skipped:0};
  let visited=0;const started=performance.now();
  function skip() { usage.skipped++;usage.complete=false; }
  function visit(directory,depth) {
    let opened;
    try { opened=fs.opendirSync(directory); }
    catch { skip();return; }
    try {
      for(;;) {
        const entry=opened.readSync();if(!entry) break;
        if(visited>=entryLimit || (visited>=128 && performance.now()-started>500)) { usage.complete=false;return; }
        visited++;
        const file=path.join(directory,entry.name);
        try {
          const stat=fs.lstatSync(file,{bigint:true});
          if(stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink!==1n))) { skip();continue; }
          if(folded(fs.realpathSync.native(file))!==folded(file)) { skip();continue; }
          if(stat.isDirectory()) {
            if(depth===0 && sessionId.test(entry.name)) usage.sessions++;
            if(depth>=32) { skip();continue; }
            visit(file,depth+1);
          } else {
            const bytes=Number(stat.size);
            if(!Number.isSafeInteger(bytes) || !Number.isSafeInteger(usage.bytes+bytes)) { skip();continue; }
            usage.files++;usage.bytes+=bytes;
          }
        } catch { skip(); }
        if(visited>=entryLimit || (visited>=128 && performance.now()-started>500)) {
          // The enclosing traversal also observes the bound before opening
          // another child; partial totals are always marked as incomplete.
          if(opened.readSync()) usage.complete=false;
          return;
        }
      }
    } finally { opened.closeSync(); }
  }
  if(fs.existsSync(sessionStorage)) visit(sessionStorage,0);
  return {managedRoot,sessionStorage,usage,disk:volume(managedRoot)};
}

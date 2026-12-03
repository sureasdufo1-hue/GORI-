import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readScopedFile,scopedTarget} from './scoped-target.mjs';

const HASH=/^[a-f0-9]{64}$/;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

function blobRelativePath(digest) {
  if(!HASH.test(digest)) throw new Error('Invalid baseline blob digest');
  return path.posix.join('blobs',digest.slice(0,2),digest);
}

function writeBlob(directory,bytes) {
  const digest=sha(bytes);
  const shardDir=path.join(directory,'blobs',digest.slice(0,2));
  fs.mkdirSync(shardDir,{recursive:true});
  const blobPath=path.join(shardDir,digest);
  const existing=fs.lstatSync(blobPath,{throwIfNoEntry:false});
  if(existing) {
    if(!existing.isFile() || existing.isSymbolicLink() || existing.nlink!==1) {
      throw new Error('Unsupported baseline blob entry');
    }
    if(sha(fs.readFileSync(blobPath))!==digest) throw new Error('Existing baseline blob digest mismatch');
    return digest;
  }
  fs.writeFileSync(blobPath,bytes,{flag:'wx',flush:true});
  return digest;
}

function readVerifiedBlob(directory,digest,expectedBytes) {
  const rel=blobRelativePath(digest);
  const bytes=readScopedFile(scopedTarget(directory,rel),rel,64*1024*1024);
  if(bytes===null) throw new Error('Baseline blob missing: '+digest);
  if(expectedBytes!==undefined && bytes.length!==expectedBytes) throw new Error('Baseline blob size mismatch');
  if(sha(bytes)!==digest) throw new Error('Baseline blob integrity failure');
  return bytes;
}

/**
 * Serializes baseline entries into either CAS v2 (`blobs/` + lightweight manifest)
 * or legacy inline v1 (`baseline.json` array) and writes `baseline.json` atomically.
 * Returns `{ baselineText, baselineHash }`.
 */
export function writeBaseline(directory,entries,{format='cas'}={}) {
  let baselineText;
  if(format==='inline') {
    baselineText=JSON.stringify(entries);
  } else if(format==='cas') {
    const manifestEntries=entries.map(entry=>{
      if(entry.type==='directory') return {path:entry.path,type:'directory'};
      const bytes=Buffer.from(entry.content,'base64');
      const digest=writeBlob(directory,bytes);
      return {path:entry.path,type:'file',sha256:digest,bytes:bytes.length};
    });
    baselineText=JSON.stringify({version:2,storage:'cas',entries:manifestEntries});
  } else {
    throw new Error('Unsupported baseline format: '+format);
  }
  const stagedBaseline=path.join(directory,'baseline.json');
  fs.writeFileSync(stagedBaseline,baselineText,{flag:'wx',flush:true});
  const baselineHash=sha(Buffer.from(baselineText,'utf8'));
  if(sha(fs.readFileSync(stagedBaseline))!==baselineHash) {
    throw new Error('Initial snapshot mismatch');
  }
  return {baselineText,baselineHash};
}

/**
 * Parses `baseline.json` (either legacy v1 inline array or CAS v2 manifest)
 * and resolves all file entries with full SHA-256 verification.
 */
export function parseBaselineEntries(directory,rawBytesOrText) {
  const parsed=JSON.parse(typeof rawBytesOrText==='string'?rawBytesOrText:rawBytesOrText.toString('utf8'));
  if(Array.isArray(parsed)) return parsed;
  if(parsed && typeof parsed==='object' && parsed.version===2 && parsed.storage==='cas' && Array.isArray(parsed.entries)) {
    return parsed.entries.map(entry=>{
      if(entry.type==='directory') return {path:entry.path,type:'directory'};
      if(entry.type!=='file' || !HASH.test(entry.sha256) || !Number.isInteger(entry.bytes) || entry.bytes<0) {
        throw new Error('Invalid CAS baseline manifest entry');
      }
      const bytes=readVerifiedBlob(directory,entry.sha256,entry.bytes);
      return {path:entry.path,type:'file',content:bytes.toString('base64')};
    });
  }
  throw new Error('Unsupported baseline manifest format');
}

/**
 * Verifies `baseline.json` hash and, for CAS v2 manifests, every referenced blob.
 */
export function verifyBaselineIntegrity(directory,expectedHash) {
  try {
    const name='baseline.json';
    const bytes=readScopedFile(scopedTarget(directory,name),name,128*1024*1024);
    if(bytes===null || sha(bytes)!==expectedHash) return false;
    parseBaselineEntries(directory,bytes);
    return true;
  } catch {
    return false;
  }
}

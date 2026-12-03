import fs from 'node:fs';
import path from 'node:path';
import {dataRoot,defaultStorage} from './storage.mjs';
import {sessionStatus} from './operator-session.mjs';
import {runLockHeld} from './run-lock.mjs';
import {pendingAction} from './action-intent.mjs';
import {assertManagedProducerStopped} from './process-job.mjs';

const SESSION_ID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const PRUNABLE_STATUSES=new Set(['completed','restored','failed','stopped']);
const folded=value=>process.platform==='win32'?value.toLowerCase():value;

function canonicalDirectory(value) {
  if(typeof value!=='string' || !path.isAbsolute(value)) throw new Error('An absolute managed storage path is required');
  const lexical=path.resolve(value), parent=path.dirname(lexical);
  const realParent=parent!==lexical?canonicalDirectory(parent):null;
  const stat=fs.lstatSync(lexical,{throwIfNoEntry:false});
  if(!stat) return path.join(realParent,path.basename(lexical));
  const real=fs.realpathSync.native(lexical);
  if(!stat.isDirectory() || stat.isSymbolicLink() || folded(real)!==folded(lexical)) {
    throw new Error('Storage aliases and links are unsupported');
  }
  return real;
}

function directoryBytes(root) {
  let bytes=0;
  function visit(target,depth) {
    if(depth>32) return;
    const stat=fs.lstatSync(target,{throwIfNoEntry:false});
    if(!stat || stat.isSymbolicLink()) return;
    if(stat.isDirectory()) {
      for(const name of fs.readdirSync(target)) visit(path.join(target,name),depth+1);
    } else if(stat.isFile()) {
      bytes+=stat.size;
    }
  }
  try { visit(root,0); } catch {}
  return bytes;
}

function removePlainTree(target,depth=0) {
  if(depth>64) throw new Error('Session directory nesting exceeds safe removal limit');
  const stat=fs.lstatSync(target,{throwIfNoEntry:false});
  if(!stat) return;
  if(stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.unlinkSync(target);
    return;
  }
  if(folded(fs.realpathSync.native(target))!==folded(target)) {
    throw new Error('Refusing to remove aliased session directory');
  }
  for(const name of fs.readdirSync(target)) {
    removePlainTree(path.join(target,name),depth+1);
  }
  fs.rmdirSync(target);
}

function checkProtected(directory,{includeUnreviewed}) {
  if(runLockHeld(directory)) return {protected:true,status:'running',reason:'running'};
  if(fs.existsSync(path.join(directory,'apply-pending.json'))) {
    return {protected:true,status:'apply-pending',reason:'apply-pending'};
  }
  if(fs.existsSync(path.join(directory,'recovery.json'))) {
    return {protected:true,status:'recovery-pending',reason:'recovery-pending'};
  }
  if(pendingAction(directory)) {
    return {protected:true,status:'recovery-pending',reason:'audit-incomplete'};
  }
  let info;
  try {
    info=sessionStatus(directory,{includeReviewAttention:true});
  } catch {
    return {protected:true,status:'unavailable',reason:'metadata-unavailable'};
  }
  if(!PRUNABLE_STATUSES.has(info.status)) {
    return {protected:true,status:info.status,reason:'status-'+info.status,info};
  }
  if(info.attention==='review' && !includeUnreviewed) {
    return {protected:true,status:info.status,reason:'unreviewed-changes',info};
  }
  if(process.platform==='win32') {
    try { assertManagedProducerStopped(directory); }
    catch { return {protected:true,status:info.status,reason:'producer-active',info}; }
  }
  return {protected:false,status:info.status,info};
}

export function pruneSessions({
  storage=defaultStorage,
  olderThanDays=0,
  keepLatest=0,
  dryRun=false,
  includeUnreviewed=false,
  now=Date.now()
}={}) {
  if(typeof olderThanDays!=='number' || !Number.isFinite(olderThanDays) || olderThanDays<0 || olderThanDays>36500) {
    throw new Error('olderThanDays must be a non-negative number');
  }
  if(!Number.isInteger(keepLatest) || keepLatest<0 || keepLatest>10000) {
    throw new Error('keepLatest must be a non-negative integer');
  }
  const managedRoot=canonicalDirectory(dataRoot);
  const sessionStorage=canonicalDirectory(storage);
  const relative=path.relative(managedRoot,sessionStorage);
  if(!relative || path.isAbsolute(relative) || relative==='..' || relative.startsWith('..'+path.sep)) {
    throw new Error('Session storage must be inside the managed root');
  }

  const pruned=[], kept=[], skipped=[];
  let freedBytes=0;
  if(!fs.existsSync(sessionStorage)) {
    return {storage:sessionStorage,dryRun:Boolean(dryRun),pruned,kept,skipped,freedBytes};
  }

  const candidates=[];
  for(const entry of fs.readdirSync(sessionStorage,{withFileTypes:true})) {
    if(!entry.isDirectory() || entry.isSymbolicLink() || !SESSION_ID.test(entry.name)) continue;
    const directory=path.join(sessionStorage,entry.name);
    if(!fs.existsSync(path.join(directory,'audit.jsonl'))) continue;
    const verdict=checkProtected(directory,{includeUnreviewed:Boolean(includeUnreviewed)});
    if(verdict.protected) {
      skipped.push({sessionId:entry.name,status:verdict.status,reason:verdict.reason});
      continue;
    }
    const timestamp=Date.parse(verdict.info.updatedAt ?? verdict.info.startedAt ?? '');
    candidates.push({
      sessionId:entry.name,
      directory,
      status:verdict.status,
      updatedAt:verdict.info.updatedAt ?? verdict.info.startedAt ?? null,
      timestamp:Number.isFinite(timestamp)?timestamp:0
    });
  }

  // Sort newest first so keepLatest always preserves the most recent sessions.
  candidates.sort((a,b)=>b.timestamp-a.timestamp || a.sessionId.localeCompare(b.sessionId));
  const cutoff=olderThanDays>0 ? now - olderThanDays*24*60*60*1000 : Infinity;

  candidates.forEach((item,index)=>{
    if(index<keepLatest) {
      kept.push({sessionId:item.sessionId,status:item.status,reason:'keep-latest'});
      return;
    }
    if(olderThanDays>0 && item.timestamp>cutoff) {
      kept.push({sessionId:item.sessionId,status:item.status,reason:'recent'});
      return;
    }
    const bytes=directoryBytes(item.directory);
    if(!dryRun) {
      // Re-verify right before removal to guard against concurrent session activity.
      const recheck=checkProtected(item.directory,{includeUnreviewed:Boolean(includeUnreviewed)});
      if(recheck.protected) {
        skipped.push({sessionId:item.sessionId,status:recheck.status,reason:recheck.reason});
        return;
      }
      try {
        removePlainTree(item.directory);
      } catch {
        skipped.push({sessionId:item.sessionId,status:item.status,reason:'remove-failed'});
        return;
      }
    }
    freedBytes+=bytes;
    pruned.push({sessionId:item.sessionId,status:item.status,freedBytes:bytes});
  });

  return {storage:sessionStorage,dryRun:Boolean(dryRun),pruned,kept,skipped,freedBytes};
}

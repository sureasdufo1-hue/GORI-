import fs from 'node:fs';
import {restoreReviewed,requireHelper,currentHelperVersion} from './restore-reviewed.mjs';
import path from 'node:path';
import {withProject} from './project-coordination.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {repository,diffArgs} from './review.mjs';
import {sourceState} from './source-state.mjs';
import {normalizeScope,scopeRule} from './scope.mjs';
import {readScopedFile,scopedTarget} from './scoped-target.mjs';
import {policyRule,fileDiff} from './audit.mjs';
import {readSessionAudit} from './audit-log.mjs';
import {requireCompleteAudit} from './action-intent.mjs';
import {parseBaselineEntries} from './snapshot-store.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const equal = (a,b) => a===null || b===null ? a===b : a.equals(b);
class UnsupportedTarget extends Error {}
function read(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink!==1) throw new UnsupportedTarget('Unsupported target: '+file);
  return fs.readFileSync(file);
}
function checkGuard(op) {
  if(!op.guard) return;
  let current;
  try { current=scopedTarget(op.guard.root,op.name,op.guard.rootIdentity); }
  catch(error) { throw new UnsupportedTarget(error.message); }
  if(JSON.stringify(current.parentIdentities)!==JSON.stringify(op.guard.parentIdentities)) {
    throw new UnsupportedTarget('Original parent directory changed: '+op.name);
  }
  return current;
}

function readOperation(op) {
  if(!op.guard) return read(op.file);
  try { return readScopedFile(checkGuard(op),op.name,10*1024*1024); }
  catch(error) { throw new UnsupportedTarget(error.message); }
}

function selectApplyEntries(entries,selectedPaths) {
  if(selectedPaths===undefined) return {selected:entries,partial:false};
  if(!Array.isArray(selectedPaths) || !selectedPaths.length || selectedPaths.length>1000) {
    throw new Error('Selected apply paths must be a non-empty array');
  }
  const available=new Set(entries), chosen=new Set();
  for(const item of selectedPaths) {
    if(typeof item!=='string' || !available.has(item)) throw new Error('Selected apply path is not in the committed diff: '+String(item));
    if(chosen.has(item)) throw new Error('Duplicate selected apply path: '+item);
    chosen.add(item);
  }
  const selected=entries.filter(name=>chosen.has(name));
  return {selected,partial:selected.length<entries.length};
}

function plan(directory,commit,selectedPaths) {
  directory=fs.realpathSync(directory);
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit)) throw new Error('Expected full commit ID');
  const record=JSON.parse(fs.readFileSync(path.join(directory,'commit-audit.json')));
  const start=JSON.parse(fs.readFileSync(path.join(directory,'audit.jsonl'),'utf8').split('\n')[0]);
  if (!start.origin || start.sessionId!==path.basename(directory) || record.sessionId!==start.sessionId ||
      record.type!=='session.committed' || record.commit!==commit) throw new Error('Missing original project binding or accepted commit');
  const {git,tree}=repository(directory);
  const baseline=fs.readFileSync(path.join(directory,'baseline.json'));
  const baselineEntries=parseBaselineEntries(directory,baseline);
  if (sha(baseline)!==start.baselineHash || git(['rev-parse','refs/heads/session']).toString().trim()!==commit ||
      git(['rev-list','--parents','-n','1',commit]).toString().trim()!==commit+' '+record.parent ||
      tree(baselineEntries)!==git(['rev-parse',record.parent+'^{tree}']).toString().trim() ||
      sha(git([...diffArgs,record.parent,commit,'--']))!==record.diffSha256) throw new Error('Accepted commit verification failed');
  const source=start.origin.path;
  if (fs.realpathSync.native(source)!==source) throw new Error('Original project path changed');
  const current=sourceState(source,{external:!!start.externalBoundary});
  if (current.device!==start.origin.device || current.inode!==start.origin.inode ||
      (current.index===null)!==(start.origin.index===null)) throw new Error('Original project identity changed');
  const scope=start.policyVersion==='file-policy/3'?normalizeScope(start.scope):null;
  if(scope && sha(JSON.stringify(scope))!==start.scopeHash) throw new Error('Scope checkpoint integrity failure');
  const rootIdentity=scope?[current.device,current.inode].join('/'):null;
  const allEntries=git(['diff-tree','--no-commit-id','--no-renames','--name-only','-r','-z',record.parent,commit]).toString().split('\0').filter(Boolean);
  const {selected:entries,partial}=selectApplyEntries(allEntries,selectedPaths);
  const initial=new Map(baselineEntries.filter(e=>e.type==='file').map(e=>[e.path,e]));
  const conflicts=[];
  const operations=entries.map(name=>{
    if (scope?scopeRule(name,scope)!=='editable':policyRule({operation:'delete',path:name})!=='allow.workspace-delete') throw new Error('Unsupported commit path');
    const staged=(index)=>index && Object.hasOwn(index,name) ? index[name] : null;
    if (JSON.stringify(staged(current.index))!==JSON.stringify(staged(start.origin.index))) {
      conflicts.push({path:name,reason:'git-index',label:'Git index'});
    }
    const file=path.join(source,name), old=initial.get(name);
    const before=old ? Buffer.from(old.content,'base64') : null;

    const exists=git(['--literal-pathspecs','ls-tree',commit,'--',name]).length>0;
    return {name,file,before,after:exists?git(['cat-file','blob',commit+':'+name]):null};
  });
  return {operations, conflicts, rootIdentity, result:{type:'session.applied',sessionId:start.sessionId,source,commit,paths:entries,...(partial&&{partial:true})}};
}

function save(file,value) {
  const temp=file+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(value),{flush:true});
  fs.renameSync(temp,file);
}

function stamp(file) {
  const st=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  return st ? [st.dev,st.ino,st.ctimeNs,st.mtimeNs].join('/') : null;
}

function retire(journal,name) {
  journal.completed=journal.completed.filter(entry=>entry.name!==name);
  if(journal.active===name) journal.active=null;
}

function reportRecovery(directory,journal) {
  const report={type:'session.apply-recovery',sessionId:journal.sessionId,commit:journal.commit,
    restored:journal.restored,conflicts:journal.conflicts,resolutions:journal.resolutions??[]};
  if(journal.writeErrors?.length) report.writeErrors=journal.writeErrors;
  save(path.join(directory,'apply-recovery.json'),report);
  if(!report.conflicts.length) fs.unlinkSync(path.join(directory,'apply-pending.json'));
  return report;
}

function rollback(directory, journal, operations) {
  const pending=path.join(directory,'apply-pending.json');
  const conflicts=[];
  requireHelper(journal.helperVersion);
  journal.writeErrors=[];
  // Snapshot the list because successful entries are retired individually.
  const targets=journal.completed.map(entry=>entry.name);
  if(journal.active!==null) targets.push(journal.active);
  for(const name of targets.reverse()) {
    const op=operations.find(item=>item.name===name);
    const done=journal.completed.find(entry=>entry.name===name);
    let actual;
    try {
      actual=readOperation(op);
    } catch(error) {
      if(!(error instanceof UnsupportedTarget) && !['EACCES','EPERM','EBUSY','ENOENT'].includes(error.code)) throw error;
      conflicts.push(name);
      continue;
    }
    if(!equal(actual,op.before)) {
      // An interrupted, unacknowledged write has no verified identity. Preserve it for inspection.
      if(!done || !equal(actual,op.after) || stamp(op.file)!==done.stamp) {
        conflicts.push(name);
        continue;
      }
      try {
        restoreReviewed(op.file,done.stamp,actual===null?null:sha(actual),op.before,directory,journal.helperVersion,op.guard);
        if(!equal(readOperation(op),op.before)) throw new Error('Restore verification failed: '+name);
      } catch(error) {
        journal.writeErrors.push({path:name,message:error.message});
        // Leave even an uncertain partial write pending for file-level review.
        conflicts.push(name);
        continue;
      }
      journal.restored.push(name);
    }
    retire(journal,name);
    save(pending,journal);
  }
  journal.attempt??=randomUUID();
  journal.conflicts=conflicts;
  save(pending,journal);
  return reportRecovery(directory,journal);
}

function loadPending(directory) {
  const pending=path.join(directory,'apply-pending.json');
  if(!fs.existsSync(pending)) throw new Error('No interrupted apply');
  const journal=JSON.parse(fs.readFileSync(pending));
  if(journal.version===2 && !Object.hasOwn(journal,'helperVersion')) {
    // v2 progress journals predate the pin. Their timestamps and byte images use protocol 1.
    journal.version=3;
    journal.helperVersion='1';
  }
  if(journal.version!==3) throw new Error('Unsupported apply journal version: '+JSON.stringify(journal.version));
  requireHelper(journal.helperVersion);
  const {result,operations,rootIdentity}=plan(directory,journal.commit,journal.partial?journal.paths:undefined);
  if(journal.source!==result.source || journal.sessionId!==result.sessionId ||
      JSON.stringify(journal.paths)!==JSON.stringify(result.paths) ||
      !Array.isArray(journal.completed) || !Array.isArray(journal.restored) ||
      journal.completed.some(entry=>!result.paths.includes(entry.name)) ||
      (journal.active!==null && !result.paths.includes(journal.active))) throw new Error('Unverified apply journal; manual inspection required');
  if(rootIdentity) {
    if(journal.helperVersion!=='3' || !Array.isArray(journal.ancestry) || journal.ancestry.length!==operations.length) {
      throw new Error('Unverified parent identity journal');
    }
    for(const [index,op] of operations.entries()) {
      const parentIdentities=journal.ancestry[index];
      if(!Array.isArray(parentIdentities) || parentIdentities.length!==op.name.split('/').length-1 ||
          parentIdentities.some(part=>typeof part!=='string' || !/^\d+\/\d+$/.test(part))) {
        throw new Error('Invalid parent identities in progress journal');
      }
      op.guard={root:result.source,rootIdentity,parentIdentities};
    }
  }
  return {journal,operations};
}

function inspectConflict(directory,name,action) {
  directory=fs.realpathSync(directory);
  return withProject(directory,()=>{
    const {journal,operations}=loadPending(directory);
    const op=operations.find(entry=>entry.name===name);
    if(!op || !journal.attempt || !journal.conflicts?.includes(name) ||
       !(journal.active===name || journal.completed.some(entry=>entry.name===name))) {
      throw new Error('No reviewed recovery conflict for this path; run recover-apply to list conflicts');
    }
    const identity=stamp(op.file);
    let current, unsupported=false;
    try { current=readOperation(op); }
    catch(error) {
      if(!(error instanceof UnsupportedTarget)) throw error;
      unsupported=true;
    }
    if(identity!==stamp(op.file)) throw new Error('File changed during review; review again');
    const currentHash=current==null ? null : sha(current);
    const reviewId=sha(JSON.stringify([journal.sessionId,journal.attempt,journal.commit,name,identity,unsupported,currentHash]));
    return action({directory,journal,op,current,currentHash,unsupported,reviewId,identity});
  });
}

export function reviewConflict(directory,name) {
  return inspectConflict(directory,name,({journal,op,current,unsupported,reviewId})=>({
    path:name,commit:journal.commit,reviewId,choices:unsupported?['keep']:['keep','restore'],
    restore:unsupported?{omitted:'unsupported file type'}:fileDiff(name,current,op.before)
  }));
}

export function resolveConflict(directory,name,choice,approvedId) {
  if(!['keep','restore'].includes(choice)) throw new Error('Expected keep or restore');
  return inspectConflict(directory,name,context=>{
    const {journal,op,current,currentHash,unsupported,reviewId,identity}=context;
    if(reviewId!==approvedId || stamp(op.file)!==identity) throw new Error('File changed since review or incorrect review ID; review again');
    if(choice==='restore') {
      if(unsupported) throw new Error('Cannot restore over unsupported target');
      if(!equal(current,op.before)) restoreReviewed(op.file,identity,currentHash,op.before,context.directory,journal.helperVersion,op.guard);
      if(!equal(readOperation(op),op.before)) throw new Error('Restore verification failed: '+name);
      journal.restored.push(name);
    }
    (journal.resolutions??=[]).push({path:name,choice,reviewId,reviewedSha256:currentHash});
    retire(journal,name);
    journal.conflicts=journal.conflicts.filter(path=>path!==name);
    journal.writeErrors=journal.writeErrors?.filter(entry=>entry.path!==name);
    save(path.join(context.directory,'apply-pending.json'),journal);
    return reportRecovery(context.directory,journal);
  });
}

export function recoverApply(directory) {
  directory=fs.realpathSync(directory);
  return withProject(directory,()=>{
    const pending=path.join(directory,'apply-pending.json');
    if(!fs.existsSync(pending)) {
      if(fs.existsSync(path.join(directory,'apply-audit.json'))) throw new Error('Session commit already applied');
      const report=path.join(directory,'apply-recovery.json');
      if(fs.existsSync(report)) return JSON.parse(fs.readFileSync(report));
      throw new Error('No interrupted apply');
    }
    const {journal,operations}=loadPending(directory);
    return rollback(directory,journal,operations);
  });
}

export function applyCommit(directory,commit,{paths}={}) {
  directory=fs.realpathSync(directory);
  return withProject(directory,claim=>{
    requireCompleteAudit(directory,readSessionAudit(directory).tail);
    if(fs.existsSync(path.join(directory,'recovery.json'))) throw new Error('Workspace recovery is pending');
    const pending=path.join(directory,'apply-pending.json'), receipt=path.join(directory,'apply-audit.json');
    if(fs.existsSync(receipt)) throw new Error('Session commit already applied');
    if(fs.existsSync(pending)) throw new Error('Interrupted apply; run recover-apply');
    const {result,operations,conflicts,rootIdentity}=plan(directory,commit,paths);
    if(process.platform!=='win32') throw new Error('Guarded file writes require Windows');
    for(const op of operations) {
      if(rootIdentity) {
        try { op.guard=scopedTarget(result.source,op.name,rootIdentity); }
        catch(error) {
          conflicts.push({path:op.name,reason:'unsafe-path',label:error.message});
          continue;
        }
      }
      op.identity=op.guard?op.guard.identity:stamp(op.file);
      if((op.identity===null)!==(op.before===null) || !equal(readOperation(op),op.before) || stamp(op.file)!==op.identity) {
        conflicts.push({path:op.name,reason:'working-tree',label:'working tree'});
      }
    }
    if(conflicts.length) {
      const message=conflicts.map(({path,label})=>path+' ('+label+')').join(', ');
      throw Object.assign(new Error('Apply conflict: '+message),{
        applyConflicts:conflicts.map(({path,reason})=>({path,reason}))
      });
    }
    const helperVersion=rootIdentity?'3':currentHelperVersion;
    requireHelper(helperVersion);
    const journal={...result,version:3,helperVersion,completed:[],active:null,restored:[]};
    if(rootIdentity) journal.ancestry=operations.map(op=>op.guard.parentIdentities);
    claim();
    save(pending,journal);
    try {
      for(const op of operations) {
        journal.active=op.name;
        save(pending,journal);
        const written=restoreReviewed(op.file,op.identity,op.before===null?null:sha(op.before),op.after,directory,journal.helperVersion,op.guard);
        if(!equal(readOperation(op),op.after) || stamp(op.file)!==written) throw new Error('Write verification failed: '+op.name);
        journal.completed.push({name:op.name,stamp:written});
        journal.active=null;
        save(pending,journal);
      }
      fs.renameSync(pending,receipt);
      return result;
    } catch(error) {
      const report=rollback(directory,journal,operations);
      if(report.conflicts.length) throw new Error(error.message+'; recovery conflicts: '+report.conflicts.join(', '));
      throw error;
    }
  });
}

import {registerSession} from './project-coordination.mjs';
import {dataRoot,defaultStorage,projectStorage} from './storage.mjs';
export {dataRoot,defaultStorage} from './storage.mjs';
import { sourceState } from './source-state.mjs';
import { withIdleWorkspace } from './run-lock.mjs';
import { requestApproval, readDecision, consumeApproval, finishApproval, closeUnfinishedApprovals } from './approval-store.mjs';
import { mayReadContext, normalizeScope, safeRelativePath, scopeRule } from './scope.mjs';
import { scopedTarget, readScopedFile, verifyPathSpelling } from './scoped-target.mjs';
import { renameReviewed, restoreReviewed, restoreWorkspaceDirectory, requireHelper, retireWriteTicket } from './restore-reviewed.mjs';
import { readSessionAudit, repairAuditTail } from './audit-log.mjs';
import { beginAction, clearAction, pendingAction } from './action-intent.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { changesBetween, hasSensitiveActionEndpoint, isSensitiveContent, normalizePatchEdits, policyRule, requestSummary } from './audit.mjs';
import { parseBaselineEntries, verifyBaselineIntegrity, writeBaseline } from './snapshot-store.mjs';
import * as fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const encode = value => JSON.stringify(value);

function appendAudit(directory,sessionId,sequence,type,detail={}) {
  const event={sequence,sessionId,at:new Date().toISOString(),type,...detail};
  fs.appendFileSync(path.join(directory,'audit.jsonl'),encode(event)+'\n',{flush:true});
}
export function fixtureRoot(prefix) {
  const fixtures = path.join(dataRoot, 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });
  return fs.mkdtempSync(path.join(fixtures, prefix));
}

// Resolve existing ancestors before comparing a proposed directory that does not exist yet.
function canonical(value) {
  if (!path.isAbsolute(value)) throw new Error('Expected an absolute permission path');
  try { return fs.realpathSync.native(value); }
  catch (error) {
    if (error.code !== 'ENOENT' || fs.lstatSync(value, { throwIfNoEntry: false })) throw error;
    return path.join(canonical(path.dirname(value)), path.basename(value));
  }
}
function contains(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}
function overlaps(a, b) { return contains(a, b) || contains(b, a); }

const snapshotByteLimit=50 * 1024 * 1024;
const snapshotEntryLimit=5000;
const directoryId=stat=>[stat.dev,stat.ino].join('/');

// Scoped snapshots discard the result when a file or its directory identity changes.
export function snapshot(root, skipGit = false, {select,rootIdentity,captureIdentity}={}) {
  const entries = []; let bytes = 0;
  function visit(relative) {
    if(relative && select && !select(relative)) return;
    if(entries.length>=snapshotEntryLimit) throw new Error('Snapshot entry limit');
    const absolute = path.join(root, relative);
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new Error('Links are not supported');
    if (stat.isDirectory()) {
      let directory;
      if(rootIdentity) {
        verifyPathSpelling(absolute);
        directory=directoryId(fs.lstatSync(absolute,{bigint:true}));
        if(!relative && directory!==rootIdentity) throw new Error('Scoped snapshot root changed');
      }
      if (relative) entries.push({ path: relative, type: 'directory' });
      captureIdentity?.(relative,directory);
      for (const name of fs.readdirSync(absolute).sort()) {
        if (skipGit && !relative && name === '.git') continue;
        visit(relative ? `${relative}/${name}` : name);
      }
      if(rootIdentity && directory!==directoryId(fs.lstatSync(absolute,{bigint:true}))) throw new Error('Scoped snapshot directory changed');
    } else if (stat.isFile() && stat.nlink === 1) {
      if (bytes+stat.size > snapshotByteLimit) throw new Error('Prototype size limit');
      const guard=rootIdentity ? scopedTarget(root,relative,rootIdentity) : null;
      const content=guard ? readScopedFile(guard,relative,snapshotByteLimit-bytes) : fs.readFileSync(absolute);
      if(!content) throw new Error('Scoped snapshot file disappeared: '+relative);
      bytes += content.length;
      if(bytes>snapshotByteLimit) throw new Error('Prototype size limit');
      entries.push({ path: relative, type: 'file', content: content.toString('base64') });
      captureIdentity?.(relative,guard?.identity);
    } else throw new Error('Unsupported file or hard link');
  }
  visit(''); return entries;
}

export function scopedWorkspaceSnapshot(workspace,scope,rootIdentity) {
  if(typeof rootIdentity!=='string') throw new Error('Missing scoped workspace identity');
  return snapshot(workspace,false,{rootIdentity,select:name=>{
    if(scopeRule(name,scope)==='excluded') throw new Error('Unexpected excluded path in workspace: '+name);
    return true;
  }});
}

function materialize(root, entries) {
  for (const item of entries) {
    const target = path.join(root, item.path);
    if (item.type === 'directory') fs.mkdirSync(target, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(item.content, 'base64'));
    }
  }
}

function captureScope(source, value) {
  const scope=normalizeScope(value);
  const stat=fs.statSync(source,{bigint:true});
  const excluded=[];
  const baseline=snapshot(source,false,{rootIdentity:directoryId(stat),select:name=>{
    if(scopeRule(name,scope)!=='excluded') return true;
    if(excluded.length>=1000) throw new Error('Scope exclusion inventory limit');
    excluded.push({path:name,kind:'excluded',access:'excluded'});
    return false;
  }});
  const planId=hash(encode([source,String(stat.dev),String(stat.ino),scope,baseline,excluded]));
  const entries=[...baseline.map(entry=>({path:entry.path,kind:entry.type,access:scopeRule(entry.path,scope),
    ...(entry.type==='file' && {bytes:Buffer.byteLength(entry.content,'base64'),contextRead:mayReadContext(entry.path,scope)})})),...excluded];
  entries.sort((a,b)=>a.path.localeCompare(b.path));
  return {baseline,scope,planId,entries};
}

export function previewScope(source, scope) {
  source=fs.realpathSync.native(source);
  const {planId,entries,scope:normalized}=captureScope(source,scope);
  return {source,scope:normalized,planId,entries};
}

export function createSession(source, storage = defaultStorage, { writableRoots = [], request = null, adapter = null, policyVersion = 'file-policy/1', scope: scopeInput, planId, externalBoundary, snapshotFormat = 'cas' } = {}) {
  if (!['file-policy/1', 'file-policy/2','file-policy/3'].includes(policyVersion)) throw new Error('Unsupported file policy');
  source = fs.realpathSync(source);
  storage = canonical(path.resolve(storage));
  if (overlaps(source, storage)) throw new Error('Storage overlap');
  const id = randomUUID(), directory = path.join(storage, id);
  const workspace = path.join(directory, 'workspace');
  const tempRoots = [os.tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR];
  if (process.platform !== 'win32') tempRoots.push('/tmp');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) tempRoots.push(path.join(process.env.LOCALAPPDATA, 'Temp'));
  const externalRoots = [...tempRoots.filter(Boolean), ...writableRoots].map(canonical);
  for (const root of externalRoots) {
    if (overlaps(root, source) || overlaps(root, directory) || overlaps(root, canonical(projectStorage))) {
      throw new Error('Unsafe session: protected data overlaps AI writable root: ' + root);
    }
  }
  const selection=policyVersion==='file-policy/3'?captureScope(source,scopeInput):null;
  if(planId!==undefined && planId!==selection?.planId) throw new Error('Scope plan is stale; review the source scope again');
  const scope=selection?.scope;
  const baseline=selection?.baseline??snapshot(source,true);
  const baselineEntriesText = encode(baseline);
  const baselinePath = path.join(directory, 'baseline.json');
  const auditPath = path.join(directory, 'audit.jsonl');
  const origin=sourceState(source,{external:!!externalBoundary});
  let workspaceId, baselineHash;
  fs.mkdirSync(storage,{recursive:true});
  const staging=fs.mkdtempSync(path.join(storage,'.creating-'));
  try {
    const stagedWorkspace=path.join(staging,'workspace');
    fs.mkdirSync(stagedWorkspace);
    materialize(stagedWorkspace,baseline);
    workspaceId=directoryId(fs.statSync(stagedWorkspace,{bigint:true}));
    ({baselineHash}=writeBaseline(staging,baseline,{format:snapshotFormat}));
    if(encode(scope?scopedWorkspaceSnapshot(stagedWorkspace,scope,workspaceId):snapshot(stagedWorkspace))!==baselineEntriesText) {
      throw new Error('Initial snapshot mismatch');
    }
    const scopeInfo=selection?{scope,scopeHash:hash(encode(scope)),planId:selection.planId,workspaceId,
      excludedPaths:selection.entries.filter(entry=>entry.access==='excluded').map(entry=>entry.path)}:{};
    appendAudit(staging,id,1,'session.started',{auditVersion:2,baselineHash,origin,request,adapter,policyVersion,...scopeInfo,
      ...(externalBoundary && {externalBoundary})});
    if(fs.realpathSync.native(staging)!==staging || fs.realpathSync.native(storage)!==storage) {
      throw new Error('Session storage path changed');
    }
    fs.renameSync(staging,directory);
  } finally {
    if(fs.existsSync(staging) && fs.realpathSync.native(staging)===staging) fs.rmSync(staging,{recursive:true,force:true});
  }
  registerSession(directory,origin);

  const workspaceSnapshot=()=>scope?scopedWorkspaceSnapshot(workspace,scope,workspaceId):snapshot(workspace);
  const seen = new Map(); let status = 'ready', sequence = 1, auditFailed = false;
  function audit(type, detail = {}) {
    try { appendAudit(directory,id,sequence+1,type,detail); }
    catch(error) { auditFailed=true; throw error; }
    sequence++;
  }
  let waiting;
  const findFile=(entries,name)=>entries.find(entry=>entry.type==='file' &&
    (process.platform==='win32'?entry.path.toLowerCase()===name.toLowerCase():entry.path===name));
  const stopRequested = signal => signal?.aborted || fs.existsSync(path.join(directory, 'stop-request.json'));

  function verifyBaseline() {
    if (!verifyBaselineIntegrity(directory, baselineHash)) throw new Error('Baseline integrity failure');
  }

  function priorResult(actionId, fingerprint) {
    const prior = seen.get(actionId);
    if (prior && prior.fingerprint !== fingerprint) throw new Error('Changed action replay');
    return prior?.result;
  }

  function complete(actionId, fingerprint, result) {
    seen.set(actionId, { fingerprint, result });
    return result;
  }

  function deny(actionId, fingerprint, policy, reason) {
    audit('action.denied', { actionId, policy, reason, outcome: 'not-executed' });
    return complete(actionId, fingerprint, { status: 'denied', reason });
  }

  function omitDiffs(changes,reason) {
    for(const change of changes) {
      delete change.diff;
      delete change.truncated;
      change.omitted??=reason;
    }
  }

  function markFailed(actionId, error, before, operation) {
    status = 'blocked';
    if(auditFailed) return;
    let changes = null;
    if (before) {
      try { changes = changesBetween(before, workspaceSnapshot()); } catch { /* state unavailable */ }
    }
    if(changes && operation==='rename') omitDiffs(changes,'unverified-move');
    try { audit('action.failed', { actionId, code: error.code || 'session-check-failed', changes }); }
    catch { /* A failed append leaves the audit and intent available for recovery. */ }
  }

  function applyPatchText(originalText, edits) {
    let text = originalText;
    for (const { oldText, newText } of edits) {
      const first = text.indexOf(oldText);
      if (first === -1) return { error: 'patch-not-found' };
      if (text.indexOf(oldText, first + 1) !== -1) return { error: 'patch-ambiguous' };
      text = text.slice(0, first) + newText + text.slice(first + oldText.length);
    }
    if (Buffer.byteLength(text) > 65536) return { error: 'patch-size-limit' };
    return { content: text, sha256: hash(text) };
  }

  function applyAction(actionId, action, fingerprint, policy, before, approval, guard, patchResultSha256) {
    const target = path.join(workspace, action.path);
    if (fs.existsSync(target) && !fs.lstatSync(target).isFile()) throw new Error('Target is not a file');
    beginAction(directory,actionId);
    audit('action.allowed', { actionId, policy, ...(approval && { approvalId: approval.approvalId }) });
    const writing = action.operation === 'write' || action.operation === 'patch';
    if(scope) {
      const expected=approval?.guard??guard;
      const old=findFile(before,action.path);
      if(!!old!==(expected.identity!==null)) throw new Error('Target changed during validation');
      const oldHash=old?hash(Buffer.from(old.content,'base64')):null;
      restoreReviewed(target,expected.identity,oldHash,writing?Buffer.from(action.content):null,
        directory,'3',expected,{workspace:true});
    }
    else if (writing) fs.writeFileSync(target, action.content);
    else if (approval) restoreReviewed(target, approval.targetIdentity, approval.targetSha256, null, directory,undefined,undefined,{workspace:true});
    else if (fs.existsSync(target)) fs.unlinkSync(target);
    const after = workspaceSnapshot(), digest = hash(encode(after));
    audit('action.executed', { actionId, digest, changes: changesBetween(before, after), ...(patchResultSha256 && { patchResultSha256 }) });
    if(!approval) clearAction(directory);
    return complete(actionId, fingerprint, { status: 'executed', digest });
  }

  function moveAction(actionId,action,fingerprint,policy,before,approval,sourceGuard,destinationGuard) {
    beginAction(directory,actionId);
    audit('action.allowed',{actionId,policy,approvalId:approval.approvalId});
    const sha256=approval.targetSha256;
    const movedIdentity=renameReviewed(sourceGuard,destinationGuard,sha256,directory);
    const after=workspaceSnapshot(),changes=changesBetween(before,after);
    const removed=changes.find(change=>change.path.toLowerCase()===action.path.toLowerCase());
    const added=changes.find(change=>change.path.toLowerCase()===action.destination.toLowerCase());
    if(changes.length!==2 || removed?.kind!=='deleted' || removed.before?.sha256!==sha256 ||
        added?.kind!=='added' || added.after?.sha256!==sha256 || !movedIdentity ||
        scopedTarget(workspace,action.destination,workspaceId).identity!==movedIdentity) {
      throw new Error('File move verification failed');
    }
    if(changes.some(change=>change.omitted==='sensitive')) omitDiffs(changes,'sensitive');
    const digest=hash(encode(after)),move={from:action.path,to:action.destination,sha256};
    audit('action.executed',{actionId,digest,changes,move});
    return complete(actionId,fingerprint,{status:'executed',digest,move});
  }

  function livePolicyRule(action) {
    return hasSensitiveActionEndpoint(action) ? 'deny.sensitive-argument' : policyRule(action,policyVersion,scope);
  }

  function execute(actionId, action) {
    if (status !== 'ready' || waiting) throw new Error('Session is not ready');
    const fingerprint = hash(encode(action)), prior = priorResult(actionId, fingerprint);
    if (prior) return prior;
    const policy = { version: policyVersion, rule: livePolicyRule(action) };
    if (policy.rule.startsWith('approval.')) throw new Error('Approval requires managed asynchronous execution');
    let before;
    try {
      audit('action.requested', { actionId, fingerprint, request: requestSummary(action) });
      if (policy.rule.startsWith('deny.')) return deny(actionId, fingerprint, policy, 'policy');
      verifyBaseline();
      const guard=scope && action.operation!=='read'?scopedTarget(workspace,action.path,workspaceId):null;
      before = workspaceSnapshot();
      if(action.operation==='read') {
        const entry=findFile(before,action.path);
        if(!entry) return deny(actionId,fingerprint,policy,'missing-target');
        const bytes=Buffer.from(entry.content,'base64'), content=bytes.toString('utf8');
        if(bytes.length>65536 || bytes.includes(0) || !Buffer.from(content).equals(bytes) || isSensitiveContent(content)) {
          return deny(actionId,fingerprint,policy,'unsupported-or-sensitive-text');
        }
        audit('action.allowed',{actionId,policy});
        audit('action.executed',{actionId,digest:hash(encode(before)),changes:[],
          read:{bytes:bytes.length,sha256:hash(bytes)}});
        return complete(actionId,fingerprint,{status:'executed',content});
      }
      if(action.operation==='patch') {
        const entry=findFile(before,action.path);
        if(!entry) return deny(actionId,fingerprint,policy,'missing-target');
        const bytes=Buffer.from(entry.content,'base64'), originalText=bytes.toString('utf8');
        if(bytes.length>65536 || bytes.includes(0) || !Buffer.from(originalText).equals(bytes)) {
          return deny(actionId,fingerprint,policy,'unsupported-target');
        }
        const edits=normalizePatchEdits(action);
        const patched=applyPatchText(originalText,edits);
        if(patched.error) return deny(actionId,fingerprint,policy,patched.error);
        return applyAction(actionId,{...action,content:patched.content},fingerprint,policy,before,undefined,guard,patched.sha256);
      }
      return applyAction(actionId, action, fingerprint, policy, before,undefined,guard);
    } catch (error) {
      markFailed(actionId, error, before);
      throw error;
    }
  }

  function identity(target) {
    const stat=fs.lstatSync(target,{bigint:true,throwIfNoEntry:false});
    return stat?.isFile() && stat.nlink===1n ? [stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs].join('/') : null;
  }

  function guardStillMatches(guard,name) {
    try {
      const current=scopedTarget(workspace,name,workspaceId);
      return current.identity===guard.identity &&
        current.parentIdentities.every((value,index)=>value===guard.parentIdentities[index]);
    } catch { return false; }
  }

  async function approveThenApply(actionId, action, fingerprint, policy, signal) {
    let before, approval;
    try {
      const summary=requestSummary(action);
      audit('action.requested', { actionId, fingerprint, request: summary });
      if (stopRequested(signal)) return deny(actionId, fingerprint, policy, 'cancelled');
      verifyBaseline();
      const target=path.join(workspace,action.path);
      let guard,destinationGuard;
      if(action.operation==='rename') {
        try {
          guard=scopedTarget(workspace,action.path,workspaceId);
          destinationGuard=scopedTarget(workspace,action.destination,workspaceId);
        } catch { return deny(actionId,fingerprint,policy,'unsupported-move-path'); }
        if(destinationGuard.identity!==null) return deny(actionId,fingerprint,policy,'destination-exists');
      } else guard=scope?scopedTarget(workspace,action.path,workspaceId):null;
      const targetIdentity=guard?guard.identity:identity(target);
      before=workspaceSnapshot();
      const original=findFile(before,action.path);
      if (!targetIdentity || !original) return deny(actionId, fingerprint, policy, 'missing-target');
      if(destinationGuard && findFile(before,action.destination)) return deny(actionId,fingerprint,policy,'destination-exists');
      const targetBytes=Buffer.from(original.content,'base64');
      const record={sessionId:id,actionId,approvalId:randomUUID(),request:summary,requestHash:fingerprint,
        workspaceHash:hash(encode(before)),targetSha256:hash(targetBytes),targetBytes:targetBytes.length,
        expiresAt:new Date(Date.now()+120000).toISOString()};
      audit('action.approval_required', { actionId, policy, approvalId:record.approvalId,
        workspaceHash:record.workspaceHash, expiresAt:record.expiresAt,
        ...(destinationGuard && {move:{from:action.path,to:action.destination,sha256:record.targetSha256}}) });
      approval=requestApproval(directory,record);

      let decision;
      while (!stopRequested(signal)) {
        decision=readDecision(directory,record.approvalId);
        if (decision.status!=='pending') break;
        await delay(100,undefined,{signal}).catch(error=>{ if(error.name!=='AbortError') throw error; });
      }
      let outcome;
      if (stopRequested(signal)) outcome='cancelled';
      else if (decision.status==='expired' || Date.now()>=Date.parse(record.expiresAt)) outcome='expired';
      else if (decision.status==='denied') outcome='denied';
      else {
        if (decision.status!=='approved') throw new Error('Invalid approval decision');
        verifyBaseline();
        const changedEndpoints=destinationGuard && (!guardStillMatches(guard,action.path) ||
          !guardStillMatches(destinationGuard,action.destination));
        if (changedEndpoints || identity(target)!==targetIdentity || hash(encode(workspaceSnapshot()))!==record.workspaceHash) outcome='stale';
        else if (stopRequested(signal)) outcome='cancelled';
        else {
          try { consumeApproval(directory,record.approvalId,{workspaceHash:record.workspaceHash,requestHash:fingerprint}); }
          catch(error) {
            if(error.code==='APPROVAL_CANCELLED') outcome='cancelled';
            else if(error.code==='APPROVAL_EXPIRED') outcome='expired';
            else throw error;
          }
          if(stopRequested(signal) && !outcome) outcome='cancelled';
        }
      }
      audit('action.approval_decided', { actionId, approvalId:record.approvalId, outcome:outcome??'approved' });
      if (outcome) {
        const result=deny(actionId,fingerprint,policy,outcome);
        finishApproval(directory,record.approvalId,outcome);
        return result;
      }
      const result=destinationGuard?moveAction(actionId,action,fingerprint,policy,before,record,guard,destinationGuard):
        applyAction(actionId,action,fingerprint,policy,before,{...record,targetIdentity,guard});
      finishApproval(directory,record.approvalId,'executed');
      clearAction(directory);
      return result;
    } catch(error) {
      markFailed(actionId,error,before,action.operation);
      if(approval) {
        try { finishApproval(directory,approval.approvalId,'failed'); }
        catch { /* Preserve the error that blocked the action. */ }
      }
      throw error;
    }
  }

  return {
    id, source, directory, workspace, baselinePath, auditPath, policyVersion, scope, scopePlanId:selection?.planId,
    get status() { return waiting ? 'awaiting-approval' : status; },
    execute,
    async executeAsync(actionId, action, {signal}={}) {
      if (status !== 'ready') throw new Error('Session is not ready');
      const captured=structuredClone(action), fingerprint=hash(encode(captured));
      const prior=priorResult(actionId,fingerprint);
      if (prior) return prior;
      if (waiting) {
        if (waiting.actionId!==actionId) throw new Error('Another action is awaiting approval');
        if (waiting.fingerprint!==fingerprint) throw new Error('Changed action replay');
        return waiting.promise;
      }
      if (stopRequested(signal)) return {status:'denied',reason:'cancelled'};
      const rule=livePolicyRule(captured);
      if (!rule.startsWith('approval.')) return execute(actionId,captured);
      const promise=approveThenApply(actionId,captured,fingerprint,{version:policyVersion,rule},signal);
      waiting={actionId,fingerprint,promise};
      try { return await promise; }
      finally { waiting=undefined; }
    },
    restore() {
      if (waiting || status === 'recovering' || status === 'restored') throw new Error('Invalid recovery state');
      status = 'recovering';
      try {
        restoreSavedSession(directory);
        status = 'restored';
      } catch (error) { status = 'recovery_failed'; throw error; }
    }
  };
}

function recoveryScope(start) {
  if(start.policyVersion!=='file-policy/3') return null;
  const scope=normalizeScope(start.scope);
  if(hash(encode(scope))!==start.scopeHash || !/^\d+\/\d+$/.test(start.workspaceId)) {
    throw new Error('Scope checkpoint integrity failure');
  }
  return scope;
}

function captureRecoveryWorkspace(workspace,scope,rootIdentity) {
  const identities=new Map(),scaffolds=new Set();
  let excluded=0;
  const entries=snapshot(workspace,false,{rootIdentity,
    captureIdentity:(name,identity)=>identities.set(name,identity),
    select:name=>{
      if(scopeRule(name,scope)!=='excluded') return true;
      excluded++;
      for(let end=name.lastIndexOf('/');end>0;end=name.lastIndexOf('/',end-1)) scaffolds.add(name.slice(0,end));
      return false;
    }
  });
  return {entries,identities,scaffolds,excluded};
}

function scopedRecoveryPlan(directory,workspace,scope,rootIdentity,text) {
  const baseline=parseBaselineEntries(directory,text),next=new Map();
  const baselineSerialized=encode(baseline);
  if(!Array.isArray(baseline)) throw new Error('Invalid scoped baseline');
  for(const entry of baseline) {
    if(!safeRelativePath(entry?.path) || scopeRule(entry.path,scope)==='excluded' || next.has(entry.path) ||
        (entry.type!=='directory' && (entry.type!=='file' || typeof entry.content!=='string'))) {
      throw new Error('Invalid scoped baseline entry');
    }
    next.set(entry.path,entry);
  }
  const before=captureRecoveryWorkspace(workspace,scope,rootIdentity);
  const previous=new Map(before.entries.map(entry=>[entry.path,entry]));
  const folded=new Map(baseline.map(entry=>[entry.path.toLowerCase(),entry.path]));
  for(const {path:name,type} of before.entries) {
    if(type!=='directory' || !before.scaffolds.has(name)) continue;
    const baselineName=process.platform==='win32'?folded.get(name.toLowerCase()):name;
    if(baselineName && next.has(baselineName) && (baselineName!==name || next.get(baselineName).type==='file')) {
      throw new Error('Checkpoint path conflicts with a directory holding an excluded path: '+name);
    }
  }
  const removed=before.entries.filter(entry=>next.get(entry.path)?.type!==entry.type &&
    !(entry.type==='directory' && before.scaffolds.has(entry.path))).reverse();
  const written=baseline.filter(entry=>{
    const old=previous.get(entry.path);
    return old?.type!==entry.type || old.content!==entry.content;
  });
  if(removed.some(entry=>entry.type==='directory') || written.some(entry=>entry.type==='directory')) requireHelper('5');
  if(removed.some(entry=>entry.type==='file') || written.some(entry=>entry.type==='file')) requireHelper('3');
  function guard(name) {
    const parts=name.split('/');
    const parentIdentities=parts.slice(0,-1).map((_,index)=>before.identities.get(parts.slice(0,index+1).join('/')));
    if(parentIdentities.some(identity=>!identity)) throw new Error('Missing recovery parent identity: '+name);
    return {root:workspace,rootIdentity,parentIdentities,file:path.join(workspace,name),identity:before.identities.get(name)??null};
  }
  function write(entry,remove) {
    const expected=guard(entry.path);
    if(entry.type==='directory') {
      const identity=restoreWorkspaceDirectory(directory,expected);
      if(!remove) before.identities.set(entry.path,identity);
    } else {
      const old=expected.identity!==null?previous.get(entry.path):null;
      const oldHash=old?hash(Buffer.from(old.content,'base64')):null;
      const content=remove?null:Buffer.from(entry.content,'base64');
      restoreReviewed(expected.file,expected.identity,oldHash,content,directory,'3',expected,{workspace:true});
    }
    if(remove) before.identities.delete(entry.path);
  }
  return {entries:before.entries,replay(){
    for(const entry of removed) write(entry,true);
    for(const entry of written) write(entry,false);
    const actual=captureRecoveryWorkspace(workspace,scope,rootIdentity);
    const managed=actual.entries.filter(entry=>entry.type!=='directory' || next.has(entry.path) || !actual.scaffolds.has(entry.path));
    if(encode(managed)!==baselineSerialized) throw new Error('Scoped recovery verification failed');
    return {preservedExcludedPaths:actual.excluded};
  }};
}

function restore(directory, auditState) {
  const {start,tail}=auditState;
  const journalPath = path.join(directory, 'recovery.json');
  retireWriteTicket(directory,{workspace:true});
  const text = fs.readFileSync(path.join(directory, 'baseline.json'), 'utf8');
  if (hash(text) !== start.baselineHash) throw new Error('Baseline integrity failure');
  const workspace = path.join(directory, 'workspace');
  const scope=recoveryScope(start);
  const scoped=scope?scopedRecoveryPlan(directory,workspace,scope,start.workspaceId,text):null;
  const current=scoped?.entries??snapshot(workspace);
  const rescue = `rescue-${randomUUID()}.json`;
  const rescueText = encode(current);
  fs.writeFileSync(path.join(directory, rescue), rescueText, { flag: 'wx', flush: true });
  if (fs.readFileSync(path.join(directory, rescue), 'utf8') !== rescueText) throw new Error('Rescue integrity failure');
  const journal = { version: scope?3:2, id: start.sessionId, baselineHash: start.baselineHash,
    ...(scope && {scopeHash:start.scopeHash,workspaceId:start.workspaceId}),
    rescue, rescueHash: hash(rescueText), ...(tail && {auditTail:'audit-tail-'+hash(tail)+'.bin'}) };
  const temporary = journalPath + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary,encode(journal),{flag:'wx',flush:true});
    fs.renameSync(temporary,journalPath);
  } finally { fs.rmSync(temporary,{force:true}); }
  finishRecovery(directory,journal,auditState,scoped?.replay??(()=>replayWorkspace(directory,workspace,current,text)),false);
}

export function restoreSavedSession(directory) {
  directory = fs.realpathSync(directory);
  return withIdleWorkspace(directory, () => {
    if (fs.existsSync(path.join(directory, 'recovery.json'))) return resumeWorkspaceRecovery(directory);
    restore(directory,readSessionAudit(directory));
  });
}

function finishRecovery(directory,journal,{events,tail},replay,resumed) {
  const intent=pendingAction(directory);
  const tails=new Set(journal.auditTail?[journal.auditTail]:[]);
  if(tail) tails.add(path.basename(repairAuditTail(directory,tail).quarantinePath));
  let sequence=events.at(-1).sequence;
  appendAudit(directory,journal.id,++sequence,'recovery.started',{
    ...(resumed && {resumed:true}), ...(tails.size && {auditTails:[...tails]})
  });
  const result=replay();
  const closedApprovals=closeUnfinishedApprovals(directory);
  appendAudit(directory,journal.id,++sequence,'recovery.verified',{
    baselineHash:journal.baselineHash, ...result, ...(resumed && {resumed:true}),
    ...(intent && {uncertainActionId:intent.actionId}), ...(closedApprovals.length && {closedApprovals})
  });
  clearAction(directory);
  fs.unlinkSync(path.join(directory,'recovery.json'));
}

function replayWorkspace(directory, workspace, current, text) {
  const entries = parseBaselineEntries(directory, text);
  const expectedContentHash = hash(encode(entries));
  if (hash(encode(current)) === expectedContentHash) return;
  for (const entry of entries) {
    if (!['file', 'directory'].includes(entry.type) ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
      throw new Error('Invalid baseline entry');
    }
  }
  for (const item of [...current].reverse()) {
    const target = path.join(workspace, item.path);
    if (item.type === 'file') fs.unlinkSync(target);
    else fs.rmdirSync(target);
  }
  materialize(workspace, entries);
  if (hash(encode(snapshot(workspace))) !== expectedContentHash) throw new Error('Recovery verification failed');
}

// Offline maintenance entry point for a trusted session after its owner exits.
export function resumeRecovery(directory) {
  directory = fs.realpathSync(directory);
  return withIdleWorkspace(directory, () => resumeWorkspaceRecovery(directory));
}

function resumeWorkspaceRecovery(directory) {
  const journalPath = path.join(directory, 'recovery.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  if (![1,2,3].includes(journal.version) || journal.id !== path.basename(directory) ||
      !/^rescue-[a-f0-9-]{36}\.json$/.test(journal.rescue) ||
      (journal.version===1 && (!Number.isSafeInteger(journal.owner) || journal.owner<=0)) ||
      (journal.auditTail!==undefined && !/^audit-tail-[a-f0-9]{64}\.bin$/.test(journal.auditTail))) {
    throw new Error('Invalid recovery journal');
  }
  if(journal.version===1 && journal.owner!==process.pid) {
    try {
      process.kill(journal.owner,0);
      throw new Error('Recovery owner is still running');
    } catch(error) { if(error.code!=='ESRCH') throw error; }
  }
  retireWriteTicket(directory,{workspace:true});
  const auditState=readSessionAudit(directory), {start}=auditState;
  const text = fs.readFileSync(path.join(directory, 'baseline.json'), 'utf8');
  const rescue=fs.readFileSync(path.join(directory,journal.rescue));
  if (start.baselineHash !== journal.baselineHash || hash(text) !== journal.baselineHash ||
      hash(rescue) !== journal.rescueHash) {
    throw new Error('Recovery integrity failure');
  }
  const scope=recoveryScope(start),workspace=path.join(directory,'workspace');
  if(journal.version===3 && (!scope || journal.scopeHash!==start.scopeHash || journal.workspaceId!==start.workspaceId)) {
    throw new Error('Recovery scope integrity failure');
  }
  if(scope && journal.version<3) {
    const entries=JSON.parse(rescue);
    if(!Array.isArray(entries) || entries.some(entry=>scopeRule(entry?.path,scope)==='excluded')) {
      throw new Error('Earlier recovery captured excluded paths. Preserve the rescue file for manual inspection before restoring.');
    }
  }
  const scoped=scope?scopedRecoveryPlan(directory,workspace,scope,start.workspaceId,text):null;
  const current=scoped?null:snapshot(workspace);
  const replay=scoped?.replay??(()=>replayWorkspace(directory,workspace,current,text));
  finishRecovery(directory,journal,auditState,replay,true);
}

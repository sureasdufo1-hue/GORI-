import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {requestForDisplay,requestSummary} from './audit.mjs';

const approvalIdPattern=/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const approvalError=(message,code)=>Object.assign(new Error(message),{code});
const outcomes=['executed','denied','cancelled','stale','failed','expired'];

function checkId(approvalId) {
  if(typeof approvalId!=='string' || !approvalIdPattern.test(approvalId)) throw new Error('Invalid approval ID');
}

function locked(directory,action) {
  directory=fs.realpathSync(directory);
  const start=JSON.parse(fs.readFileSync(path.join(directory,'audit.jsonl'),'utf8').split('\n')[0]);
  if(start.type!=='session.started' || start.sessionId!==path.basename(directory)) throw new Error('Invalid session binding');
  // SQLite's Windows journal can exceed the legacy path limit even when the lock file fits.
  const db=new DatabaseSync(path.toNamespacedPath(path.join(directory,'approval-lock.sqlite')));
  try {
    db.exec('PRAGMA busy_timeout=1000');
    db.exec('BEGIN EXCLUSIVE');
    const root=path.join(directory,'approvals');
    fs.mkdirSync(root,{recursive:true});
    if(fs.lstatSync(root).isSymbolicLink()) throw new Error('Unsupported approval storage link');
    return action({directory,root,sessionId:start.sessionId});
  } finally { db.close(); }
}

function publish(file,value) {
  const temporary=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temporary,JSON.stringify(value),{flag:'wx',flush:true});
    fs.linkSync(temporary,file);
  } finally { fs.rmSync(temporary,{force:true}); }
}

function safeRequest(request) {
  if(!request || typeof request.operation!=='string' || typeof request.path!=='string' ||
      request.path.length>1024 || request.operation.length>48) throw new Error('Invalid approval request summary');
  const result={tool:request.operation==='rename'?'controlled_rename':'controlled_file',operation:request.operation,path:request.path};
  if(request.operation==='rename') {
    if(typeof request.destination!=='string' || !request.destination || request.destination.length>1024) {
      throw new Error('Invalid rename destination in approval request');
    }
    result.destination=request.destination;
  }
  if(Number.isSafeInteger(request.bytes) && request.bytes>=0) result.bytes=request.bytes;
  if(typeof request.sha256==='string' && /^[a-f0-9]{64}$/.test(request.sha256)) result.sha256=request.sha256;
  if(typeof request.preview==='string') {
    result.preview=requestSummary({operation:'write',path:request.path,content:request.preview}).preview;
    result.truncated=request.truncated===true || request.preview.length>160;
  }
  return result;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file,'utf8')); }
function exists(file) { return fs.existsSync(file); }

function inspect(context,approvalId) {
  checkId(approvalId);
  const folder=path.join(context.root,approvalId);
  if(!exists(folder) || fs.lstatSync(folder).isSymbolicLink()) throw new Error('Unknown approval ID');
  const record=readJson(path.join(folder,'request.json'));
  if(record.sessionId!==context.sessionId || record.approvalId!==approvalId) throw new Error('Invalid approval request binding');
  const decisionFile=path.join(folder,'decision.json'),resultFile=path.join(folder,'result.json');
  const decision=exists(decisionFile)?readJson(decisionFile):null;
  const result=exists(resultFile)?readJson(resultFile):null;
  const consumptionFile=path.join(folder,'consumption.json');
  const consumption=exists(consumptionFile)?readJson(consumptionFile):null;
  for(const item of [decision,result,consumption]) {
    if(item && (item.approvalId!==approvalId || item.sessionId!==context.sessionId)) throw new Error('Invalid approval decision binding');
  }
  let status='pending';
  if(result) status=result.outcome;
  else if(consumption) status='consumed';
  else if(Date.parse(record.expiresAt)<=Date.now()) status='expired';
  else if(decision) status=decision.choice==='approve'?'approved':'denied';
  return {...record,status,decision:decision?.choice??null,decidedAt:decision?.decidedAt??null,
    consumedAt:consumption?.consumedAt??null,finishedAt:result?.finishedAt??null,outcome:result?.outcome??null,
    ...(result?.closedByRecovery===true && {closedByRecovery:true})};
}

export function requestApproval(directory,record) {
  return locked(directory,context=>{
    checkId(record?.approvalId);
    if(record.sessionId!==context.sessionId || typeof record.actionId!=='string' || !record.actionId ||
       record.actionId.length>256 || !/^[a-f0-9]{64}$/.test(record.workspaceHash??'') ||
       typeof record.expiresAt!=='string' || !Number.isFinite(Date.parse(record.expiresAt))) throw new Error('Invalid approval request binding');
    const prepared={sessionId:record.sessionId,actionId:record.actionId,approvalId:record.approvalId,
      request:safeRequest(record.request),workspaceHash:record.workspaceHash,expiresAt:record.expiresAt};
    for(const name of ['requestHash','targetSha256']) {
      if(Object.hasOwn(record,name)) {
        if(record[name]!==null && (typeof record[name]!=='string' || !/^[a-f0-9]{64}$/.test(record[name]))) throw new Error('Invalid '+name);
        prepared[name]=record[name];
      }
    }
    if(Object.hasOwn(record,'targetBytes')) {
      if(record.targetBytes!==null && (!Number.isSafeInteger(record.targetBytes) || record.targetBytes<0)) throw new Error('Invalid targetBytes');
      prepared.targetBytes=record.targetBytes;
    }
    const target=path.join(context.root,record.approvalId),requestFile=path.join(target,'request.json');
    if(exists(requestFile)) {
      if(JSON.stringify(readJson(requestFile))!==JSON.stringify(prepared)) throw new Error('Approval ID is already bound to a different request');
      return inspect(context,record.approvalId);
    }
    for(const name of fs.readdirSync(context.root).filter(name=>approvalIdPattern.test(name))) {
      if(!exists(path.join(context.root,name,'request.json'))) continue;
      if(!inspect(context,name).finishedAt) throw new Error('Another approval request is still pending');
    }
    const staged=fs.mkdtempSync(path.toNamespacedPath(path.join(context.root,'.request-')));
    try {
      publish(path.join(staged,'request.json'),prepared);
      fs.renameSync(staged,target);
    } finally {
      if(exists(staged)) {
        fs.rmSync(path.join(staged,'request.json'),{force:true});
        fs.rmdirSync(staged);
      }
    }
    return inspect(context,record.approvalId);
  });
}

export function readDecision(directory,approvalId) {
  return locked(directory,context=>inspect(context,approvalId));
}

export function listApprovals(directory) {
  return locked(directory,context=>({sessionId:context.sessionId,approvals:fs.readdirSync(context.root)
    .filter(name=>approvalIdPattern.test(name) && exists(path.join(context.root,name,'request.json'))).map(name=>inspect(context,name))}));
}

export function approvalForDisplay(record) {
  return {...record,request:requestForDisplay(record.request)};
}

export function listApprovalsForDisplay(directory) {
  const {sessionId,approvals}=listApprovals(directory);
  return {sessionId,approvals:approvals.map(approvalForDisplay)};
}

export function decideApproval(directory,approvalId,choice) {
  if(!['approve','deny'].includes(choice)) throw new Error('Expected approve or deny decision');
  return locked(directory,context=>{
    const record=inspect(context,approvalId);
    if(record.finishedAt || record.consumedAt) throw new Error('Approval request is already finished or consumed');
    if(record.decision) {
      if(record.decision!==choice) throw new Error('Approval request already has an irrevocable decision');
      return record;
    }
    if(record.status==='expired') throw approvalError('Approval request expired','APPROVAL_EXPIRED');
    if(exists(path.join(context.directory,'stop-request.json'))) throw approvalError('Session stop requested; approval unavailable','APPROVAL_CANCELLED');
    publish(path.join(context.root,approvalId,'decision.json'),{sessionId:context.sessionId,approvalId,
      choice,decidedAt:new Date().toISOString()});
    return inspect(context,approvalId);
  });
}

export function consumeApproval(directory,approvalId,{workspaceHash,requestHash}) {
  return locked(directory,context=>{
    const record=inspect(context,approvalId);
    if(record.finishedAt || record.consumedAt) throw approvalError('Approval request already finished or consumed','APPROVAL_CONSUMED');
    if(record.workspaceHash!==workspaceHash || record.requestHash!==requestHash ||
       !/^[a-f0-9]{64}$/.test(workspaceHash??'') || !/^[a-f0-9]{64}$/.test(requestHash??'')) {
      throw approvalError('Approval request or workspace state changed','APPROVAL_STALE');
    }
    if(record.status==='expired') throw approvalError('Approval request expired','APPROVAL_EXPIRED');
    if(record.status!=='approved') throw approvalError('Approval request has not been approved','APPROVAL_REQUIRED');
    if(exists(path.join(context.directory,'stop-request.json'))) throw approvalError('Session stop requested','APPROVAL_CANCELLED');
    publish(path.join(context.root,approvalId,'consumption.json'),{sessionId:context.sessionId,approvalId,
      workspaceHash,requestHash,consumedAt:new Date().toISOString()});
    return inspect(context,approvalId);
  });
}

export function finishApproval(directory,approvalId,outcome) {
  if(!outcomes.includes(outcome)) throw new Error('Invalid approval outcome');
  return locked(directory,context=>{
    const record=inspect(context,approvalId);
    if(record.finishedAt) {
      if(record.status!==outcome) throw new Error('Approval request is already terminal');
      return record;
    }
    if(outcome==='executed' && !record.consumedAt) throw new Error('Only a consumed approved request can execute');
    publishOutcome(context,approvalId,outcome);
    return inspect(context,approvalId);
  });
}

function publishOutcome(context,approvalId,outcome,details={}) {
  publish(path.join(context.root,approvalId,'result.json'),{sessionId:context.sessionId,approvalId,
    outcome,finishedAt:new Date().toISOString(),...details});
}

export function closeUnfinishedApprovals(directory) {
  if(!exists(path.join(directory,'approvals'))) return [];
  return locked(directory,context=>{
    const closed=[];
    for(const approvalId of fs.readdirSync(context.root).filter(name=>approvalIdPattern.test(name))) {
      if(!exists(path.join(context.root,approvalId,'request.json'))) continue;
      const record=inspect(context,approvalId);
      if(record.finishedAt && !record.closedByRecovery) continue;
      const outcome=record.outcome??(record.consumedAt?'failed':'cancelled');
      if(!record.finishedAt) publishOutcome(context,approvalId,outcome,{closedByRecovery:true});
      closed.push({approvalId,actionId:record.actionId,outcome});
    }
    return closed;
  });
}

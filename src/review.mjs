import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { withIdleWorkspace } from './run-lock.mjs';
import { readSessionAudit } from './audit-log.mjs';
import { requireCompleteAudit } from './action-intent.mjs';
import { normalizeScope, scopeRule } from './scope.mjs';
import { policyRule } from './audit.mjs';
import { scopedWorkspaceSnapshot, snapshot } from './session.mjs';
import { parseBaselineEntries } from './snapshot-store.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const diffArgs = ['diff','--binary','--full-index','--no-color','--no-ext-diff','--no-textconv','--no-renames'];
const ref = 'refs/heads/session';
const fullGitId = value => typeof value==='string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const sha256Id = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const signature = entries => hash(JSON.stringify(entries));
function files(entries) {
  return new Map(entries.filter(e=>e.type==='file').map(e=>[e.path,hash(Buffer.from(e.content,'base64'))]));
}

function applyAuditedMove(expected,request,approvedMove,event,scope) {
  const {changes,move}=event;
  if(!scope || policyRule(request,'file-policy/3',scope)!=='approval.workspace-rename' || changes.length!==2 ||
      !move || move.from!==request.path || move.to!==request.destination || !/^[a-f0-9]{64}$/.test(move.sha256) ||
      approvedMove?.from!==move.from || approvedMove?.to!==move.to || approvedMove?.sha256!==move.sha256) {
    throw new Error('Missing approved file move evidence');
  }
  const removed=changes.find(change=>change.path.toLowerCase()===move.from.toLowerCase());
  const added=changes.find(change=>change.path.toLowerCase()===move.to.toLowerCase());
  if(removed?.kind!=='deleted' || removed.after!==null || removed.before?.sha256!==move.sha256 ||
      expected.get(removed.path)!==move.sha256 || added?.kind!=='added' || added.before!==null ||
      added.after?.sha256!==move.sha256 || expected.has(added.path)) {
    throw new Error('File move does not match the audited request');
  }
  expected.delete(removed.path);
  expected.set(added.path,move.sha256);
}

function inspect(directory) {
  const baselineText = fs.readFileSync(path.join(directory,'baseline.json'));
  const {start,events:history,tail}=readSessionAudit(directory);
  requireCompleteAudit(directory,tail);
  if (start.baselineHash !== hash(baselineText)) throw new Error('Invalid session baseline');
  const scope=start.policyVersion==='file-policy/3'?normalizeScope(start.scope):null;
  if(scope && hash(JSON.stringify(scope))!==start.scopeHash) throw new Error('Scope checkpoint integrity failure');
  const baseline = parseBaselineEntries(directory, baselineText);
  const expected = files(baseline);
  const pending = new Map();
  for (const event of history.slice(1)) {
    if (event.sessionId !== start.sessionId) throw new Error('Invalid session audit');
    if (event.type.startsWith('recovery.') || event.type === 'action.failed') throw new Error('Recovery or failed action requires a new session');
    if (event.type === 'action.requested') pending.set(event.actionId,{request:event.request});
    if (event.type === 'action.denied') pending.delete(event.actionId);
    if (event.type === 'action.approval_required') {
      const item = pending.get(event.actionId);
      if (!item || item.approvalId) throw new Error('Invalid approval request history');
      item.approvalId = event.approvalId;
      item.approvalMove=event.move;
    }
    if (event.type === 'action.approval_decided') {
      const item = pending.get(event.actionId);
      if (!item?.approvalId || item.approvalId !== event.approvalId) throw new Error('Invalid approval decision history');
      item.approval = event.outcome;
    }
    if (event.type === 'action.allowed') {
      const item = pending.get(event.actionId);
      if (!item) throw new Error('Missing tool request');
      if(item.request?.operation==='rename' && (item.approval!=='approved' || item.approvalId!==event.approvalId ||
          event.policy?.version!==start.policyVersion || event.policy?.rule!=='approval.workspace-rename')) {
        throw new Error('Missing approval evidence for file move');
      }
      if (['file-policy/2','file-policy/3'].includes(start.policyVersion) && item.request?.operation === 'delete' &&
          (item.approval !== 'approved' || item.approvalId !== event.approvalId)) {
        throw new Error('Missing approval evidence for deletion');
      }
      item.allowed = true;
    }
    if (event.type !== 'action.executed') continue;
    const item = pending.get(event.actionId);
    const rename=item?.request?.operation==='rename';
    if (!item?.allowed || item.request?.tool !== (rename?'controlled_rename':'controlled_file') ||
        !Array.isArray(event.changes)) throw new Error('Missing file-level audit evidence');
    if(rename) {
      applyAuditedMove(expected,item.request,item.approvalMove,event,scope);
      pending.delete(event.actionId);
      continue;
    }
    for (const change of event.changes) {
      if(scope && scopeRule(change.path,scope)!=='editable') throw new Error('Change is outside editable scope');
      if (change.path.toLowerCase() !== item.request.path.toLowerCase() ||
          expected.get(change.path) !== change.before?.sha256 ||
          (item.request.operation === 'write'
            ? change.after?.sha256 !== item.request.sha256
            : item.request.operation === 'patch'
              ? (!sha256Id(event.patchResultSha256) || change.after?.sha256 !== event.patchResultSha256)
              : change.after !== null)) {
        throw new Error('File change does not match the audited request');
      }
      if (change.after) expected.set(change.path,change.after.sha256);
      else expected.delete(change.path);
    }
    pending.delete(event.actionId);
  }
  if (pending.size) throw new Error('Unfinished tool request');
  const workspace=path.join(directory,'workspace');
  const current = scope?scopedWorkspaceSnapshot(workspace,scope,start.workspaceId):snapshot(workspace);
  const actual = files(current);
  if (actual.size !== expected.size || [...expected].some(([name,digest])=>actual.get(name)!==digest)) throw new Error('Workspace contains unaudited changes; commit blocked');
  return {baseline,current,history,id:start.sessionId,workspaceSha256:signature(current),
    generation:hash(JSON.stringify(history.filter(e=>e.type.startsWith('action.'))))};
}

const defaultChecks=()=>({status:'not-run',files:[],projectTests:{status:'not-run'}});
const checkIdentity=(sessionId,sequence,report)=>hash(JSON.stringify([sessionId,sequence,report]));

function checksFor(state) {
  const latest=state.history.findLast(event=>event.type==='session.checked');
  if(!latest) return defaultChecks();
  const {checkId,...report}=latest.checks??{};
  if(checkIdentity(state.id,latest.sequence,report)!==checkId ||
      !['passed','failed','not-run','unavailable'].includes(report.status) || !Array.isArray(report.files) ||
      !['passed','failed','not-run','unavailable'].includes(report.projectTests?.status)) {
    throw new Error('Invalid session check evidence');
  }
  if(report.auditGeneration!==state.generation || report.workspaceSha256!==state.workspaceSha256) {
    return {...defaultChecks(),stale:true};
  }
  return latest.checks;
}

export function currentSessionChecks(directory,events) {
  if(!events.some(event=>event.type==='session.checked')) return defaultChecks();
  try {
    if(fs.existsSync(path.join(directory,'recovery.json'))) throw new Error('Workspace recovery is pending');
    return checksFor(inspect(directory));
  } catch {
    return {...defaultChecks(),status:'unavailable',reason:'workspace-unverified'};
  }
}

function recordSessionChecks(directory, produce) {
  directory=fs.realpathSync(directory);
  return withIdleWorkspace(directory,async()=>{
    if(fs.existsSync(path.join(directory,'recovery.json'))) throw new Error('Workspace recovery is pending');
    if(fs.existsSync(path.join(directory,'commit-audit.json')) ||
        (fs.existsSync(path.join(directory,'review.git','HEAD')) &&
         repository(directory).git(['for-each-ref','--format=%(objectname)',ref]).length)) {
      throw new Error('Session already has an accepted commit');
    }
    const state=inspect(directory);
    const result=await produce(state,checksFor(state),directory);
    const final=inspect(directory);
    if(final.workspaceSha256!==state.workspaceSha256 || final.generation!==state.generation) {
      throw new Error('Session changed during checks; review the current changes');
    }
    const report={...result,
      workspaceSha256:state.workspaceSha256,auditGeneration:state.generation,nodeVersion:process.versions.node};
    const sequence=final.history.at(-1).sequence+1;
    const checks={checkId:checkIdentity(state.id,sequence,report),...report};
    const event={sequence,sessionId:state.id,at:new Date().toISOString(),type:'session.checked',checks};
    fs.appendFileSync(path.join(directory,'audit.jsonl'),JSON.stringify(event)+'\n',{flush:true});
    return checks;
  });
}

export function checkSession(directory) {
  return recordSessionChecks(directory,async(state,previous)=>{
    const {runStaticChecks}=await import('./static-checks.mjs');
    const result=await runStaticChecks(state.baseline,state.current);
    const actionIds=new Map();
    for(const event of state.history) {
      if(event.type!=='action.executed') continue;
      for(const change of event.changes) {
        if(!actionIds.has(change.path)) actionIds.set(change.path,new Set());
        actionIds.get(change.path).add(event.actionId);
      }
    }
    return {...result,files:result.files.map(file=>({...file,actionIds:[...(actionIds.get(file.path)??[])]})),
      projectTests:previous.projectTests};
  });
}

export function testSession(directory,requestedPath) {
  return recordSessionChecks(directory,async(state,previous,sessionDirectory)=>{
    const {testProjectSnapshot}=await import('./project-tests.mjs');
    const result=await testProjectSnapshot(sessionDirectory,state.current,requestedPath);
    const actionIds=[...new Set(state.history.filter(event=>event.type==='action.executed' && event.changes.length).map(event=>event.actionId))];
    const {actionIds:priorActionIds,results:priorResults,...priorResult}=previous.projectTests;
    const old=priorResults??(priorResult.path?[priorResult]:[]);
    const priorFailure=old.find(item=>item.path===result.path && item.status==='failed');
    const keptFailure=result.status==='unavailable' && priorFailure;
    const results=[...old.filter(item=>item.path!==result.path),keptFailure||result];
    const status=results.some(item=>item.status==='failed')?'failed':results.some(item=>item.status==='unavailable')?'unavailable':'passed';
    const projectTests={...result,status,actionIds,...(status!==result.status&&{attemptStatus:result.status}),
      ...((results.length>1||keptFailure)&&{results})};
    return {status:previous.status,files:previous.files,projectTests,
      ...(previous.checkerVersion&&{checkerVersion:previous.checkerVersion})};
  });
}

function objectIds(output, count) {
  const ids=output.toString().trim().split(/\r?\n/);
  if(ids.length!==count || ids.some(id=>!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(id))) {
    throw new Error('Unexpected Git object IDs');
  }
  return ids;
}

function writeBlobs(git, blobs) {
  if(!blobs.size) return;
  const input=[];
  const newline=Buffer.from('\n');
  for(const [content,blob] of blobs) {
    const bytes=Buffer.from(content,'base64');
    input.push(Buffer.from(`blob\nmark :${blob.mark}\ndata ${bytes.length}\n`),bytes,newline);
  }
  for(const blob of blobs.values()) input.push(Buffer.from(`get-mark :${blob.mark}\n`));
  input.push(Buffer.from('done\n'));
  // Only blob commands are emitted. File bytes are length-delimited and no ref is created.
  const ids=objectIds(git(['fast-import','--quiet','--done'],Buffer.concat(input)),blobs.size);
  for(const blob of blobs.values()) blob.oid=ids[blob.mark-1];
}

function writeTrees(git, snapshots) {
  const blobs=new Map();
  const levels=[];
  function directory(depth) {
    const node={entries:new Map(),kind:'040000 tree'};
    (levels[depth]??=[]).push(node);
    return node;
  }
  const roots=snapshots.map(snapshot=>{
    const root=directory(0);
    for(const item of snapshot.filter(entry=>entry.type==='file')) {
      const parts=item.path.split('/');
      if(parts.some(part=>!part || part==='.' || part==='..' || part.toLowerCase()==='.git')) throw new Error('Unsupported Git path');
      let parent=root;
      for(const [depth,part] of parts.slice(0,-1).entries()) {
        if(!parent.entries.has(part)) parent.entries.set(part,directory(depth+1));
        parent=parent.entries.get(part);
      }
      if(!blobs.has(item.content)) blobs.set(item.content,{kind:'100644 blob',mark:blobs.size+1});
      parent.entries.set(parts.at(-1),blobs.get(item.content));
    }
    return root;
  });
  writeBlobs(git,blobs);
  // Child tree IDs must exist first. One NUL-only record ends each tree in the batch.
  for(const nodes of levels.reverse()) {
    const records=[];
    for(const node of nodes) {
      for(const [name,entry] of node.entries) records.push(`${entry.kind} ${entry.oid}\t${name}\0`);
      records.push('\0');
    }
    const ids=objectIds(git(['mktree','-z','--batch'],Buffer.from(records.join(''))),nodes.length);
    for(const [index,node] of nodes.entries()) node.oid=ids[index];
  }
  return roots.map(root=>root.oid);
}

// Build Git trees directly from captured bytes. The source worktree and its index never enter Git commands.
export function repository(directory,{initialize=true}={}) {
  const repo = path.join(directory,'review.git');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
    GIT_AUTHOR_NAME:'HookAI',GIT_AUTHOR_EMAIL:'session@localhost',GIT_COMMITTER_NAME:'HookAI',GIT_COMMITTER_EMAIL:'session@localhost'});
  if(!initialize) env.GIT_OPTIONAL_LOCKS='0';
  const run = (args,input,extra={})=>execFileSync('git',args,{cwd:directory,env:{...env,...extra},input,maxBuffer:48*1024*1024,windowsHide:true});
  if(!initialize && (!fs.lstatSync(repo,{throwIfNoEntry:false})?.isDirectory() ||
      fs.realpathSync.native(repo)!==repo || !fs.existsSync(path.join(repo,'HEAD')))) {
    throw new Error('Accepted commit repository is missing or unsupported');
  }
  if(initialize && !fs.existsSync(path.join(repo,'HEAD'))) run(['init','--quiet','--bare','--initial-branch=session','--template=',repo]);
  const git=(args,input,extra)=>run(['--git-dir='+repo,...args],input,extra);
  return {git,tree:entries=>writeTrees(git,[entries])[0],trees:(...snapshots)=>writeTrees(git,snapshots)};
}

function nulFields(bytes) {
  if(!bytes.length) return [];
  if(bytes.at(-1)!==0) throw new Error('Incomplete Git file metadata');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,-1)).split('\0');
}

function reviewFiles(git,base,result) {
  const fields=nulFields(git(['diff','--name-status','-z','--no-renames','--no-ext-diff','--no-textconv',base,result,'--']));
  const kinds={A:'added',M:'modified',D:'deleted'};
  const files=[];
  for(let index=0;index<fields.length;index+=2) {
    const status=fields[index],file=fields[index+1];
    if(!Object.hasOwn(kinds,status) || !file) throw new Error('Unsupported Git change metadata');
    files.push({path:file,kind:kinds[status]});
  }
  return files;
}

function readCommitEvidence(directory,name,sizeLimit) {
  const file=path.join(directory,name);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat?.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>sizeLimit) {
    throw new Error('Missing or unsupported accepted commit evidence');
  }
  return fs.readFileSync(file);
}

function matchesBaseline(git,parent,entries) {
  const algorithm=parent.length===40?'sha1':'sha256';
  const blobs=new Map(),trees=new Set();
  for(const entry of entries) {
    if(entry.type!=='file') continue;
    const bytes=Buffer.from(entry.content,'base64');
    blobs.set(entry.path,createHash(algorithm).update('blob '+bytes.length+'\0').update(bytes).digest('hex'));
    for(let slash=entry.path.indexOf('/');slash!==-1;slash=entry.path.indexOf('/',slash+1)) {
      trees.add(entry.path.slice(0,slash));
    }
  }
  for(const entry of nulFields(git(['ls-tree','-r','-t','-z','--full-tree',parent,'--']))) {
    const separator=entry.indexOf('\t');
    if(separator===-1) return false;
    const [mode,type,oid]=entry.slice(0,separator).split(' ');
    const name=entry.slice(separator+1);
    if(mode==='040000' && type==='tree' && trees.delete(name)) continue;
    if(mode!=='100644' || type!=='blob' || blobs.get(name)!==oid || !blobs.delete(name)) return false;
  }
  return blobs.size===0 && trees.size===0;
}

export function previewAcceptedCommit(directory,commitId) {
  if(!fullGitId(commitId)) throw new Error('Expected the full commit ID');
  const record=JSON.parse(readCommitEvidence(directory,'commit-audit.json',2*1024*1024));
  const {start}=readSessionAudit(directory);
  if(record?.type!=='session.committed' || record.sessionId!==start.sessionId || record.commit!==commitId ||
      !fullGitId(record.parent) || !sha256Id(record.reviewId) || !sha256Id(record.diffSha256) ||
      (record.checksId!==undefined && !sha256Id(record.checksId))) {
    throw new Error('Missing or invalid accepted commit');
  }
  const baseline=readCommitEvidence(directory,'baseline.json',16*1024*1024);
  const {git}=repository(directory,{initialize:false});
  if(hash(baseline)!==start.baselineHash || git(['rev-parse','--verify',ref]).toString().trim()!==commitId ||
      git(['rev-list','--parents','-n','1',commitId]).toString().trim()!==commitId+' '+record.parent ||
      !matchesBaseline(git,record.parent,parseBaselineEntries(directory,baseline))) {
    throw new Error('Accepted commit verification failed');
  }
  const patch=git([...diffArgs,record.parent,commitId,'--']);
  if(hash(patch)!==record.diffSha256) throw new Error('Accepted commit verification failed');
  return {commit:commitId,patch,files:reviewFiles(git,record.parent,commitId)};
}

export function reviewOrCommit(directory, token, {includeFiles=false}={}) {
  directory=fs.realpathSync(directory);
  return withIdleWorkspace(directory,()=>reviewWorkspace(directory,token,includeFiles));
}

function reviewWorkspace(directory,token,includeFiles) {
  if(fs.existsSync(path.join(directory,'recovery.json'))) throw new Error('Workspace recovery is pending');
  const state=inspect(directory);
  const {git,trees}=repository(directory);
  const [base,result]=trees(state.baseline,state.current);
  if(base===result) throw new Error('No net file changes');
  const patch=git([...diffArgs,base,result,'--']);
  const checks=checksFor(state),fingerprint=state.workspaceSha256;
  const reviewId=hash(JSON.stringify([state.id,base,result,fingerprint,state.generation,hash(patch),...(checks.checkId?[checks.checkId]:[])]));
  if(token===undefined) return {reviewId,patch,checks,...(includeFiles && {files:reviewFiles(git,base,result)})};
  if(token!==reviewId) throw new Error('Review is stale or belongs to another session; commit blocked');
  if(checks.status==='failed') throw new Error('Static checks failed; commit blocked');
  if(checks.projectTests.status==='failed') throw new Error('Project test failed; commit blocked');
  const fixed={GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z'};
  const parent=git(['commit-tree',base,'-m','Session start'],undefined,fixed).toString().trim();
  const commit=git(['commit-tree',result,'-p',parent,'-m','Accept reviewed AI changes','-m','Review: '+reviewId],undefined,fixed).toString().trim();
  if(!patch.equals(git([...diffArgs,parent,commit,'--']))) throw new Error('Commit diff mismatch');
  const final=inspect(directory);
  if(final.workspaceSha256!==fingerprint || final.generation!==state.generation || checksFor(final).checkId!==checks.checkId) {
    throw new Error('Session changed during confirmation');
  }
  const existing=git(['for-each-ref','--format=%(objectname)',ref]).toString().trim();
  if(existing && existing!==commit) throw new Error('Session already has an accepted commit');
  if(!existing) git(['update-ref',ref,commit,'0'.repeat(commit.length)]);
  // Retry after an interrupted record write can reconstruct the same ref and evidence.
  const record={type:'session.committed',sessionId:state.id,reviewId,commit,parent,diffSha256:hash(patch),
    ...(checks.checkId&&{checksId:checks.checkId})};
  const recordPath=path.join(directory,'commit-audit.json');
  const tmp=recordPath+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(record,null,2),{flush:true}); fs.renameSync(tmp,recordPath);
  return record;
}


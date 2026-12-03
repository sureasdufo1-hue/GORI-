import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {fork} from 'node:child_process';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {defaultStorage} from './storage.mjs';
import {startSession,sessionStatus,stopSession,restoreSession} from './operator-session.mjs';
import {previewScope} from './session.mjs';
import {normalizeScope,safeRelativePath} from './scope.mjs';
import {readSessionAudit} from './audit-log.mjs';
import {auditEventsForDisplay} from './audit.mjs';
import {pendingAction} from './action-intent.mjs';
import {approvalForDisplay,listApprovalsForDisplay,decideApproval} from './approval-store.mjs';
import {checkSession,currentSessionChecks,testSession} from './review.mjs';
import {reviewConflict,resolveConflict} from './apply.mjs';
import {defaultSavedProjectStorage,listProjects,saveProject,removeProject} from './saved-projects.mjs';
import {getStorageReport} from './storage-report.mjs';
import {pruneSessions} from './session-prune.mjs';

const ID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const APPROVAL=/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const HASH=/^[a-f0-9]{64}$/;
const COMMIT=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const BODY_LIMIT=64*1024;
const assets=fileURLToPath(new URL('./dashboard/',import.meta.url));
const sessionWorker=fileURLToPath(new URL('./dashboard-session-worker.mjs',import.meta.url));
const staticFiles=new Map([
  ['/',['index.html','text/html; charset=utf-8']],
  ['/index.html',['index.html','text/html; charset=utf-8']],
  ['/styles.css',['styles.css','text/css; charset=utf-8']],
  ['/dashboard.mjs',['dashboard.mjs','text/javascript; charset=utf-8']],
  ['/workflow.mjs',['workflow.mjs','text/javascript; charset=utf-8']],
  ['/labels.mjs',['labels.mjs','text/javascript; charset=utf-8']],
  ['/api.mjs',['api.mjs','text/javascript; charset=utf-8']],
  ['/audit-view.mjs',['audit-view.mjs','text/javascript; charset=utf-8']],
  ['/checks-view.mjs',['checks-view.mjs','text/javascript; charset=utf-8']],
  ['/gori-icon.png',['gori-icon.png','image/png']],
  ...['idle','working','approval','review','recovery','applied'].map(pose=>{
    const file='mascot/'+pose+'.png';
    return ['/'+file,[file,'image/png']];
  })
]);

function failure(status,message,code,details) {
  return Object.assign(new Error(message),{status,...(code && {code}),...(details && {details})});
}
function schema(condition,message='Invalid request fields') { if(!condition) throw failure(400,message); }
function fields(body,allowed,required=allowed) {
  schema(body && typeof body==='object' && !Array.isArray(body));
  schema(Object.keys(body).every(key=>allowed.includes(key)) && required.every(key=>Object.hasOwn(body,key)));
}
const text=value=>typeof value==='string' && value.trim().length>0 && value.length<=32767 && !value.includes('\0');
function scoped(body) {
  if(body.scope===undefined) return undefined;
  try { return normalizeScope(body.scope); }
  catch(error) { throw failure(400,error.message); }
}

// Resolve no aliases, including an alias in an existing storage ancestor. A
// missing store stays missing until the existing session lifecycle creates it.
function plainDirectory(location,{missing=false}={}) {
  const parent=path.dirname(location);
  if(parent!==location) plainDirectory(parent,{missing});
  const stat=fs.lstatSync(location,{throwIfNoEntry:false});
  if(!stat) {
    if(missing) return false;
    throw failure(404,'Session not found');
  }
  if(!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(location)!==location) {
    throw failure(404,'Session storage aliases and links are not supported');
  }
  return true;
}

function regularFile(file,limit) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat) return null;
  if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>limit || fs.realpathSync.native(file)!==file) {
    throw failure(409,'Unsupported dashboard metadata or static file');
  }
  return stat;
}

function optionalArtifact(read) {
  try { return read(); }
  catch(error) {
    // A worker may rename or remove the pending artifact during this snapshot.
    if(error.code==='ENOENT') return null;
    throw error;
  }
}

function pendingApply(directory) {
  return Boolean(optionalArtifact(()=>regularFile(path.join(directory,'apply-pending.json'),16*1024*1024)));
}

function sessionArtifacts(directory,session,applyOperation) {
  function read(name) {
    return optionalArtifact(()=>{
      const file=path.join(directory,name);
      if(!regularFile(file,2*1024*1024)) return null;
      const record=JSON.parse(fs.readFileSync(file,'utf8'));
      if(!record || typeof record!=='object' || Array.isArray(record) || record.sessionId!==session.sessionId) {
        throw failure(409,'Invalid persisted session artifact');
      }
      return record;
    });
  }
  const applyPending=pendingApply(directory);
  const paths=value=>Array.isArray(value) && value.length<=1000 && value.every(safeRelativePath);
  let commit=read('commit-audit.json'),apply=read('apply-audit.json'),recovery=read('apply-recovery.json');
  if(commit) {
    if(commit.type!=='session.committed' || !HASH.test(commit.reviewId) || !COMMIT.test(commit.commit) ||
        !COMMIT.test(commit.parent) || !HASH.test(commit.diffSha256) ||
        (commit.checksId!==undefined && !HASH.test(commit.checksId))) throw failure(409,'Invalid accepted commit artifact');
    commit={type:commit.type,sessionId:commit.sessionId,reviewId:commit.reviewId,commit:commit.commit,
      parent:commit.parent,diffSha256:commit.diffSha256,...(commit.checksId && {checksId:commit.checksId})};
  }
  if(apply) {
    if(apply.type!=='session.applied' || !COMMIT.test(apply.commit) || apply.source!==session.source || !paths(apply.paths)) {
      throw failure(409,'Invalid apply receipt artifact');
    }
    apply={type:apply.type,sessionId:apply.sessionId,source:apply.source,commit:apply.commit,paths:apply.paths};
  }
  if(recovery) {
    const resolutions=recovery.resolutions??[];
    if(recovery.type!=='session.apply-recovery' || !COMMIT.test(recovery.commit) || !paths(recovery.restored) ||
        !paths(recovery.conflicts) || !Array.isArray(resolutions) || resolutions.length>1000 || resolutions.some(item=>
          !item || !safeRelativePath(item.path) || !['keep','restore'].includes(item.choice) || !HASH.test(item.reviewId) ||
          (item.reviewedSha256!==null && !HASH.test(item.reviewedSha256)))) throw failure(409,'Invalid recovery report artifact');
    recovery={type:recovery.type,sessionId:recovery.sessionId,commit:recovery.commit,restored:recovery.restored,
      conflicts:recovery.conflicts,resolutions:resolutions.map(({path,choice,reviewId,reviewedSha256})=>({path,choice,reviewId,reviewedSha256})),
      ...(Array.isArray(recovery.writeErrors) && {writeErrors:recovery.writeErrors.slice(0,1000)
        .filter(item=>item && safeRelativePath(item.path) && typeof item.message==='string')
        .map(({path,message})=>({path,message:message.slice(0,4096)}))})};
  }
  return {commit,apply,recovery,applyPending:applyPending && !apply,...(applyOperation && {applyOperation})};
}

function auditResult(directory) {
  const {start,events,tail}=readSessionAudit(directory),intent=pendingAction(directory);
  return {sessionId:start.sessionId,directory,events:auditEventsForDisplay(events),...(tail || intent?{integrity:{status:'incomplete',
    tailBytes:tail?.length??0,uncertainActionId:intent?.actionId??null}}:{})};
}

function jsonBody(request) {
  if(typeof request.headers['content-type']!=='string' ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'])) {
    throw failure(415,'Content-Type must be application/json');
  }
  if(request.headers['content-encoding']!==undefined) throw failure(415,'Encoded request bodies are not supported');
  if(Number(request.headers['content-length'])>BODY_LIMIT) throw failure(413,'JSON body exceeds 64 KiB');
  return new Promise((resolve,reject)=>{
    const chunks=[];let size=0,done=false;
    function end(error,value) {
      if(done) return;
      done=true;
      request.off('data',data);request.off('end',complete);request.off('error',broken);request.off('aborted',aborted);
      if(error) { request.resume();reject(error); } else resolve(value);
    }
    function data(chunk) {
      size+=chunk.length;
      if(size>BODY_LIMIT) end(failure(413,'JSON body exceeds 64 KiB'));
      else chunks.push(chunk);
    }
    function complete() {
      try {
        const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        if(!value || typeof value!=='object' || Array.isArray(value)) throw new Error('Expected an object');
        end(null,value);
      } catch { end(failure(400,'A valid UTF-8 JSON object is required')); }
    }
    function broken() { end(failure(400,'Request body could not be read')); }
    function aborted() { end(failure(400,'Request body was interrupted')); }
    request.on('data',data);request.once('end',complete);request.once('error',broken);request.once('aborted',aborted);
  });
}

function runSessionOperation(directory, action, value, extra) {
  return new Promise((resolve,reject)=>{
    const reviewing=action==='review' || action==='commit' || action==='commit-preview';
    const unavailable=()=>reviewing
      ?failure(503,'The session review process did not complete','REVIEW_WORKER_UNAVAILABLE')
      :failure(503,'The original-project process did not complete; refresh session status','ORIGINAL_WORKER_UNAVAILABLE');
    const args=[action,directory];
    if(value!==undefined) args.push(value);
    if(extra!==undefined) args.push(extra);
    const worker=fork(sessionWorker,args,{
      execArgv:[],windowsHide:true,serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']
    });
    let report;
    worker.once('message',message=>{report=message;});
    worker.once('error',()=>reject(unavailable()));
    worker.once('close',code=>{
      if(code===0 && report?.ok===true && report.result) resolve(report.result);
      else if(code===0 && report?.ok===false && typeof report.error?.message==='string') {
        reject(failure(409,report.error.message,report.error.code,report.error.details));
      } else reject(unavailable());
    });
  });
}

function action(directory,name,body,runOriginalOperation) {
  switch(name) {
    case 'approve':
    case 'deny':
      fields(body,['approvalId']);schema(typeof body.approvalId==='string' && APPROVAL.test(body.approvalId),'Expected an approval ID');
      return approvalForDisplay(decideApproval(directory,body.approvalId,name));
    case 'stop': fields(body,[]);return stopSession(directory);
    case 'restore': fields(body,[]);return restoreSession(directory);
    case 'check': fields(body,[]);return checkSession(directory);
    case 'test':
      fields(body,['path']);schema(safeRelativePath(body.path),'Expected a literal relative project test file');return testSession(directory,body.path);
    case 'review': fields(body,[]);return runSessionOperation(directory,name);
    case 'commit':
      fields(body,['reviewId']);schema(typeof body.reviewId==='string' && HASH.test(body.reviewId),'Expected the full review ID');
      return runSessionOperation(directory,name,body.reviewId);
    case 'commit-preview':
      fields(body,['commitId']);schema(typeof body.commitId==='string' && COMMIT.test(body.commitId),'Expected the full commit ID');
      return runSessionOperation(directory,name,body.commitId);
    case 'apply': {
      fields(body,['commitId','paths'],['commitId']);
      schema(typeof body.commitId==='string' && COMMIT.test(body.commitId),'Expected the full commit ID');
      let extra;
      if(body.paths!==undefined) {
        schema(Array.isArray(body.paths) && body.paths.length>0 && body.paths.length<=1000 && body.paths.every(safeRelativePath),
          'Expected a non-empty array of relative file paths');
        extra=JSON.stringify(body.paths);
      }
      return runOriginalOperation(directory,name,body.commitId,extra);
    }
    case 'recover-apply': fields(body,[]);return runOriginalOperation(directory,name);
    case 'review-conflict':
      fields(body,['file']);schema(safeRelativePath(body.file),'Expected a literal relative file path');return reviewConflict(directory,body.file);
    case 'resolve-conflict':
      fields(body,['file','choice','reviewId']);schema(safeRelativePath(body.file) && ['keep','restore'].includes(body.choice) &&
        typeof body.reviewId==='string' && HASH.test(body.reviewId),'Expected file, keep/restore choice, and full review ID');
      return resolveConflict(directory,body.file,body.choice,body.reviewId);
    default: throw failure(404,'Unknown session action');
  }
}

export async function listenDashboard({port=0,storage=defaultStorage,savedProjectsStorage=defaultSavedProjectStorage}={}) {
  schema(Number.isInteger(port) && port>=0 && port<=65535,'Expected a local port from 0 through 65535');
  schema(typeof storage==='string' && storage.length>0,'Expected a session storage directory');
  schema(typeof savedProjectsStorage==='string' && savedProjectsStorage.length>0,'Expected a saved project storage directory');
  storage=path.resolve(storage);
  plainDirectory(storage,{missing:true});
  const csrfToken=randomBytes(32).toString('base64url');
  const originalOperations=new Map();
  let origin,host;
  async function runOriginalOperation(directory,name,value,extra) {
    if(originalOperations.has(directory)) throw failure(409,'An original-project operation is already in progress');
    originalOperations.set(directory,name);
    try { return await runSessionOperation(directory,name,value,extra); }
    finally { originalOperations.delete(directory); }
  }
  function sessionDirectory(id) {
    if(!ID.test(id)) throw failure(404,'Session not found');
    plainDirectory(storage);
    const directory=path.join(storage,id);
    plainDirectory(directory);
    if(path.dirname(directory)!==storage || fs.realpathSync.native(directory)!==directory) throw failure(404,'Session not found');
    return directory;
  }
  function sessions() {
    if(!plainDirectory(storage,{missing:true})) return [];
    const found=[];
    for(const entry of fs.readdirSync(storage,{withFileTypes:true})) {
      if(!ID.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      let directory;
      try { directory=sessionDirectory(entry.name); }
      catch { continue; }
      if(!fs.existsSync(path.join(directory,'audit.jsonl'))) continue;
      try { found.push({...sessionStatus(directory,{includeReviewAttention:true}),...sessionAttention(directory)}); }
      catch { found.push({sessionId:entry.name,directory,status:'unavailable',errorCode:'SESSION_METADATA_UNAVAILABLE'}); }
    }
    return found.sort((a,b)=>(b.startedAt??'').localeCompare(a.startedAt??''));
  }
  function sessionAttention(directory) {
    if(originalOperations.has(directory)) return {};
    try {
      if(pendingApply(directory) &&
          !optionalArtifact(()=>regularFile(path.join(directory,'apply-audit.json'),2*1024*1024))) {
        return {attention:'apply-recovery'};
      }
    } catch {
      // Optional list metadata does not replace full artifact validation on detail.
    }
    return {};
  }
  function create(body) {
    fields(body,['source','request','scope','planId'],['source','request','planId']);
    schema(text(body.source),'Expected a project source path');
    schema(typeof body.request==='string' && body.request.trim() && Buffer.byteLength(body.request)<=16384,'Expected a task request of up to 16 KiB');
    schema(typeof body.planId==='string' && HASH.test(body.planId),'Review a project scope plan before starting');
    const scope=scoped(body);
    plainDirectory(storage,{missing:true});
    return new Promise((resolve,reject)=>{
      let announced=false;
      const running=startSession(body.source,body.request,{storage,scope,planId:body.planId,onCreated:session=>{
        if(sessionDirectory(session.sessionId)!==session.directory) throw failure(409,'Created session is outside dashboard storage');
        announced=true;resolve({session});
      }});
      // HTTP disconnects and closing a browser tab do not stop a managed run.
      // startSession records background failures; its producer Job remains
      // owned by this service and recoverable if the service is terminated.
      running.then(()=>{
        if(!announced) reject(failure(409,'Session did not publish its creation status'));
      },error=>{ if(!announced) reject(error); });
    });
  }
  const server=http.createServer(async(request,response)=>{
    // A disconnected client can emit an error after the body reader has
    // finished or detached its listeners. Transport errors never stop a run.
    request.on('error',()=>{});response.on('error',()=>{});
    response.setHeader('Cache-Control','no-store');
    response.setHeader('X-Content-Type-Options','nosniff');
    response.setHeader('X-Frame-Options','DENY');
    response.setHeader('Referrer-Policy','no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy','same-origin');
    response.setHeader('Cross-Origin-Opener-Policy','same-origin');
    response.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'");
    const send=(status,value)=>{
      if(response.destroyed || response.writableEnded) return;
      response.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});response.end(JSON.stringify(value));
    };
    try {
      const hosts=request.rawHeaders.filter((_,index)=>index%2===0 && request.rawHeaders[index].toLowerCase()==='host');
      if(hosts.length!==1 || request.headers.host!==host) throw failure(403,'The request Host must match this local dashboard');
      if(!['GET','POST'].includes(request.method)) throw failure(405,'Only GET and POST are supported');
      if(!request.url.startsWith('/') || request.url.includes('\\')) throw failure(404,'Unknown dashboard route');
      const parsed=new URL(request.url,origin);
      if(parsed.origin!==origin) throw failure(404,'Unknown dashboard route');
      const route=parsed.pathname;
      if(request.method==='POST') {
        const supplied=request.headers['x-hookai-token'];
        const bytes=typeof supplied==='string'?Buffer.from(supplied):Buffer.alloc(0),expected=Buffer.from(csrfToken);
        if(request.headers.origin!==origin || bytes.length!==expected.length || !timingSafeEqual(bytes,expected)) {
          throw failure(403,'The request requires this dashboard origin and CSRF token');
        }
        const body=await jsonBody(request);
        if(route==='/api/projects') {
          fields(body,['source','scope'],['source']);schema(text(body.source),'Expected a project source path');
          send(200,saveProject(body.source,{scope:scoped(body),storage:savedProjectsStorage}));return;
        }
        const removed=/^\/api\/projects\/([^/]+)\/remove$/.exec(route);
        if(removed) {
          fields(body,[]);
          if(!HASH.test(removed[1])) throw failure(404,'Saved project not found');
          try { send(200,removeProject(removed[1],{storage:savedProjectsStorage})); }
          catch(error) {
            if(error.code==='SAVED_PROJECT_NOT_FOUND') throw failure(404,error.message,error.code);
            throw error;
          }
          return;
        }
        if(route==='/api/project/plan') {
          fields(body,['source','scope'],['source']);schema(text(body.source),'Expected a project source path');
          send(200,previewScope(body.source,scoped(body)));return;
        }
        if(route==='/api/storage/prune') {
          fields(body,['olderThanDays','keepLatest','dryRun','includeUnreviewed'],[]);
          if(body.olderThanDays!==undefined) schema(typeof body.olderThanDays==='number' && Number.isFinite(body.olderThanDays) && body.olderThanDays>=0 && body.olderThanDays<=36500,'Invalid olderThanDays');
          if(body.keepLatest!==undefined) schema(Number.isInteger(body.keepLatest) && body.keepLatest>=0 && body.keepLatest<=10000,'Invalid keepLatest');
          if(body.dryRun!==undefined) schema(typeof body.dryRun==='boolean','Invalid dryRun');
          if(body.includeUnreviewed!==undefined) schema(typeof body.includeUnreviewed==='boolean','Invalid includeUnreviewed');
          send(200,pruneSessions({
            storage,
            olderThanDays:body.olderThanDays??0,
            keepLatest:body.keepLatest??0,
            dryRun:body.dryRun??false,
            includeUnreviewed:body.includeUnreviewed??false
          }));return;
        }
        if(route==='/api/sessions') { send(202,await create(body));return; }
        const match=/^\/api\/sessions\/([^/]+)\/([^/]+)$/.exec(route);
        if(!match) throw failure(404,'Unknown dashboard route');
        send(200,await action(sessionDirectory(match[1]),match[2],body,runOriginalOperation));return;
      }
      if(route==='/api/bootstrap') { send(200,{csrfToken});return; }
      if(route==='/api/projects') { send(200,listProjects(savedProjectsStorage));return; }
      if(route==='/api/storage') { send(200,getStorageReport({storage}));return; }
      if(route==='/api/sessions') { send(200,{sessions:sessions()});return; }
      const detail=/^\/api\/sessions\/([^/]+)$/.exec(route);
      if(detail) {
        const directory=sessionDirectory(detail[1]),session=sessionStatus(directory);
        const audit=auditResult(directory),checks=currentSessionChecks(directory,audit.events);
        const artifacts=sessionArtifacts(directory,session,originalOperations.get(directory));
        send(200,{session,audit,checks,approvals:listApprovalsForDisplay(directory),artifacts});return;
      }
      const asset=staticFiles.get(route);
      if(!asset) throw failure(404,'Unknown dashboard route');
      const file=path.join(assets,asset[0]);
      if(!regularFile(file,2*1024*1024)) throw failure(404,'Dashboard asset not found');
      response.writeHead(200,{'Content-Type':asset[1]});response.end(fs.readFileSync(file));
    } catch(error) {
      request.resume();
      const status=error.status??409;
      if(status===413) response.setHeader('Connection','close');
      send(status,{error:error.message,...(error.code && {code:error.code}),...(error.details && {details:error.details})});
    }
  });
  server.headersTimeout=10000;server.requestTimeout=15000;server.keepAliveTimeout=5000;
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen({host:'127.0.0.1',port},()=>{
      server.off('error',reject);host='127.0.0.1:'+server.address().port;origin='http://'+host;resolve();
    });
  });
  return {server,url:origin};
}

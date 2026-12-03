import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {projectStorage,defaultStorage} from './storage.mjs';
import {retireWriteTicket} from './restore-reviewed.mjs';

const sameProject=(a,b)=>a?.device===b?.device && a?.inode===b?.inode;
const pending=directory=>path.join(directory,'apply-pending.json');

function binding(directory) {
  const start=JSON.parse(fs.readFileSync(path.join(directory,'audit.jsonl'),'utf8').split('\n')[0]);
  if(start.type!=='session.started' || start.sessionId!==path.basename(directory) || !start.origin ||
     !/^\d+$/.test(start.origin.device) || !/^\d+$/.test(start.origin.inode)) throw new Error('Invalid project binding');
  return start;
}

function projectDirectory(origin) {
  const root=projectStorage;
  const relatives=[path.relative(origin.path,root),path.relative(root,origin.path)];
  if(relatives.some(relative=>!relative || (!relative.startsWith('..'+path.sep) && relative!=='..' && !path.isAbsolute(relative)))) {
    throw new Error('Project control storage overlaps original project');
  }
  const key=createHash('sha256').update(JSON.stringify([origin.device,origin.inode])).digest('hex');
  return path.join(root,key);
}

export function registerSession(directory,origin) {
  const project=projectDirectory(origin), registry=path.join(project,'sessions');
  fs.mkdirSync(registry,{recursive:true});
  const entry=path.join(registry,path.basename(directory)+'.json');
  const record=JSON.stringify({directory});
  const temporary=entry+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temporary,record,{flag:'wx',flush:true});
    try { fs.linkSync(temporary,entry); }
    catch(error) {
      if(error.code!=='EEXIST' || JSON.parse(fs.readFileSync(entry,'utf8')).directory!==directory) throw error;
    }
  } finally { fs.rmSync(temporary,{force:true}); }
  return project;
}

function recoveryHint(owner) {
  return 'Pending project recovery for session '+owner.sessionId+
    '. Run node scripts/session-git.mjs recover-apply "'+owner.directory+'"';
}

function withSessionLock(directory,action) {
  const db=new DatabaseSync(path.toNamespacedPath(path.join(directory,'apply-lock.sqlite')));
  try {
    db.exec('BEGIN EXCLUSIVE');
    retireWriteTicket(directory);
    return action();
  } finally { db.close(); }
}

function validateOwner(owner,origin) {
  try {
    const start=binding(owner.directory);
    if(start.sessionId!==owner.sessionId || !sameProject(start.origin,origin) ||
       fs.realpathSync(owner.directory)!==owner.directory) throw new Error('Owner binding changed');
  } catch(error) { throw new Error(recoveryHint(owner)+'; owner metadata unavailable: '+error.message); }
}

function discoverPending(project,directory,origin) {
  const candidates=new Set();
  for(const file of fs.readdirSync(path.join(project,'sessions')).filter(name=>name.endsWith('.json'))) {
    const entry=JSON.parse(fs.readFileSync(path.join(project,'sessions',file),'utf8'));
    candidates.add(entry.directory);
  }
  // Adopt earlier sessions in the default store and the selected custom store.
  for(const store of new Set([defaultStorage,path.dirname(directory)])) {
    if(!fs.existsSync(store)) continue;
    for(const item of fs.readdirSync(store,{withFileTypes:true})) if(item.isDirectory()) candidates.add(path.join(store,item.name));
  }
  const owners=[];
  for(const candidate of candidates) {
    if(!fs.existsSync(pending(candidate))) continue;
    let start;
    try { start=binding(candidate); }
    catch(error) { throw new Error('Cannot identify pending session at '+candidate+': '+error.message); }
    if(sameProject(start.origin,origin)) owners.push({sessionId:start.sessionId,directory:fs.realpathSync(candidate)});
  }
  return owners;
}

// Order every manager operation by project, then by session. The separate owner
// file is flushed before any progress journal or original write and survives a killed process.
export function withProject(directory,action) {
  const start=binding(directory), {origin}=start;
  const source=fs.realpathSync.native(origin.path), stat=fs.statSync(source,{bigint:true});
  if(source!==origin.path || String(stat.dev)!==origin.device || String(stat.ino)!==origin.inode) throw new Error('Original project identity changed');
  const project=registerSession(directory,origin), ownerFile=path.join(project,'owner.json');
  const db=new DatabaseSync(path.toNamespacedPath(path.join(project,'execution.sqlite')));
  try {
    try { db.exec('BEGIN EXCLUSIVE'); }
    catch(error) {
      if(error.errcode===5 || /database is locked/.test(error.message)) {
        let hint='';
        if(fs.existsSync(ownerFile)) hint='; '+recoveryHint(JSON.parse(fs.readFileSync(ownerFile)));
        throw new Error('Project busy: another manager operation is running'+hint);
      }
      throw error;
    }
    let owner=fs.existsSync(ownerFile)?JSON.parse(fs.readFileSync(ownerFile)):null;
    if(owner) {
      validateOwner(owner,origin);
      if(!fs.existsSync(pending(owner.directory))) {
        // Retire any delayed helper before clearing a claim-before-journal or
        // receipt-before-release interruption. Missing owner metadata stays blocked.
        withSessionLock(owner.directory,()=>fs.unlinkSync(ownerFile));
        owner=null;
      }
    }
    const prior=discoverPending(project,directory,origin);
    if(prior.length>1) throw new Error('Multiple pending project recoveries: '+prior.map(recoveryHint).join('; '));
    if(prior.length) {
      const found=prior[0];
      if(owner && owner.directory!==found.directory) throw new Error(recoveryHint(owner));
      if(!owner) {
        owner=found;
        fs.writeFileSync(ownerFile,JSON.stringify(owner),{flag:'wx',flush:true});
      }
    }
    if(owner && owner.directory!==directory) throw new Error(recoveryHint(owner));
    return withSessionLock(directory,()=>{
      const claim=()=>{
        if(owner) return;
        owner={sessionId:start.sessionId,directory};
        fs.writeFileSync(ownerFile,JSON.stringify(owner),{flag:'wx',flush:true});
      };
      try { return action(claim); }
      finally {
        if(owner?.directory===directory && !fs.existsSync(pending(directory))) {
          retireWriteTicket(directory);
          fs.unlinkSync(ownerFile);
        }
      }
    });
  } finally { db.close(); }
}

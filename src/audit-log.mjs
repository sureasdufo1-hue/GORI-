import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const decoder=new TextDecoder('utf-8',{fatal:true});
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function readAudit(directory) {
  directory=fs.realpathSync(directory);
  const file=path.join(directory,'audit.jsonl');
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1) throw new Error('Unsupported session audit file');
  const bytes=fs.readFileSync(file);
  const end=bytes.lastIndexOf(10)+1;
  let prefix=bytes.subarray(0,end);
  let tail=end===bytes.length?null:Buffer.from(bytes.subarray(end));
  if(prefix.length===0) throw new Error('Session audit has no committed first event');

  const events=[];
  let start=0;
  for(let offset=0;offset<prefix.length;offset++) {
    if(prefix[offset]!==10) continue;
    let event;
    try { event=JSON.parse(decoder.decode(prefix.subarray(start,offset))); }
    catch {
      // Older writers could append a failed-action record to an unterminated
      // fragment. Only the final physical line may be quarantined this way.
      if(events.length>0 && offset===bytes.length-1) {
        tail=Buffer.from(bytes.subarray(start));
        prefix=bytes.subarray(0,start);
        break;
      }
      throw new Error('Invalid terminated session audit line '+(events.length+1));
    }
    const expected=(events.at(-1)?.sequence??0)+1;
    // Earlier writers advanced the counter before an append could fail, then
    // recorded action.failed with the following number. Review still rejects it.
    const legacyFailure=events[0]?.auditVersion===undefined && event?.type==='action.failed' && event.sequence===expected+1;
    if(!event || typeof event!=='object' || Array.isArray(event) ||
       typeof event.type!=='string' || !event.type || event.sessionId!==path.basename(directory) ||
       !Number.isSafeInteger(event.sequence) || (event.sequence!==expected && !legacyFailure)) {
      throw new Error('Invalid session audit binding or sequence at line '+(events.length+1));
    }
    events.push(event);
    start=offset+1;
  }
  if(events[0].type!=='session.started') throw new Error('Invalid session audit first event');
  return {directory,file,bytes,prefix,start:events[0],events,tail};
}

export function readSessionAudit(directory) {
  const {start,events,tail}=readAudit(directory);
  return {start,events,tail};
}

function verifyQuarantine(file,tail) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.isSymbolicLink() || !fs.readFileSync(file).equals(tail)) {
    throw new Error('Audit tail quarantine integrity failure');
  }
}

function quarantineTail(file,tail) {
  if(fs.existsSync(file)) {
    verifyQuarantine(file,tail);
    return;
  }
  const temporary=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temporary,tail,{flag:'wx',flush:true});
    try { fs.linkSync(temporary,file); }
    catch(error) {
      if(error.code!=='EEXIST') throw error;
    }
  } finally { fs.rmSync(temporary,{force:true}); }
  verifyQuarantine(file,tail);
}

// The caller holds the session's manager lock. No events or sequence numbers
// are manufactured here, and an invalid committed line is never discarded.
export function repairAuditTail(directory,tail) {
  if(!Buffer.isBuffer(tail) || tail.length===0) throw new Error('Expected exact nonempty audit tail bytes');
  const audit=readAudit(directory);
  const quarantinePath=path.join(audit.directory,'audit-tail-'+digest(tail)+'.bin');
  if(audit.tail===null) {
    if(!fs.existsSync(quarantinePath)) throw new Error('No matching uncommitted audit tail');
    verifyQuarantine(quarantinePath,tail);
    return {start:audit.start,events:audit.events,tail:null,quarantinePath};
  }
  if(!audit.tail.equals(tail)) throw new Error('Session audit tail changed; read it again before repair');
  quarantineTail(quarantinePath,tail);

  const temporary=audit.file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temporary,audit.prefix,{flag:'wx',flush:true});
    if(!fs.readFileSync(audit.file).equals(audit.bytes)) throw new Error('Session audit changed during tail repair');
    fs.renameSync(temporary,audit.file);
  } finally { fs.rmSync(temporary,{force:true}); }
  const repaired=readAudit(audit.directory);
  if(repaired.tail!==null || !repaired.bytes.equals(audit.prefix)) throw new Error('Session audit repair verification failed');
  return {start:repaired.start,events:repaired.events,tail:null,quarantinePath};
}

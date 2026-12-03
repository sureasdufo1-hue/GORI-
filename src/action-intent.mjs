import fs from 'node:fs';
import path from 'node:path';

const markerPath=directory=>path.join(directory,'action-intent.json');

export function pendingAction(directory) {
  let bytes;
  try { bytes=fs.readFileSync(markerPath(directory),'utf8'); }
  catch(error) { if(error.code==='ENOENT') return null; throw error; }
  try {
    const {actionId}=JSON.parse(bytes);
    if(typeof actionId==='string') return {actionId};
  } catch { /* A partial intent still blocks the session. */ }
  return {actionId:null};
}

export function beginAction(directory,actionId) {
  fs.writeFileSync(markerPath(directory),JSON.stringify({actionId}),{flag:'wx',flush:true});
}

export function clearAction(directory) {
  try { fs.unlinkSync(markerPath(directory)); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
}

export function requireCompleteAudit(directory,tail) {
  if(tail || pendingAction(directory)) {
    throw Object.assign(new Error('Audit is incomplete; restore the session before continuing'),{code:'AUDIT_INCOMPLETE'});
  }
}

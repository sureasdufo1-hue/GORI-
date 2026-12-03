import {mayReadContext,scopeRule} from './scope.mjs';
import { createHash } from 'node:crypto';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function normalizePatchEdits(action) {
  if(!action || typeof action!=='object') return null;
  const raw=Array.isArray(action.edits)?action.edits:
    (typeof action.oldText==='string' && typeof action.newText==='string'?[{oldText:action.oldText,newText:action.newText}]:null);
  if(!raw || !raw.length || raw.length>32) return null;
  let totalBytes=0;
  const edits=[];
  for(const item of raw) {
    if(!item || typeof item!=='object' || typeof item.oldText!=='string' || !item.oldText.length || typeof item.newText!=='string') return null;
    totalBytes+=Buffer.byteLength(item.oldText)+Buffer.byteLength(item.newText);
    if(totalBytes>65536) return null;
    edits.push({oldText:item.oldText,newText:item.newText});
  }
  return edits;
}

export function policyRule(action, version = 'file-policy/1', scope) {
  if(version==='file-policy/3') {
    const access=scopeRule(action?.path,scope);
    if(access==='excluded') return 'deny.excluded-path';
    if(action.operation==='read') return mayReadContext(action.path,scope)?'allow.workspace-read':'deny.context-not-shared';
    if(access==='protected') return 'deny.protected-file';
    if(action.operation==='rename') {
      const destination=scopeRule(action.destination,scope);
      if(destination==='excluded') return 'deny.excluded-path';
      if(destination==='protected') return 'deny.protected-file';
      if(action.path.toLowerCase()===action.destination.toLowerCase()) return 'deny.same-path';
      if(mayReadContext(action.destination,scope) && !mayReadContext(action.path,scope)) return 'deny.context-expansion';
      return 'approval.workspace-rename';
    }
    if(action.operation==='delete') return 'approval.workspace-delete';
    if(action.operation==='patch') return normalizePatchEdits(action)?'allow.workspace-patch':'deny.invalid-content';
    if(action.operation!=='write') return 'deny.unsupported-operation';
    if(typeof action.content!=='string' || Buffer.byteLength(action.content)>65536) return 'deny.invalid-content';
    return 'allow.workspace-write';
  }
  const name = action?.path;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,79}$/.test(name) ||
      name.endsWith('.') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name)) return 'deny.invalid-path';
  if (version === 'file-policy/2' && sensitive(name, '')) return 'deny.sensitive-path';
  if (name.toLowerCase() === 'protected.txt') return 'deny.protected-file';
  if (!['write','delete','patch'].includes(action.operation)) return 'deny.unsupported-operation';
  if (action.operation === 'write' && (typeof action.content !== 'string' || Buffer.byteLength(action.content) > 65536)) return 'deny.invalid-content';
  if (action.operation === 'patch' && !normalizePatchEdits(action)) return 'deny.invalid-content';
  if (version === 'file-policy/2' && action.operation === 'delete') return 'approval.workspace-delete';
  return 'allow.workspace-' + action.operation;
}

const sensitivePath=/(?:credential|secret|token|password|\.env(?:\.|$)|\.(?:pem|key|pfx)$)/i;
const secretLabel=/(?:password|passwd|secret|token|api[_-]?key)\s*["']?\s*[:=]|authorization\s*["']?\s*:|-----BEGIN .*PRIVATE KEY-----/i;
const credentialPrefix=/\b(?:sk-|gh[pousr]_|github_pat_|AKIA|ASIA)[a-z0-9_-]{8,}/i;
const compactJwt=/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
// Path arguments need higher confidence than content previews: ordinary filenames
// can contain the short prefixes used by the content redaction heuristic.
const endpointCredential=/(?:^|[^a-z0-9])(?:github_pat_[a-z0-9_]{32,}|gh[pousr]_[a-z0-9]{32,}|(?:AKIA|ASIA)[a-z0-9]{16}(?![a-z0-9])|sk-(?:(?:proj|svcacct|admin)-[a-z0-9_-]{24,}|[a-z0-9]{32,}))/i;

function sensitive(path, text) {
  return sensitivePath.test(path) || secretLabel.test(text) || credentialPrefix.test(text) || compactJwt.test(text);
}
export function isSensitiveContent(text) { return sensitive('',text); }

function credentialEndpoint(value) {
  return typeof value==='string' && (endpointCredential.test(value) || compactJwt.test(value));
}

export function hasSensitiveActionEndpoint(action) {
  return credentialEndpoint(action?.path) || action?.operation==='rename' && credentialEndpoint(action.destination);
}

export function taskRequestPreview(text) {
  return sensitive('',text) ? '[redacted]' : text.slice(0,240);
}

function summarizeEndpoint(value) {
  if(typeof value!=='string') return null;
  return credentialEndpoint(value) ? '[redacted]' : value.slice(0,1024);
}

export function requestSummary(action) {
  const name = summarizeEndpoint(action?.path);
  const operation = typeof action?.operation === 'string' ? action.operation.slice(0,48) : null;
  const request = { tool: operation==='rename'?'controlled_rename':'controlled_file', operation, path: name };
  if(operation==='rename') request.destination=summarizeEndpoint(action.destination);
  if (operation === 'write' && typeof action.content === 'string') {
    request.bytes = Buffer.byteLength(action.content);
    request.sha256 = sha(action.content);
    request.preview = sensitive(action.path,action.content) ? '[redacted]' : action.content.slice(0,160);
    request.truncated = action.content.length > 160;
  }
  if (operation === 'patch') {
    const edits=normalizePatchEdits(action);
    if(edits) {
      const encoded=JSON.stringify(edits);
      request.editCount=edits.length;
      request.bytes=Buffer.byteLength(encoded);
      request.sha256=sha(encoded);
      const joined=edits.map(e=>e.oldText+'\n'+e.newText).join('\n');
      request.preview=sensitive(action.path,joined)?'[redacted]':edits[0].newText.slice(0,160);
      request.truncated=edits.length>1 || edits[0].newText.length>160;
    }
  }
  return request;
}

function maskEndpoints(record,...fields) {
  if(!record || typeof record!=='object') return record;
  let result=record;
  for(const field of fields) {
    if(!credentialEndpoint(record[field])) continue;
    if(result===record) result={...record};
    result[field]='[redacted]';
  }
  return result;
}

export function requestForDisplay(request) {
  if(typeof request==='string') return isSensitiveContent(request) ? '[redacted]' : request;
  const display=maskEndpoints(request,'path','destination');
  if(typeof request?.preview==='string' && (display!==request || sensitive(request.path,request.preview))) {
    return {...display,preview:'[redacted]'};
  }
  return display;
}

function omitSensitiveDiff(change) {
  const {diff,truncated,...metadata}=change;
  return {...metadata,omitted:'sensitive'};
}

function maskChangeEndpoint(change) {
  const display=maskEndpoints(change,'path');
  return display!==change && typeof display?.diff==='string' ? omitSensitiveDiff(display) : display;
}

// Presentation updates never change persisted audit events or their review bindings.
export function auditEventsForDisplay(events) {
  return events.map(event=>{
    const request=requestForDisplay(event.request);
    const move=maskEndpoints(event.move,'from','to');
    const changes=Array.isArray(event.changes)?event.changes.map(change=>{
      const display=maskChangeEndpoint(change);
      if(typeof display?.diff!=='string' || !sensitive(display.path,display.diff)) return display;
      return omitSensitiveDiff(display);
    }):event.changes;
    return {...event,...(request!==undefined&&{request}),...(move!==undefined&&{move}),...(changes!==undefined&&{changes})};
  });
}
function metadata(bytes) { return bytes === null ? null : { bytes: bytes.length, sha256: sha(bytes) }; }
function lines(bytes) {
  if (!bytes) return [];
  return bytes.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) || [];
}
function displayLine(prefix,line) {
  const ended = line.endsWith('\n');
  return prefix + (ended ? line.slice(0,-1) : line) + (ended ? '' : '\n\\ No newline at end of file');
}
export function fileDiff(name, old, next) {
  const kind = old === null ? 'added' : next === null ? 'deleted' : 'modified';
  const change = { path:name, kind, before:metadata(old), after:metadata(next) };
  for (const bytes of [old,next]) {
    if (!bytes) continue;
    if (bytes.length > 65536) return { ...change, omitted:'size-limit' };
    if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) return { ...change, omitted:'binary' };
    if (sensitive(name,bytes.toString('utf8'))) return { ...change, omitted:'sensitive' };
  }
  const a = lines(old), b = lines(next);
  let first = 0, endA = a.length, endB = b.length;
  while (first < endA && first < endB && a[first] === b[first]) first++;
  while (endA > first && endB > first && a[endA-1] === b[endB-1]) { endA--; endB--; }
  const hunk = [`--- ${old === null ? '/dev/null' : 'a/'+name}`, `+++ ${next === null ? '/dev/null' : 'b/'+name}`,
    `@@ -${endA === first ? first : first+1},${endA-first} +${endB === first ? first : first+1},${endB-first} @@`,
    ...a.slice(first,endA).map(line => displayLine('-',line)), ...b.slice(first,endB).map(line => displayLine('+',line))].join('\n');
  return { ...change, diff:hunk.slice(0,16384), truncated:hunk.length > 16384 };
}
export function changesBetween(before,after) {
  const files = entries => new Map(entries.filter(e => e.type === 'file').map(e => [e.path,e.content]));
  const left=files(before), right=files(after), changes=[];
  for (const name of new Set([...left.keys(),...right.keys()])) {
    if (left.get(name) === right.get(name)) continue;
    const change=fileDiff(name,left.has(name)?Buffer.from(left.get(name),'base64'):null,right.has(name)?Buffer.from(right.get(name),'base64'):null);
    changes.push(maskChangeEndpoint(change));
  }
  return changes;
}

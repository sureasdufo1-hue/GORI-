import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {assertManagedProducerStopped} from './process-job.mjs';

export function acquireRunLock(directory) {
  const lock=new DatabaseSync(path.toNamespacedPath(path.join(directory,'run-lock.sqlite')));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch(error) {
    lock.close();
    if(error.errcode===5) return null;
    throw error;
  }
}

export function runLockHeld(directory) {
  if(!fs.existsSync(path.join(directory,'run-lock.sqlite'))) return false;
  const lock=acquireRunLock(directory);
  lock?.close();
  return !lock;
}

export function assertServerStopped(directory) {
  if(assertManagedProducerStopped(directory)) return;
  const connection=path.join(directory,'connection.jsonl');
  if(!fs.existsSync(connection)) return;
  const text=fs.readFileSync(connection,'utf8');
  if(text && !text.endsWith('\n')) throw new Error('Codex exit confirmation is incomplete; workspace stays protected');
  let awaitingExit=false;
  for(const line of text.trimEnd().split('\n').filter(Boolean)) {
    const event=JSON.parse(line);
    if(event.method==='server/starting') awaitingExit=true;
    if(event.method==='server/exit' && event.confirmed===true) awaitingExit=false;
  }
  if(awaitingExit) throw new Error('Codex server exit is unconfirmed; workspace stays protected');
}

export function withIdleWorkspace(directory,action) {
  if(!fs.existsSync(path.join(directory,'audit.jsonl'))) throw new Error('Not a HookAI session');
  const lock=acquireRunLock(directory);
  if(!lock) throw new Error('Session is still running; stop it before changing or reviewing the workspace');
  let waiting=false;
  try {
    assertServerStopped(directory);
    const result=action();
    if(result instanceof Promise) {
      waiting=true;
      return result.finally(()=>lock.close());
    }
    return result;
  } finally { if(!waiting) lock.close(); }
}

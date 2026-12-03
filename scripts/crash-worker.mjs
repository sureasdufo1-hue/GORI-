import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createSession } from '../src/session.mjs';
import { runCodex } from '../src/codex.mjs';

const root = process.argv[2];
const session = createSession(path.join(root, 'source'), path.join(root, 'sessions'));
fs.writeFileSync(path.join(root, 'session-id'), session.id);
if (process.argv.includes('--live')) await runCodex(session);
else session.execute('fixture', { operation: 'write', path: 'note.txt', content: 'AI_CHANGED' });
const note = path.join(session.workspace, 'note.txt');
assert.equal(fs.readFileSync(note, 'utf8'), 'AI_CHANGED');
// Fault injection belongs only to this synthetic fixture process.
const write = fs.writeFileSync;
fs.writeFileSync = function (target, ...args) {
  write(target, ...args);
  if (target === note) {
    write(path.join(root, 'kill-point'), 'restored-first-file');
    process.kill(process.pid, 'SIGKILL');
  }
};
syncBuiltinESMExports();
session.restore();

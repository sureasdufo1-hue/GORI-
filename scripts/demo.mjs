import * as fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createSession, fixtureRoot } from '../src/session.mjs';
import { runCodex } from '../src/codex.mjs';

const live = process.argv.includes('--live');
// Only synthetic files are shared with the AI; no user project is copied.
const root = fixtureRoot('hook-ai-demo-');
const source = path.join(root, 'source'); fs.mkdirSync(source);
fs.writeFileSync(path.join(source, 'note.txt'), 'USER_DRAFT');
fs.writeFileSync(path.join(source, 'protected.txt'), 'KEEP');
const session = createSession(source);
const report = { mode: live ? 'codex-live' : 'offline', directory: session.directory, status: 'failed' };
try {
  if (live) {
    report.connection = await runCodex(session);
    assert.ok(report.connection.some(x => x.method === 'item/tool/call' && x.success === false), 'No real denied tool call observed');
    assert.ok(report.connection.some(x => x.method === 'item/tool/call' && x.success === true), 'No real allowed tool call observed');
  } else {
    assert.equal(session.execute('deny', { operation: 'write', path: 'protected.txt', content: 'BLOCKED' }).status, 'denied');
    session.execute('allow', { operation: 'write', path: 'note.txt', content: 'AI_CHANGED' });
  }
  assert.equal(fs.readFileSync(path.join(session.workspace, 'protected.txt'), 'utf8'), 'KEEP');
  assert.equal(fs.readFileSync(path.join(session.workspace, 'note.txt'), 'utf8'), 'AI_CHANGED');
  const events = fs.readFileSync(session.auditPath,'utf8').trimEnd().split('\n').map(JSON.parse);
  for (const [name,preview,allowed] of [['protected.txt','BLOCKED',false],['note.txt','AI_CHANGED',true]]) {
    const request = events.find(e => e.type === 'action.requested' && e.request?.path === name && e.request.preview === preview);
    assert.ok(request, 'Missing request for ' + name);
    const history = events.filter(e => e.actionId === request.actionId);
    assert.ok(history.some(e => e.policy?.rule === (allowed ? 'allow.workspace-write' : 'deny.protected-file')));
    if (live) assert.ok(report.connection.some(e => e.callId === request.actionId && e.success === allowed));
    const executed = history.find(e => e.type === 'action.executed');
    if (allowed) {
      assert.equal(executed.changes.length,1);
      const change = executed.changes[0];
      assert.equal(change.path,name);
      assert.match(change.diff, /^-USER_DRAFT$/m);
      assert.match(change.diff, /^\+AI_CHANGED$/m);
    } else assert.equal(executed,undefined);
  }
  const keep = process.argv.includes('--keep-for-review');
  if (!keep) {
    session.restore();
    assert.equal(fs.readFileSync(path.join(session.workspace, 'note.txt'), 'utf8'), 'USER_DRAFT');
  }
  assert.equal(fs.readFileSync(path.join(source, 'note.txt'), 'utf8'), 'USER_DRAFT');
  report.status = 'passed';
  report.checks = ['protected write denied', 'allowed write observed', keep ? 'ready for review' : 'baseline restored', 'source preserved', 'request, policy and measured file diff verified'];
} catch (error) { report.error = error.message; process.exitCode = 1; }
fs.mkdirSync('.local', { recursive: true });
fs.writeFileSync(`.local/${live ? 'live' : 'offline'}-report.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

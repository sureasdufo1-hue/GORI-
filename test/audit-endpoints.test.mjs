import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { auditEventsForDisplay, changesBetween } from '../src/audit.mjs';
import { listApprovals, requestApproval } from '../src/approval-store.mjs';
import { createSession, fixtureRoot } from '../src/session.mjs';

const githubMarker = 'github_pat_' + 'fixture_'.repeat(6);
const awsMarker = 'ASIA' + 'FIXTURE000000000';
const fromName = 'token-helper.txt';
const original = 'existing fixture';
const cli = fileURLToPath(new URL('../scripts/hook-ai.mjs', import.meta.url));

function fixture(t) {
  const root = fixtureRoot('audit-endpoints-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 30 }));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, fromName), original);
  const session = createSession(source, path.join(root, 'sessions'), { policyVersion: 'file-policy/3' });
  return { source, session };
}

function assertDeniedAudit(session, actionId, marker) {
  const raw = fs.readFileSync(session.auditPath, 'utf8');
  assert.ok(!raw.includes(marker), 'Credential marker must be absent from stored audit');
  const events = raw.trimEnd().split('\n').map(JSON.parse).filter(event => event.actionId === actionId);
  assert.deepEqual(events.map(event => event.type), ['action.requested', 'action.denied']);
  assert.equal(events[1].policy.rule, 'deny.sensitive-argument');
  return events[0].request;
}

test('file actions deny a credential-shaped path before writing it to disk or audit', { skip: process.platform !== 'win32' }, t => {
  const { source, session } = fixture(t);
  const name = githubMarker + '.txt';
  const denied = session.execute('credential-write', { operation: 'write', path: name, content: 'fixture write' });
  assert.equal(denied.status, 'denied');
  assert.equal(fs.existsSync(path.join(session.workspace, name)), false);
  assert.equal(fs.existsSync(path.join(source, name)), false);
  assert.equal(listApprovals(session.directory).approvals.length, 0);
  assert.equal(assertDeniedAudit(session, 'credential-write', githubMarker).path, '[redacted]');

  const allowed = session.execute('ordinary-write', { operation: 'write', path: fromName, content: 'ordinary update' });
  assert.equal(allowed.status, 'executed');
  assert.equal(fs.readFileSync(path.join(session.workspace, fromName), 'utf8'), 'ordinary update');
  assert.equal(fs.readFileSync(path.join(source, fromName), 'utf8'), original);
});

test('rename with a credential-shaped destination is denied before requesting approval', async t => {
  const { source, session } = fixture(t);
  const destination = awsMarker + '.txt';
  const controller = new AbortController();
  const running = session.executeAsync('credential-rename',
    { operation: 'rename', path: fromName, destination }, { signal: controller.signal });
  try {
    assert.equal(listApprovals(session.directory).approvals.length, 0, 'Denied endpoints must never create an approval');
    assert.equal((await running).status, 'denied');
  } finally {
    controller.abort();
    await running.catch(() => {});
  }
  assert.deepEqual(fs.readdirSync(session.workspace), [fromName]);
  assert.equal(fs.readFileSync(path.join(session.workspace, fromName), 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(source, fromName), 'utf8'), original);
  const request = assertDeniedAudit(session, 'credential-rename', awsMarker);
  assert.equal(request.path, fromName);
  assert.equal(request.destination, '[redacted]');
});

test('historical audit display masks credential endpoints and keeps original events intact', () => {
  const from = githubMarker + '.txt';
  const to = awsMarker + '.txt';
  const move = { from, to, sha256: 'fixture-digest' };
  const ordinaryChange = { path: 'sample-plain.txt', diff: '+ordinary addition' };
  const events = [
    { type: 'action.requested', request: { tool: 'controlled_rename', operation: 'rename', path: from, destination: to } },
    { type: 'action.approval_required', move },
    { type: 'action.executed', move, changes: [
      { path: from, diff: '--- a/' + from + '\n-fixture', truncated: false },
      { path: to, omitted: 'binary' },
      ordinaryChange
    ] }
  ];
  const originalBytes = JSON.stringify(events);
  const displayed = auditEventsForDisplay(events);
  for (const marker of [githubMarker, awsMarker]) assert.ok(!JSON.stringify(displayed).includes(marker));
  assert.equal(displayed[0].request.path, '[redacted]');
  assert.equal(displayed[0].request.destination, '[redacted]');
  for (const event of displayed.slice(1)) {
    assert.deepEqual(event.move, { from: '[redacted]', to: '[redacted]', sha256: 'fixture-digest' });
  }
  assert.equal(displayed[2].changes[0].path, '[redacted]');
  assert.equal(displayed[2].changes[0].omitted, 'sensitive');
  assert.equal(displayed[2].changes[0].diff, undefined);
  assert.equal(displayed[2].changes[1].path, '[redacted]');
  assert.deepEqual(displayed[2].changes[2], ordinaryChange);
  assert.equal(JSON.stringify(events), originalBytes);
});

test('audit changes redact a credential-shaped pathname observed independently of a request', () => {
  const content = Buffer.from('observed bytes').toString('base64');
  const changes = changesBetween([], [
    { type: 'file', path: githubMarker + '.txt', content },
    { type: 'file', path: 'sk-renderer-config.txt', content }
  ]);
  assert.ok(!JSON.stringify(changes).includes(githubMarker));
  assert.equal(changes[0].path, '[redacted]');
  assert.equal(changes[0].omitted, 'sensitive');
  assert.equal(changes[0].diff, undefined);
  assert.equal(changes[0].after.bytes, 14);
  assert.equal(changes[1].path, 'sk-renderer-config.txt');
  assert.match(changes[1].diff, /\+observed bytes/);
});

test('approval history and response display mask historic endpoints without rewriting their records', t => {
  const { session } = fixture(t);
  const approvalId = randomUUID();
  requestApproval(session.directory, {
    sessionId: session.id, actionId: 'historic-request', approvalId,
    workspaceHash: 'a'.repeat(64), expiresAt: new Date(Date.now() + 120000).toISOString(),
    request: { operation: 'rename', path: fromName, destination: awsMarker + '.txt' }
  });
  const file = path.join(session.directory, 'approvals', approvalId, 'request.json');
  const raw = fs.readFileSync(file);
  assert.ok(raw.includes(awsMarker), 'The synthetic record must contain a historic endpoint');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'session', ...args], { windowsHide: true, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(awsMarker), 'Approval display must mask the credential');
    return JSON.parse(result.stdout);
  };
  const history = run('approvals', session.directory).approvals[0];
  assert.equal(history.request.destination, '[redacted]');
  assert.equal(history.request.path, fromName);
  const decision = run('deny', session.directory, approvalId);
  assert.equal(decision.status, 'denied');
  assert.equal(decision.request.destination, '[redacted]');
  assert.deepEqual(fs.readFileSync(file), raw);
});

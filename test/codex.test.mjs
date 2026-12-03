import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { createSession, fixtureRoot } from '../src/session.mjs';
import { handleRequest } from '../src/codex.mjs';

test('Codex dynamic tool requests use the real policy and mutation path', t => {
  const root = fixtureRoot('hook-ai-protocol-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'protected.txt'), 'keep');
  const session = createSession(source, path.join(root, 'sessions'));
  const request = (callId, name) => ({ id: callId, method: 'item/tool/call', params: { callId, threadId: 't', turnId: 'r', tool: 'controlled_file', arguments: { operation: 'write', path: name, content: 'AI' } } });
  assert.equal(handleRequest(request('a', 'protected.txt'), session).result.success, false);
  assert.equal(fs.readFileSync(path.join(session.workspace, 'protected.txt'), 'utf8'), 'keep');
  assert.equal(handleRequest(request('b', 'note.txt'), session).result.success, true);
  assert.equal(fs.readFileSync(path.join(session.workspace, 'note.txt'), 'utf8'), 'AI');
  session.restore(); assert.equal(fs.existsSync(path.join(session.workspace, 'note.txt')), false);
});

test('native approval requests are declined and unknown methods fail closed', () => {
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']) {
    assert.equal(handleRequest({ id: 8, method }, {}).result.decision, 'decline');
  }
  assert.equal(handleRequest({ id: 9, method: 'unknown' }, {}).error.code, -32601);
});

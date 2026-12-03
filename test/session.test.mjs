import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createSession, fixtureRoot } from '../src/session.mjs';

function fixture(t) {
  const root = fixtureRoot('hook-ai-test-');
  const source = path.join(root, 'source');
  fs.mkdirSync(source); fs.writeFileSync(path.join(source, 'note.txt'), 'user draft');
  fs.writeFileSync(path.join(source, 'protected.txt'), 'keep');
  // Only delete the temporary directory created by this test.
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, source, session: () => createSession(source, path.join(root, 'sessions')) };
}

test('restores modified, deleted, new files and empty directories without touching source', t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.source, 'empty'));
  const s = f.session();
  assert.equal(s.execute('1', { operation: 'write', path: 'note.txt', content: 'AI' }).status, 'executed');
  s.execute('2', { operation: 'delete', path: 'note.txt' });
  s.execute('3', { operation: 'write', path: 'new.txt', content: 'new' });
  s.restore();
  assert.equal(fs.readFileSync(path.join(s.workspace, 'note.txt'), 'utf8'), 'user draft');
  assert.equal(fs.existsSync(path.join(s.workspace, 'new.txt')), false);
  assert.ok(fs.statSync(path.join(s.workspace, 'empty')).isDirectory());
  assert.equal(fs.readFileSync(path.join(f.source, 'note.txt'), 'utf8'), 'user draft');
  assert.equal(s.status, 'restored');
});

test('denies protected file, traversal, Windows streams and unknown operations before mutation', t => {
  const f = fixture(t); const s = f.session();
  for (const target of ['protected.txt', '../outside.txt', 'C:/outside.txt', 'note.txt:secret', 'a/../note.txt', 'CON', 'note.txt.']) {
    assert.equal(s.execute(target, { operation: 'write', path: target, content: 'bad' }).status, 'denied');
  }
  assert.equal(s.execute('shell', { operation: 'shell', path: 'note.txt' }).status, 'denied');
  assert.equal(fs.readFileSync(path.join(s.workspace, 'protected.txt'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(f.root, 'outside.txt')), false);
});

test('rejects changed replay and never executes identical action twice', t => {
  const s = fixture(t).session(); const a = { operation: 'write', path: 'note.txt', content: 'first' };
  s.execute('same', a); fs.writeFileSync(path.join(s.workspace, 'note.txt'), 'later');
  s.execute('same', a);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'note.txt'), 'utf8'), 'later');
  assert.throws(() => s.execute('same', { ...a, content: 'other' }), /replay/i);
});

test('tampered baseline stops recovery before changing workspace', t => {
  const s = fixture(t).session(); s.execute('1', { operation: 'write', path: 'note.txt', content: 'AI' });
  fs.writeFileSync(s.baselinePath, '{}');
  assert.throws(() => s.restore(), /integrity/i);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'note.txt'), 'utf8'), 'AI');
});

test('audit failure blocks mutation', t => {
  const s = fixture(t).session(); fs.unlinkSync(s.auditPath); fs.mkdirSync(s.auditPath);
  assert.throws(() => s.execute('1', { operation: 'write', path: 'note.txt', content: 'AI' }));
  assert.equal(fs.readFileSync(path.join(s.workspace, 'note.txt'), 'utf8'), 'user draft');
});

test('invalid baseline prevents new mutations, not just recovery', t => {
  const s = fixture(t).session(); fs.writeFileSync(s.baselinePath, '{}');
  assert.throws(() => s.execute('1', { operation: 'write', path: 'note.txt', content: 'AI' }), /integrity/i);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'note.txt'), 'utf8'), 'user draft');
});

test('rejects linked directories at session creation', t => {
  const f = fixture(t); const other = path.join(f.root, 'other'); fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(f.source, 'link'), 'junction');
  assert.throws(() => f.session(), /link/i);
});

test('rejects source and session storage overlap', t => {
  const f = fixture(t);
  assert.throws(() => createSession(f.source, path.join(f.source, 'sessions')), /overlap/i);
});

test('preserves staged, unstaged and untracked source state', t => {
  const f = fixture(t); const git = (...args) => execFileSync('git', ['-C', f.source, ...args]);
  git('init', '-q'); git('add', 'note.txt');
  fs.writeFileSync(path.join(f.source, 'note.txt'), 'unstaged draft');
  const before = git('status', '--porcelain=v1').toString(); const index = git('show', ':note.txt').toString();
  const s = f.session(); s.execute('1', { operation: 'write', path: 'note.txt', content: 'AI' }); s.restore();
  assert.equal(git('status', '--porcelain=v1').toString(), before);
  assert.equal(git('show', ':note.txt').toString(), index);
  assert.equal(fs.readFileSync(path.join(s.workspace, 'note.txt'), 'utf8'), 'unstaged draft');
  assert.equal(fs.existsSync(path.join(s.workspace, '.git')), false);
});

test('rejects protected source and storage in temp before creating session files', t => {
  const f = fixture(t);
  const unsafe = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-ai-negative-'));
  t.after(() => fs.rmSync(unsafe, { recursive: true, force: true }));
  const storage = path.join(f.root, 'sessions');
  assert.throws(() => createSession(unsafe, storage), /writable root/);
  assert.equal(fs.existsSync(storage), false);
  assert.throws(() => createSession(f.source, path.join(unsafe, 'sessions')), /writable root/);
  assert.deepEqual(fs.readdirSync(unsafe), []);
});

test('rejects additional writable roots overlapping source or metadata, including junction aliases', t => {
  const f = fixture(t);
  const link = path.join(f.root, 'alias');
  fs.symlinkSync(f.source, link, 'junction');
  const storage = path.join(f.root, 'sessions');
  for (const writable of [link, path.join(f.source, 'nested'), storage, f.root]) {
    assert.throws(() => createSession(f.source, storage, { writableRoots: [writable] }), /writable root/);
    assert.equal(fs.existsSync(storage), false);
  }
});


test('audit joins requested file, policy and measured diff, distinguishing denial and no change', t => {
  const s = fixture(t).session();
  const execute = (id,name,content) => s.execute(id,{operation:'write',path:name,content});
  execute('deny','protected.txt','blocked');
  execute('add','new.txt','first\n');
  execute('same','new.txt','first\n');
  execute('modify','new.txt','second\n');
  s.execute('delete',{operation:'delete',path:'new.txt'});
  execute('secret','api-token.txt','demo-secret-contents');
  const raw = fs.readFileSync(s.auditPath,'utf8');
  assert.ok(!raw.includes('demo-secret-contents'));
  const events = raw.trim().split('\n').map(JSON.parse);
  const event = (id,type) => events.find(e=>e.actionId===id && e.type===type);
  assert.equal(event('deny','action.requested').request.path,'protected.txt');
  assert.equal(event('deny','action.denied').policy.rule,'deny.protected-file');
  assert.equal(event('deny','action.executed'),undefined);
  assert.equal(event('add','action.allowed').policy.rule,'allow.workspace-write');
  assert.equal(event('add','action.executed').changes[0].kind,'added');
  assert.deepEqual(event('same','action.executed').changes,[]);
  assert.match(event('modify','action.executed').changes[0].diff,/-first\n\+second/);
  assert.equal(event('delete','action.executed').changes[0].after,null);
  assert.equal(event('secret','action.executed').changes[0].omitted,'sensitive');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const preload = new URL('../scripts/storage-exhaustion-gate.mjs', import.meta.url).href;

function fixture(t, phase, timeoutMs = 10000) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'hookai-storage-gate-'));
  const storage = path.join(root, 'sessions');
  const control = path.join(root, 'control');
  fs.mkdirSync(storage);
  fs.mkdirSync(control);
  let worker, closed, stderr = '';
  t.after(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill();
    await closed;
    assert.equal(path.dirname(fs.realpathSync.native(root)), temp);
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root, storage, control,
    launch(source, ...args) {
      const env = { ...process.env, HOOKAI_STORAGE_GATE: JSON.stringify({ phase, storage, control, timeoutMs }) };
      worker = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e', source, ...args],
        { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      closed = once(worker, 'close');
      worker.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    },
    async ready() {
      const deadline = performance.now() + 5000;
      const marker = path.join(control, 'ready.json');
      while (!fs.existsSync(marker) && worker.exitCode === null && performance.now() < deadline) await delay(15);
      assert.ok(fs.existsSync(marker), 'Expected the selected write to reach the gate. ' + stderr);
      return JSON.parse(fs.readFileSync(marker, 'utf8'));
    },
    release(ready) { fs.writeFileSync(path.join(control, 'release'), ready.nonce, { flag: 'wx' }); },
    async result(expectedExit) {
      const [code] = await closed;
      assert.equal(code, expectedExit, stderr);
      return JSON.parse(fs.readFileSync(path.join(control, 'result.json'), 'utf8'));
    }
  };
}

const baselineWrite = `import {writeFileSync} from 'node:fs';
for (const target of process.argv.slice(1)) writeFileSync(target,'[{"fixture":true}]\\n',{flag:'wx',flush:true});`;

test('T03 pauses only a scoped baseline write and resumes the unchanged write', async t => {
  const f = fixture(t, 'T03');
  const staged = fs.mkdtempSync(path.join(f.storage, '.creating-'));
  const outside = fs.mkdtempSync(path.join(f.root, '.creating-'));
  const file = path.join(staged, 'baseline.json');
  const other = path.join(outside, 'baseline.json');
  f.launch(baselineWrite, other, file);
  const ready = await f.ready();
  assert.equal(ready.phase, 'T03');
  assert.equal(ready.path, file);
  assert.equal(ready.beforeBytes, 0);
  assert.equal(ready.requestedBytes, Buffer.byteLength('[{"fixture":true}]\n'));
  assert.ok(fs.existsSync(other));
  assert.equal(fs.existsSync(file), false);
  f.release(ready);
  const result = await f.result(0);
  assert.equal(result.nonce, ready.nonce);
  assert.equal(result.outcome, 'returned');
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(other, 'utf8'));
});

test('T04 pauses only the completion audit line and resumes the unchanged append', async t => {
  const f = fixture(t, 'T04');
  const directory = path.join(f.storage, '12345678-1234-1234-1234-123456789abc');
  fs.mkdirSync(directory);
  const file = path.join(directory, 'audit.jsonl');
  const allowed = '{"type":"action.allowed","actionId":"fixture"}\n';
  const executed = '{"type":"action.executed","actionId":"fixture"}\n';
  f.launch(`import {appendFileSync} from 'node:fs';
for (const line of process.argv.slice(2)) appendFileSync(process.argv[1],line,{flush:true});`, file, allowed, executed);
  const ready = await f.ready();
  assert.equal(ready.phase, 'T04');
  assert.equal(ready.path, file);
  assert.equal(ready.actionId, 'fixture');
  assert.equal(ready.beforeBytes, Buffer.byteLength(allowed));
  assert.equal(ready.requestedBytes, Buffer.byteLength(executed));
  assert.equal(fs.readFileSync(file, 'utf8'), allowed);
  f.release(ready);
  assert.equal((await f.result(0)).outcome, 'returned');
  assert.equal(fs.readFileSync(file, 'utf8'), allowed + executed);
});

test('the coordination gate records and propagates an error returned by the original filesystem call', async t => {
  const f = fixture(t, 'T03');
  const file = path.join(fs.mkdtempSync(path.join(f.storage, '.creating-')), 'baseline.json');
  f.launch(baselineWrite, file);
  const ready = await f.ready();
  fs.writeFileSync(file, 'existing bytes', { flag: 'wx' });
  f.release(ready);
  const result = await f.result(1);
  assert.equal(result.nonce, ready.nonce);
  assert.equal(result.outcome, 'threw');
  assert.equal(result.error.code, 'EEXIST');
  assert.equal(result.error.syscall, 'open');
  assert.equal(fs.readFileSync(file, 'utf8'), 'existing bytes');
});

test('a missing release marker times out without invoking the selected write', async t => {
  const f = fixture(t, 'T03', 500);
  const file = path.join(fs.mkdtempSync(path.join(f.storage, '.creating-')), 'baseline.json');
  f.launch(baselineWrite, file);
  const ready = await f.ready();
  const result = await f.result(1);
  assert.equal(result.nonce, ready.nonce);
  assert.equal(result.outcome, 'gate-timeout');
  assert.equal(fs.existsSync(file), false);
});

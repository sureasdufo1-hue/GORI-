// Test-only preload. The operator controls the separate disposable volume.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

const setting = process.env.HOOKAI_STORAGE_GATE;
delete process.env.HOOKAI_STORAGE_GATE;
const { phase, storage, control, timeoutMs = 120000 } = JSON.parse(setting ?? 'null') ?? {};
if (!['T03', 'T04'].includes(phase) || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600000) {
  throw new Error('Set HOOKAI_STORAGE_GATE with phase T03 or T04 and a bounded timeoutMs');
}

for (const directory of [storage, control]) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) ||
      fs.realpathSync.native(directory) !== directory || !fs.lstatSync(directory).isDirectory()) {
    throw new Error('Storage and control must name existing canonical directories');
  }
}

function includesPath(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

if (includesPath(storage, control) || includesPath(control, storage) || fs.readdirSync(control).length) {
  throw new Error('Use an empty private control directory separate from session storage');
}

const writeMarker = fs.writeFileSync;
const operation = phase === 'T03' ? 'writeFileSync' : 'appendFileSync';
const original = fs[operation];
const releaseFile = path.join(control, 'release');
const pause = new Int32Array(new SharedArrayBuffer(4));

function publish(name, report) {
  const temporary = path.join(control, name + '.pending');
  writeMarker(temporary, JSON.stringify(report) + '\n', { flag: 'wx', flush: true });
  fs.renameSync(temporary, path.join(control, name));
}

function releaseMatches(nonce) {
  const info = fs.lstatSync(releaseFile, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile() || info.size > 128) throw new Error('Invalid storage gate release marker');
  return fs.readFileSync(releaseFile, 'utf8').trim() === nonce;
}

function selectedWrite(file, text, options) {
  if (typeof file !== 'string' || typeof text !== 'string' || options?.flush !== true) return;
  const directory = path.dirname(file);
  if (path.dirname(directory) !== storage) return;
  if (phase === 'T03') {
    if (file === path.join(directory, 'baseline.json') && /^\.creating-[A-Za-z0-9]{6}$/.test(path.basename(directory)) &&
        options.flag === 'wx') return {};
    return;
  }
  if (file !== path.join(directory, 'audit.jsonl') ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(path.basename(directory))) return;
  let event;
  try { event = JSON.parse(text); }
  catch { return; }
  if (event?.type === 'action.executed' && typeof event.actionId === 'string') return { actionId: event.actionId };
}

function recordResult(report) {
  try { publish('result.json', report); }
  catch (error) {
    try {
      fs.writeSync(2, 'Unable to persist storage gate result: ' + error.code + '\n' + JSON.stringify(report) + '\n');
    } catch { /* Preserve the filesystem call's result even if diagnostics also fail. */ }
  }
}

fs[operation] = function (...args) {
  const [file, text, options] = args;
  const selection = selectedWrite(file, text, options);
  if (!selection) return Reflect.apply(original, this, args);
  fs[operation] = original;
  syncBuiltinESMExports();

  const ready = { phase, nonce: randomUUID(), path: file, operation,
    beforeBytes: fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0,
    requestedBytes: Buffer.byteLength(text), ...selection };
  publish('ready.json', ready);

  const deadline = performance.now() + timeoutMs;
  while (!releaseMatches(ready.nonce)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      recordResult({ ...ready, outcome: 'gate-timeout' });
      throw new Error('Storage gate timed out waiting for its release marker');
    }
    Atomics.wait(pause, 0, 0, Math.min(50, remaining));
  }

  let result;
  try { result = Reflect.apply(original, this, args); }
  catch (error) {
    recordResult({ ...ready, outcome: 'threw', error: { code: error.code, errno: error.errno, syscall: error.syscall } });
    throw error;
  }
  recordResult({ ...ready, outcome: 'returned' });
  return result;
};
syncBuiltinESMExports();

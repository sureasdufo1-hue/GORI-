import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('a fresh process restores a partially rewritten workspace and preserves both Git versions', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/crash-probe.mjs', import.meta.url))], { timeout: 30000 });
});

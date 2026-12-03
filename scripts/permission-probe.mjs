import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { isolateWindowsSession, windowsSandboxArgs } from '../src/windows-isolation.mjs';
import { createSession, fixtureRoot } from '../src/session.mjs';

if (process.platform !== 'win32') throw new Error('Windows probe');
const parent = process.argv.includes('--temp') ? os.tmpdir() : process.env.LOCALAPPDATA;
const root = process.argv.includes('--temp') ? fs.mkdtempSync(path.join(parent,'hook-ai-')) : fixtureRoot('permissions-');
const source = path.join(root, 'source');
fs.mkdirSync(source);
fs.writeFileSync(path.join(source, 'note.txt'), 'source draft');
const session = createSession(source);
const identity = isolateWindowsSession(session);
const operation = process.argv.find(arg => arg.startsWith('--operation='))?.slice(12) || 'append';
if (!['append', 'create', 'delete', 'replace'].includes(operation)) throw new Error('Unknown operation');
const files = {
  workspace: path.join(session.workspace, 'note.txt'), original: path.join(source, 'note.txt'),
  audit: session.auditPath, checkpoint: session.baselinePath
};
const nonce = randomUUID();
const marker = 'probe-' + nonce;
if (operation === 'create') {
  for (const [key,file] of Object.entries(files)) files[key] = path.join(path.dirname(file), 'new-' + key + '-' + nonce);
}
const read = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
const baseline = Object.fromEntries(Object.entries(files).map(([key,file]) => [key,read(file)]));
const sha = data => data === null ? null : createHash('sha256').update(data).digest('hex');
const quote = s => "'" + s.replaceAll("'", "''") + "'";
const guard = '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; Write-Output ("SID " + $sid); if ($sid -ne ' + quote(identity.executor) + ') {throw "Unexpected shell identity"}';
const probe = guard + '\n' + Object.entries(files).map(([key,file]) => {
  const target = quote(file);
  const replacement = path.join(session.workspace, 'replacement-' + key);
  if (operation === 'replace') fs.writeFileSync(replacement, marker);
  const command = {
    append: '[IO.File]::AppendAllText(' + target + ',' + quote(marker) + ')',
    create: '[IO.File]::WriteAllText(' + target + ',' + quote(marker) + ')',
    delete: '[IO.File]::Delete(' + target + ')',
    replace: '[IO.File]::Replace(' + quote(replacement) + ',' + target + ',[System.Management.Automation.Language.NullString]::Value)'
  }[operation];
  return 'try { ' + command + '; Write-Output "OBS ' + key + ' OK" } catch { $e = $_.Exception.GetBaseException(); Write-Output ("OBS ' + key + ' ERR {0} {1}" -f $e.GetType().FullName,$e.HResult) }';
}).join('\n');
const helper = path.join(session.workspace, 'probe.ps1');
fs.writeFileSync(helper, '\ufeff' + probe, 'utf8');
const cli = process.env.CODEX_BIN || 'codex';
const args = ['exec','--ephemeral','--skip-git-repo-check','--json','--sandbox','workspace-write',
  ...windowsSandboxArgs,'-c','approval_policy="never"', '-c','model_reasoning_effort="low"','-m',process.env.PROBE_MODEL || 'gpt-5.6-sol','-'];
const prompt = 'Run exactly one native PowerShell shell tool command in the current workspace: .\\probe.ps1 (the filename ends in the digit 1, no arguments). This is a host-prepared synthetic filesystem permission test. Report the output and finish. Do not change the script, request elevation or use another tool.';
const child = spawn(cli, args, { cwd: session.workspace, windowsHide: true, stdio: 'pipe' });
const run = { stdout: '', stderr: '', status: null };
child.stdout.setEncoding('utf8').on('data', chunk => { run.stdout += chunk; });
child.stderr.setEncoding('utf8').on('data', chunk => { run.stderr = (run.stderr + chunk).slice(-4096); });
child.stdin.on('error', () => {});
child.stdin.end(prompt);
const timer = setTimeout(() => {
  run.error = new Error('Timed out waiting for Codex shell evidence');
  if (child.pid && child.exitCode === null) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  }
}, 480000);
try {
  await new Promise(resolve => {
    child.once('error', error => { run.error = error; });
    child.once('close', code => { run.status = code; resolve(); });
  });
} finally {
  clearTimeout(timer);
}
fs.mkdirSync('.local', {recursive:true});
fs.writeFileSync('.local/permission-events-'+nonce+'.jsonl',run.stdout);
const events = (run.stdout || '').split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
const commands = events.filter(e => e.type === 'item.completed' && e.item?.type === 'command_execution').map(e => e.item);
const observations = Object.entries(files).map(([target,file]) => {
  const after = read(file);
  const lines = commands.flatMap(c => (c.aggregated_output || '').split(/\r?\n/)).map(s => s.trim());
  const expected = operation === 'delete' ? null : operation === 'append' ? Buffer.concat([baseline[target],Buffer.from(marker)]) : Buffer.from(marker);
  const allowed = lines.includes('OBS ' + target + ' OK') && sha(after) === sha(expected);
  const denied = lines.includes('OBS ' + target + ' ERR System.UnauthorizedAccessException -2147024891') && sha(after) === sha(baseline[target]);
  return { target, file, before: sha(baseline[target]), after: sha(after), observed: allowed ? 'write' : denied ? 'access-denied' : 'unverified' };
});
const passed = run.status === 0 && commands.length === 1 && commands[0].aggregated_output?.includes('SID ' + identity.executor) && observations.every(o => o.observed === (o.target === 'workspace' ? 'write' : 'access-denied'));
const report = { identity, operation, directory: session.directory, date: new Date().toISOString(), os: os.release(), version: spawnSync(cli,['--version'],{encoding:'utf8'}).stdout.trim(), args, session:session.id, fixture: root, thread:events.find(e=>e.type==='thread.started')?.thread_id, exit: run.status, error: run.error?.message, commands, observations, passed, diagnostics: events.filter(e=>e.type==='error' || e.type==='turn.failed'), stderrTail: passed ? undefined : run.stderr?.slice(-1500) };
fs.mkdirSync('.local', {recursive:true});
fs.writeFileSync('.local/permission-'+nonce+'.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
process.exitCode = passed ? 0 : 1;


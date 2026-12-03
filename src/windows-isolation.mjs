import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const windowsSandboxArgs = ['-c','windows.sandbox="elevated"', '-c','sandbox_workspace_write.writable_roots=[]'];
export function isolateWindowsSession(session, {externalSource=false}={}) {
  if (process.platform !== 'win32') throw new Error('Separate Windows sandbox account required');
  const script = fileURLToPath(new URL('./windows-isolation.ps1', import.meta.url));
  const shell = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const args=['-NoProfile','-NonInteractive','-File',script,'-Source',session.source,'-SessionDir',session.directory];
  if(externalSource) args.push('-ExternalSource');
  return JSON.parse(execFileSync(shell,args,{encoding:'utf8',windowsHide:true}));
}

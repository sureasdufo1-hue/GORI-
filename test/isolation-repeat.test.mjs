import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createSession,fixtureRoot} from '../src/session.mjs';
import {isolateWindowsSession} from '../src/windows-isolation.mjs';

test('rechecking established isolation preserves original file change time',{skip:process.platform!=='win32'},t=>{
  const root=fixtureRoot('repeat-isolation-'),source=path.join(root,'source');
  fs.mkdirSync(source);
  const file=path.join(source,'a.txt');
  fs.writeFileSync(file,'user draft');
  const session=createSession(source,path.join(root,'sessions'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  isolateWindowsSession(session);
  const before=fs.statSync(file,{bigint:true});
  isolateWindowsSession(session);
  const after=fs.statSync(file,{bigint:true});
  assert.equal(after.ctimeNs,before.ctimeNs);
  assert.equal(after.ino,before.ino);
  assert.equal(fs.readFileSync(file,'utf8'),'user draft');
});

import {execFileSync} from 'node:child_process';
test('a self-only source deny is upgraded to protect descendants',{skip:process.platform!=='win32'},t=>{
  const root=fixtureRoot('inherit-isolation-'),source=path.join(root,'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source,'a.txt'),'user draft');
  const session=createSession(source,path.join(root,'sessions'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const setup=path.join(root,'set-self-deny.ps1');
  fs.writeFileSync(setup,`param($Source)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
$acl=Get-Acl -LiteralPath $Source
foreach($name in 'CodexSandboxOffline','CodexSandboxOnline'){
  $sid=(Get-LocalUser -Name $name).SID
  $rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership','None','None','Deny')
  $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $Source -AclObject $acl
`);
  const shell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  execFileSync(shell,['-NoProfile','-NonInteractive','-File',setup,source],{windowsHide:true});
  // The normal entry point validates the inherited denies on every source child.
  assert.doesNotThrow(()=>isolateWindowsSession(session));
});

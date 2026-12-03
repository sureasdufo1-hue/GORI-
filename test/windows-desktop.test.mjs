import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {fixtureRoot} from '../src/session.mjs';
import {packageManifest} from '../scripts/launch-installed.mjs';

const repo=fileURLToPath(new URL('../',import.meta.url));
const installer=path.join(repo,'scripts','install.mjs');
const windows={skip:process.platform!=='win32'};

test('desktop setup entry is covered by the release manifest',windows,()=>{
  const manifest=packageManifest(repo);
  assert.ok(manifest.files.some(entry=>entry.path==='HookAI-Setup.cmd'),
    'The double-click setup file must be included in the verified package');
  assert.ok(manifest.files.some(entry=>entry.path==='HookAI-Open.cmd'));
});

test('desktop installer creates an isolated start shortcut and reopens the same manager',windows,async t=>{
  const root=fixtureRoot('desktop-test-');
  const env={...process.env,LOCALAPPDATA:path.join(root,'local'),APPDATA:path.join(root,'roaming')};
  const children=[];
  t.after(async()=>{
    for(const {child,closed} of children) {
      if(child.exitCode===null && child.signalCode===null) child.kill();
      await closed;
    }
    fs.rmSync(root,{recursive:true,force:true,maxRetries:4,retryDelay:50});
  });
  const result=spawnSync(process.execPath,[installer,'--desktop'],{
    env,windowsHide:true,encoding:'utf8',timeout:90000});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  const installed=JSON.parse(result.stdout);
  assert.equal(installed.shortcut,path.join(env.APPDATA,'Microsoft','Windows','Start Menu','Programs','HookAI.lnk'));
  assert.ok(fs.statSync(installed.shortcut).isFile());
  assert.deepEqual(fs.readFileSync(path.join(installed.root,'HookAI-Open.cmd')),fs.readFileSync(path.join(repo,'HookAI-Open.cmd')));
  const describe=String.raw`
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$link=(New-Object -ComObject WScript.Shell).CreateShortcut($env:HOOKAI_TEST_SHORTCUT)
[pscustomobject]@{target=$link.TargetPath;arguments=$link.Arguments;directory=$link.WorkingDirectory} | ConvertTo-Json -Compress
`;
  const powershell=path.join(env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const shortcut=spawnSync(powershell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(describe,'utf16le').toString('base64')],{
    env:{...env,HOOKAI_TEST_SHORTCUT:installed.shortcut},windowsHide:true,encoding:'utf8',timeout:10000});
  assert.ifError(shortcut.error);assert.equal(shortcut.status,0,shortcut.stderr);
  const entry=JSON.parse(shortcut.stdout);
  assert.equal(path.basename(entry.target).toLowerCase(),'cmd.exe');
  assert.equal(entry.arguments,'/d /c HookAI-Open.cmd');
  assert.equal(entry.directory,installed.root);

  const module=pathToFileURL(path.join(installed.directory,'src','windows-desktop.mjs')).href;
  const fixture=`import {openDesktop} from ${JSON.stringify(module)};
const installed = JSON.parse(process.argv[1]);
const result = await openDesktop(installed, {openBrowser: async url=>console.log(url),checkReadiness:async()=>[]});
console.log(JSON.stringify({url:result.url,reused:result.reused}));`;
  function start(release=installed) {
    const child=spawn(process.execPath,['--input-type=module','-e',fixture,JSON.stringify(release)],{
      env,windowsHide:true,stdio:['ignore','pipe','pipe']});
    const closed=new Promise(resolve=>child.once('close',resolve));
    children.push({child,closed});
    const details=new Promise((resolve,reject)=>{
      let out='',err='';
      const timer=setTimeout(()=>reject(new Error('Desktop did not open: '+err)),20000);
      child.stderr.on('data',data=>err+=data);
      child.stdout.on('data',data=>{
        out+=data;
        const line=out.trim().split('\n').find(line=>line.startsWith('{'));
        if(!line) return;
        try { const value=JSON.parse(line);clearTimeout(timer);resolve(value); } catch {}
      });
      child.once('error',error=>{clearTimeout(timer);reject(error);});
      child.once('close',code=>{clearTimeout(timer);reject(new Error('Desktop process exited '+code+': '+err));});
    });
    return {child,closed,details};
  }
  const first=start();
  const initial=await first.details;
  assert.match(initial.url,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(initial.reused,false);
  const reopened=start();
  assert.deepEqual(await reopened.details,{url:initial.url,reused:true});
  assert.equal(await reopened.closed,0);
  assert.equal(first.child.exitCode,null);
  const status=await fetch(initial.url+'/api/sessions');
  assert.deepEqual(await status.json(),{sessions:[]});
});

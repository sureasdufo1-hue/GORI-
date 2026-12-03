import fs from 'node:fs';
import path from 'node:path';
import {safeRelativePath} from './scope.mjs';
import {snapshot} from './session.mjs';

const projectTestExtension=/\.(?:js|mjs|cjs)$/i;

function removeOwnedTree(target) {
  const stat=fs.lstatSync(target,{throwIfNoEntry:false});
  if(!stat) return;
  if(!stat.isDirectory() || stat.isSymbolicLink()) {
    fs.unlinkSync(target);
    return;
  }
  if(fs.realpathSync.native(target)!==target) throw new Error('Unexpected project test directory alias');
  for(const name of fs.readdirSync(target)) removeOwnedTree(path.join(target,name));
  fs.rmdirSync(target);
}

export async function testProjectSnapshot(directory,entries,requestedPath) {
  const selected=entries.find(entry=>entry.path===requestedPath && entry.type==='file');
  if(!safeRelativePath(requestedPath) || !projectTestExtension.test(requestedPath) || !selected) {
    throw new Error('Expected a project test file (.js, .mjs or .cjs) in the captured workspace');
  }
  const base={path:requestedPath,tool:'node:test'};
  if(process.platform!=='win32') return {...base,status:'unavailable',reason:'platform-unsupported'};
  if(entries.some(entry=>!safeRelativePath(entry.path))) return {...base,status:'unavailable',reason:'unsafe-snapshot'};
  directory=fs.realpathSync.native(directory);
  const runDirectory=fs.mkdtempSync(path.join(directory,'test-run-'));
  const workspace=path.join(runDirectory,'workspace'),scratch=path.join(runDirectory,'scratch');
  const captured=JSON.stringify(entries);
  const sameSnapshot=()=>JSON.stringify(snapshot(workspace))===captured;
  let stopped=true,profileRemoved=true,result;
  try {
    fs.mkdirSync(workspace);
    fs.mkdirSync(scratch);
    for(const entry of entries) {
      const target=path.join(workspace,entry.path);
      if(entry.type==='directory') fs.mkdirSync(target);
      else fs.writeFileSync(target,Buffer.from(entry.content,'base64'),{flag:'wx'});
    }
    if(!sameSnapshot()) throw new Error('Project test copy failed verification');
    const {runProjectTestContainer}=await import('./project-test-runner/index.mjs');
    stopped=false;profileRemoved=false;
    const response=await runProjectTestContainer({runDirectory,workspace,scratch,testPath:path.join(workspace,requestedPath)});
    stopped=response?.processTreeStopped===true;
    profileRemoved=response?.profileRemoved===true;
    const isolated=response?.appContainer===true && response?.lowPrivilege===true && response?.isolation==='appcontainer-offline' && profileRemoved;
    if(stopped && !sameSnapshot()) result={...base,status:'unavailable',reason:'test-copy-changed',processTreeStopped:true};
    else if(isolated && stopped && (response.status==='passed' && response.exitCode===0 ||
        response.status==='failed' && response.exitCode===1)) {
      result={...base,status:response.status,exitCode:response.exitCode,appContainer:true,lowPrivilege:true,
        isolation:response.isolation,processTreeStopped:true,profileRemoved:true};
    } else {
      const reason=response?.status==='unavailable' && typeof response.reason==='string' &&
        /^[a-z0-9_-]{1,64}$/i.test(response.reason) ? response.reason.toLowerCase().replaceAll('_','-') : 'isolation-unconfirmed';
      result={...base,status:'unavailable',reason,...(stopped&&{processTreeStopped:true})};
    }
  } catch {
    result={...base,status:'unavailable',reason:'test-launch-unavailable',...(stopped&&{processTreeStopped:true})};
  }
  if(stopped && profileRemoved && path.dirname(runDirectory)===directory && path.basename(runDirectory).startsWith('test-run-')) {
    try { removeOwnedTree(runDirectory); }
    catch { result.artifactsRetained=true; }
  } else result.artifactsRetained=true;
  return result;
}

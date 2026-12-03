import fs from 'node:fs';
import {previewAcceptedCommit,reviewOrCommit} from './review.mjs';
import {applyCommit,recoverApply} from './apply.mjs';

function execute(action,directory,value,extra) {
  switch(action) {
    case 'review': {
      const {patch,...review}=reviewOrCommit(directory,undefined,{includeFiles:true});
      return {...review,patch:patch.toString('utf8')};
    }
    case 'commit-preview': {
      const {patch,...preview}=previewAcceptedCommit(directory,value);
      return {...preview,patch:patch.toString('utf8')};
    }
    case 'commit': return reviewOrCommit(directory,value);
    case 'apply': {
      const paths=extra!==undefined?JSON.parse(extra):undefined;
      return applyCommit(directory,value,{paths});
    }
    case 'recover-apply': return recoverApply(directory);
    default: throw new Error('Unknown background session operation');
  }
}

function run(action,directory,value,extra) {
  try {
    if(fs.realpathSync.native(directory)!==directory) throw new Error('Session storage aliases and links are not supported');
    // Keep validation, locks and durable updates together in the worker.
    return {ok:true,result:execute(action,directory,value,extra)};
  } catch(error) {
    const conflict=action==='apply' && Array.isArray(error.applyConflicts);
    const failure=conflict?{code:'APPLY_CONFLICT',details:{conflicts:error.applyConflicts}}:{code:error.code};
    return {ok:false,error:{message:error.message,...failure}};
  }
}

if(process.connected) {
  const report=run(process.argv[2],process.argv[3],process.argv[4],process.argv[5]);
  // The operation's locks and journal govern its outcome even if a client disconnects.
  if(process.connected) process.send(report,error=>{
    if(error) process.exitCode=1;
    if(process.connected) process.disconnect();
  });
}

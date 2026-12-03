import fs from 'node:fs';

const help=`HookAI manages an isolated Codex session and reviewed changes.

Usage
  node scripts/hook-ai.mjs project inspect <source>
  node scripts/hook-ai.mjs project list
  node scripts/hook-ai.mjs project save <source> [--scope-file <file>]
  node scripts/hook-ai.mjs project remove <saved-id>
  node scripts/hook-ai.mjs session plan <source> [--scope-file <file>]
  node scripts/hook-ai.mjs session start <source> --request-file <file> [--storage <directory>] [--scope-file <file>] [--plan-id <id>]
  node scripts/hook-ai.mjs session list [--storage <directory>]
  node scripts/hook-ai.mjs session prune [--storage <directory>] [--older-than-days <days>] [--keep-latest <count>] [--dry-run] [--include-unreviewed]
  node scripts/hook-ai.mjs session status <session-directory>
  node scripts/hook-ai.mjs session stop <session-directory>
  node scripts/hook-ai.mjs session restore <session-directory>
  node scripts/hook-ai.mjs session approvals <session-directory>
  node scripts/hook-ai.mjs session approve <session-directory> <approval-id>
  node scripts/hook-ai.mjs session deny <session-directory> <approval-id>
  node scripts/hook-ai.mjs session audit <session-directory>
  node scripts/hook-ai.mjs session check <session-directory>
  node scripts/hook-ai.mjs session test <session-directory> <relative-test-file>
  node scripts/hook-ai.mjs session review <session-directory>
  node scripts/hook-ai.mjs session commit <session-directory> <review-id>
  node scripts/hook-ai.mjs session apply <session-directory> <commit-id> [--paths <file1,file2>]
  node scripts/hook-ai.mjs session recover-apply <session-directory>
  node scripts/hook-ai.mjs session review-conflict <session-directory> <file>
  node scripts/hook-ai.mjs session resolve-conflict <session-directory> <file> <keep|restore> <review-id>

start waits for Codex to finish. Read the session.created JSON line on stderr
for the session directory. Use stop from another terminal or press Ctrl-C to
stop an active session. Windows start keeps session storage under HookAI.
Ordinary Git folders outside HookAI must pass a Windows access check.

Commands write one JSON result to stdout. review includes its patch as text.
Errors and startup events are JSON on stderr. Exit codes are 0 for success,
1 for an error and 2 when recover-apply leaves conflicts to review.
The existing scripts/audit.mjs and scripts/session-git.mjs provide text views.
`;

function usageError(message) {
  throw new Error(message+'. Run node scripts/hook-ai.mjs --help for usage');
}

function readOptions(args,allowed) {
  const options={};
  for(let index=0;index<args.length;index+=2) {
    const name=args[index],value=args[index+1];
    if(!allowed.includes(name) || Object.hasOwn(options,name) || !value || value.startsWith('--')) {
      usageError('Invalid option '+JSON.stringify(name));
    }
    options[name]=value;
  }
  return options;
}

function exactArguments(args,count) {
  if(args.length!==count || args.some(value=>!value || value.startsWith('--'))) {
    usageError('Expected '+count+' positional argument'+(count===1?'':'s'));
  }
}

async function start(args) {
  if(!args[0] || args[0].startsWith('--')) usageError('Expected a source directory');
  const options=readOptions(args.slice(1),['--request-file','--storage','--scope-file','--plan-id']);
  if(!options['--request-file']) usageError('session start requires --request-file');
  const request=fs.readFileSync(options['--request-file'],'utf8').replace(/^\uFEFF/,'');
  if(!request.trim()) usageError('Request file is empty');
  const {startSession}=await import('../src/operator-session.mjs');
  const controller=new AbortController();
  const interrupt=()=>controller.abort();
  process.on('SIGINT',interrupt);
  process.on('SIGTERM',interrupt);
  try {
    const result=await startSession(args[0],request,{
      storage:options['--storage'],signal:controller.signal,
      planId:options['--plan-id'],scope:readScope(options['--scope-file']),
      onCreated:status=>process.stderr.write(JSON.stringify({event:'session.created',...status})+'\n')
    });
    if(['failed','blocked','recovery_failed','recovery-pending'].includes(result.status)) process.exitCode=1;
    return result;
  } finally {
    process.removeListener('SIGINT',interrupt);
    process.removeListener('SIGTERM',interrupt);
  }
}

function readScope(file) {
  if(!file) return undefined;
  const stat=fs.statSync(file);
  if(!stat.isFile() || stat.size>128*1024) throw new Error('Scope file must be a JSON file of up to 128 KiB');
  return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
}

async function execute(command,args) {
  switch(command) {
    case 'start': return start(args);
    case 'plan': {
      if(!args[0] || args[0].startsWith('--')) usageError('Expected a source directory');
      const options=readOptions(args.slice(1),['--scope-file']);
      const {previewScope}=await import('../src/session.mjs');
      return previewScope(args[0],readScope(options['--scope-file']));
    }
    case 'list': {
      const options=readOptions(args,['--storage']);
      const {listSessions}=await import('../src/operator-session.mjs');
      return {sessions:await listSessions(options['--storage'])};
    }
    case 'prune': {
      const options={};
      for(let index=0;index<args.length;index++) {
        const name=args[index];
        if(name==='--dry-run' || name==='--include-unreviewed') {
          if(Object.hasOwn(options,name)) usageError('Duplicate option '+JSON.stringify(name));
          options[name]=true;
          continue;
        }
        if(['--storage','--older-than-days','--keep-latest'].includes(name)) {
          const value=args[++index];
          if(Object.hasOwn(options,name) || !value || value.startsWith('--')) usageError('Invalid option '+JSON.stringify(name));
          options[name]=value;
          continue;
        }
        usageError('Invalid option '+JSON.stringify(name));
      }
      const olderThanDays=options['--older-than-days']!==undefined?Number(options['--older-than-days']):0;
      const keepLatest=options['--keep-latest']!==undefined?Number(options['--keep-latest']):0;
      const {pruneSessions}=await import('../src/session-prune.mjs');
      return pruneSessions({
        storage:options['--storage'],
        olderThanDays,
        keepLatest,
        dryRun:Boolean(options['--dry-run']),
        includeUnreviewed:Boolean(options['--include-unreviewed'])
      });
    }
    case 'status':
    case 'stop':
    case 'restore': {
      exactArguments(args,1);
      const lifecycle=await import('../src/operator-session.mjs');
      const operations={status:lifecycle.sessionStatus,stop:lifecycle.stopSession,restore:lifecycle.restoreSession};
      return operations[command](args[0]);
    }
    case 'approvals': {
      exactArguments(args,1);
      const {listApprovalsForDisplay}=await import('../src/approval-store.mjs');
      return listApprovalsForDisplay(args[0]);
    }
    case 'approve':
    case 'deny': {
      exactArguments(args,2);
      const {approvalForDisplay,decideApproval}=await import('../src/approval-store.mjs');
      return approvalForDisplay(decideApproval(args[0],args[1],command==='approve'?'approve':'deny'));
    }
    case 'audit': {
      exactArguments(args,1);
      const directory=fs.realpathSync(args[0]);
      const {readSessionAudit}=await import('../src/audit-log.mjs');
      const {auditEventsForDisplay}=await import('../src/audit.mjs');
      const {pendingAction}=await import('../src/action-intent.mjs');
      const {start,events,tail}=readSessionAudit(directory), intent=pendingAction(directory);
      return {sessionId:start.sessionId,directory,events:auditEventsForDisplay(events),
        ...(tail||intent?{integrity:{status:'incomplete',tailBytes:tail?.length??0,uncertainActionId:intent?.actionId??null}}:{})};
    }
    case 'check': {
      exactArguments(args,1);
      const {checkSession}=await import('../src/review.mjs');
      return checkSession(args[0]);
    }
    case 'test': {
      exactArguments(args,2);
      const {testSession}=await import('../src/review.mjs');
      return testSession(args[0],args[1]);
    }
    case 'review': {
      exactArguments(args,1);
      const {reviewOrCommit}=await import('../src/review.mjs');
      const {reviewId,patch,checks}=reviewOrCommit(args[0]);
      return {reviewId,patch:patch.toString('utf8'),checks};
    }
    case 'commit': {
      exactArguments(args,2);
      if(!/^[a-f0-9]{64}$/.test(args[1])) usageError('Expected the full review ID');
      const {reviewOrCommit}=await import('../src/review.mjs');
      return reviewOrCommit(args[0],args[1]);
    }
    case 'apply': {
      if(!args[0] || args[0].startsWith('--') || !args[1] || args[1].startsWith('--')) {
        usageError('Expected session directory and commit ID');
      }
      const options=readOptions(args.slice(2),['--paths']);
      const paths=options['--paths']!==undefined
        ?options['--paths'].split(',').map(item=>item.trim()).filter(Boolean)
        :undefined;
      const {applyCommit}=await import('../src/apply.mjs');
      return applyCommit(args[0],args[1],{paths});
    }
    case 'recover-apply': {
      exactArguments(args,1);
      const {recoverApply}=await import('../src/apply.mjs');
      const result=recoverApply(args[0]);
      if(result.conflicts.length) process.exitCode=2;
      return result;
    }
    case 'review-conflict': {
      exactArguments(args,2);
      const {reviewConflict}=await import('../src/apply.mjs');
      return reviewConflict(args[0],args[1]);
    }
    case 'resolve-conflict': {
      exactArguments(args,4);
      if(!/^[a-f0-9]{64}$/.test(args[3])) usageError('Expected the full review ID');
      const {resolveConflict}=await import('../src/apply.mjs');
      return resolveConflict(args[0],args[1],args[2],args[3]);
    }
    default: usageError('Unknown session command '+JSON.stringify(command));
  }
}

try {
  const args=process.argv.slice(2);
  if(args.length===1 && ['--help','-h','help'].includes(args[0])) {
    process.stdout.write(help);
  } else {
    let result;
    if(args[0]==='project' && args[1]==='inspect') {
      exactArguments(args.slice(2),1);
      const {inspectExternalProject}=await import('../src/external-project.mjs');
      result=inspectExternalProject(args[2]);
    } else if(args[0]==='project' && ['list','save','remove'].includes(args[1])) {
      const {listProjects,saveProject,removeProject}=await import('../src/saved-projects.mjs');
      if(args[1]==='list') {
        exactArguments(args.slice(2),0);result=listProjects();
      } else if(args[1]==='remove') {
        exactArguments(args.slice(2),1);result=removeProject(args[2]);
      } else {
        if(!args[2] || args[2].startsWith('--')) usageError('Expected a source directory');
        const options=readOptions(args.slice(3),['--scope-file']);
        result=saveProject(args[2],{scope:readScope(options['--scope-file'])});
      }
    } else {
      if(args[0]!=='session' || !args[1]) usageError('Expected a session or project command');
      result=await execute(args[1],args.slice(2));
    }
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
  }
} catch(error) {
  const failure={error:error.message};
  if(error.code) failure.code=error.code;
  process.stderr.write(JSON.stringify(failure)+'\n');
  process.exitCode=1;
}

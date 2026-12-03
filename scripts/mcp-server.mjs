import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createSession} from '../src/session.mjs';
import {acquireRunLock} from '../src/run-lock.mjs';
import {serveMcpStdio} from '../src/mcp-gateway.mjs';

const help=`HookAI MCP Server exposes policy-controlled file tools over stdio JSON-RPC 2.0.

Usage
  node scripts/mcp-server.mjs --source <directory> [--scope-file <file>] [--storage <directory>] [--request <text>]

Any MCP-compatible AI client (Claude Code, Gemini CLI, Cursor, etc.) can connect
to this server so that every file read, write, patch, delete or rename goes
through HookAI's isolated workspace, approval workflow, audit log and recovery.
`;

function parseArgs(argv) {
  const options={};
  for(let i=0;i<argv.length;i++) {
    const flag=argv[i];
    if(flag==='--help' || flag==='-h') return {help:true};
    if(['--source','--scope-file','--storage','--request'].includes(flag)) {
      const value=argv[++i];
      if(!value || value.startsWith('--')) throw new Error('Missing value for '+flag);
      options[flag]=value;
      continue;
    }
    throw new Error('Unknown option '+JSON.stringify(flag));
  }
  return options;
}

function saveRun(directory,sessionId,status,errorCode=null) {
  const target=path.join(directory,'run.json'), temp=target+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temp,JSON.stringify({sessionId,status,updatedAt:new Date().toISOString(),errorCode}),{flag:'wx',flush:true});
    fs.renameSync(temp,target);
  } finally { fs.rmSync(temp,{force:true}); }
}

async function main() {
  const options=parseArgs(process.argv.slice(2));
  if(options.help) { process.stdout.write(help); return; }
  if(!options['--source']) throw new Error('--source <directory> is required');
  const scope=options['--scope-file']
    ?JSON.parse(fs.readFileSync(options['--scope-file'],'utf8').replace(/^\uFEFF/,''))
    :undefined;
  const session=createSession(options['--source'],options['--storage'],{
    adapter:'mcp/2024-11-05',
    policyVersion:scope?'file-policy/3':'file-policy/2',
    scope,
    request:options['--request']??'MCP managed session'
  });
  const lock=acquireRunLock(session.directory);
  if(!lock) throw new Error('Could not acquire session run lock');
  const controller=new AbortController();
  const abort=()=>controller.abort();
  process.on('SIGINT',abort);
  process.on('SIGTERM',abort);
  saveRun(session.directory,session.id,'running');
  process.stderr.write(JSON.stringify({
    event:'mcp.session.created',
    sessionId:session.id,
    directory:session.directory,
    source:session.source
  })+'\n');
  try {
    await serveMcpStdio(session,{signal:controller.signal});
    saveRun(session.directory,session.id,controller.signal.aborted?'stopped':'completed');
  } catch(error) {
    saveRun(session.directory,session.id,'failed',error.code??'MCP_ERROR');
    throw error;
  } finally {
    process.removeListener('SIGINT',abort);
    process.removeListener('SIGTERM',abort);
    lock.close();
  }
}

main().catch(error=>{
  process.stderr.write(JSON.stringify({error:error.message})+'\n');
  process.exitCode=1;
});

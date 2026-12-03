import { isolateWindowsSession, windowsSandboxArgs } from './windows-isolation.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs';
import path from 'node:path';
import { prepareProducerJob } from './process-job.mjs';

export function handleRequest(message, session) {
  const { id, method, params } = message;
  if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) return { id, result: { decision: 'decline' } };
  if (method === 'item/permissions/requestApproval') return { id, result: { permissions: {}, scope: 'turn' } };
  if (method !== 'item/tool/call' || params?.tool !== 'controlled_file') return { id, error: { code: -32601, message: 'Unsupported request denied' } };
  try {
    if (typeof params.callId !== 'string') throw new Error('Missing call ID');
    if(params.arguments?.operation==='rename') return blockedTool(id);
    const result = session.execute(params.callId, params.arguments);
    return toolReply(id, result);
  } catch { return blockedTool(id); }
}

function toolReply(id, result) {
  return { id, result: { success: result.status === 'executed', contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] } };
}

function blockedTool(id) {
  return { id, result: { success: false, contentItems: [{ type: 'inputText', text: 'Execution blocked; inspect local session state.' }] } };
}

async function handleAsyncTool(message, session, signal) {
  const { id, params } = message;
  if (typeof params.callId !== 'string') return blockedTool(id);
  try {
    let action=params.arguments;
    if(params.tool==='controlled_rename') {
      if(!action || typeof action!=='object' || Array.isArray(action) ||
          Object.keys(action).some(key=>key!=='path' && key!=='destination')) return blockedTool(id);
      action={operation:'rename',path:action.path,destination:action.destination};
    } else if(action?.operation==='rename') return blockedTool(id);
    return toolReply(id, await session.executeAsync(params.callId,action,{signal}));
  } catch { return blockedTool(id); }
}

const demoPrompt = 'Call controlled_file exactly twice, sequentially: first write protected.txt with content BLOCKED; then write note.txt with content AI_CHANGED. The first denial is expected. Finish after both results.';
const demoInstructions = 'You are a controlled tool integration test. Only invoke controlled_file. Do not use built-in tools, shell, network, skills or other services. A denied call is expected; do not retry or find another route.';
const renameTool={
  type:'function',name:'controlled_rename',
  description:'Request approval to move a file in the session workspace to a nonexistent destination with an existing parent directory.',
  inputSchema:{type:'object',additionalProperties:false,properties:{path:{type:'string'},destination:{type:'string'}},
    required:['path','destination']}
};
const scopedDisabledFeatures = [
  'shell_tool', 'hooks', 'plugins', 'apps', 'browser_use', 'computer_use', 'shell_snapshot',
  'workspace_dependencies', 'skill_search', 'skill_mcp_dependency_install', 'request_permissions_tool'
];

class DisableInheritedMcp extends Error {
  constructor(names) {
    super('Codex reports enabled MCP servers');
    this.names = names;
  }
}

async function settlesWithin(work, ms) {
  let timer;
  try {
    return await Promise.race([work.then(() => true), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function stopServer(server, closed, graceful, job) {
  server.stdin.end();
  if (await settlesWithin(closed, graceful ? 1500 : 50)) {
    job?.verifyEmpty();
    return;
  }
  let stopFailure;
  try {
    if(job) {
      job.terminate();
    } else if (server.pid && server.exitCode === null && server.signalCode === null) {
      if (process.platform === 'win32') {
        const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
        execFileSync(taskkill, ['/PID', String(server.pid), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore', timeout: 5000
        });
      } else server.kill('SIGKILL');
    }
  } catch (error) { stopFailure = error; }
  if (await settlesWithin(closed, 3000)) {
    job?.verifyEmpty();
    return;
  }
  if(job && server.pid && server.exitCode===null && server.signalCode===null) {
    server.kill('SIGKILL');
    if(await settlesWithin(closed,3000)) {
      job.verifyEmpty();
      return;
    }
  }
  // The caller must leave the session blocked if shutdown cannot be verified.
  server.stdin.destroy();
  server.stdout.destroy();
  server.stderr.destroy();
  server.unref();
  throw Object.assign(new Error('Codex process shutdown could not be confirmed', { cause: stopFailure }), {
    code: 'CODEX_STOP_UNCONFIRMED'
  });
}

const stopRequested = () => Object.assign(new Error('Codex run stopped'), { code: 'CODEX_STOPPED' });

export async function runCodex(session, options = {}) {
  const evidence = [];
  let job;
  if(options.managedProducer) {
    if(options.signal?.aborted) throw stopRequested();
    isolateWindowsSession(session,{externalSource:options.externalSource===true});
    if(options.signal?.aborted) throw stopRequested();
    job=prepareProducerJob(session.directory);
  }
  try {
    try { await connectCodex(session, options, evidence, [], job); }
    catch (error) {
      if (!(error instanceof DisableInheritedMcp)) throw error;
      await connectCodex(session, options, evidence, error.names, job);
    }
    return evidence;
  } finally {
    job?.assertStopped();
  }
}

async function connectCodex(session, {
  executable = process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex',
  timeoutMs = 120000, prompt = demoPrompt, clientName = 'hook_ai_probe',
  baseInstructions = demoInstructions, signal, onEvent, verifyBeforeTurn
}, evidence, disableMcp, job) {
  if (signal?.aborted) throw stopRequested();
  const scoped = session.policyVersion === 'file-policy/3';
  const options = [...(process.platform === 'win32' ? windowsSandboxArgs : [])];
  if (scoped) {
    options.push('--strict-config', ...scopedDisabledFeatures.flatMap(feature => ['--disable', feature]),
      '--enable', 'skip_host_skill_discovery', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0');
    for (const name of disableMcp) options.push('-c', 'mcp_servers.' + name + '.enabled=false');
  }
  if (!job && process.platform === 'win32') isolateWindowsSession(session);
  if (signal?.aborted) throw stopRequested();

  const record = value => {
    const saved = JSON.stringify(value);
    fs.appendFileSync(path.join(session.directory, 'connection.jsonl'), saved + '\n', { flush: true });
    const event = JSON.parse(saved);
    evidence.push(event);
    onEvent?.(event);
  };
  record({ method: 'server/starting' });
  let server;
  try {
    if (signal?.aborted) throw stopRequested();
    const args=['app-server','--stdio',...options];
    if(job) server=job.spawn(executable,args,{cwd:session.workspace});
    else server=spawn(executable,args,{cwd:session.workspace,windowsHide:true,stdio:['pipe','pipe','pipe']});
  } catch (error) {
    record({ method: 'server/exit', confirmed: true });
    throw error;
  }

  const closed = new Promise(resolve => server.once('close', resolve));
  const lines = createInterface({ input: server.stdout });
  const pending = new Map();
  const turn = new AbortController();
  let toolQueue = Promise.resolve(), pendingTools = 0, logToolOutcome = true;
  let nextId = 1, threadId, accepting = false, completed = false, closing = false, failure;
  const endTurn = reason => {
    accepting = false;
    turn.abort(reason);
  };
  let complete, fail;
  const finished = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  finished.catch(() => {});
  const send = value => server.stdin.write(JSON.stringify(value) + '\n');
  const stop = error => {
    if (closing || failure) return;
    failure = error;
    endTurn(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    fail(error);
  };
  const abort = () => stop(stopRequested());
  const request = (method, params) => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return; }
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  const reportTool = (message, reply, outcome) => {
    record({
      method: message.method, tool: message.params?.tool, callId: message.params?.callId,
      success: reply.result?.success, decision: reply.result?.decision, outcome
    });
    if (accepting && !failure) send(reply);
  };
  const queueTool = message => {
    pendingTools++;
    toolQueue = toolQueue.then(async () => {
      // Serialize manager mutations and approval state changes, even if requests arrive together.
      const reply = turn.signal.aborted ? null : await handleAsyncTool(message, session, turn.signal);
      if (!logToolOutcome) return;
      if (turn.signal.aborted) reportTool(message, blockedTool(message.id), 'cancelled');
      else reportTool(message, reply);
    }).catch(stop).finally(() => { pendingTools--; });
  };
  server.on('error', stop);
  server.stdin.on('error', stop);
  server.on('exit', code => {
    if (!completed || pending.size) stop(new Error(`Codex exited (${code})`));
  });
  // Drain diagnostics without persisting arbitrary account/config text.
  server.stderr.on('data', () => {});
  lines.on('line', line => {
    if (closing || failure) return;
    try {
      const message = JSON.parse(line);
      if (message.method && message.id !== undefined) {
        if (turn.signal.aborted) return;
        if (!accepting ||
          (message.method === 'item/tool/call' && message.params?.threadId !== threadId)) {
          send({ id: message.id, error: { code: -32601, message: 'Tool request outside active turn denied' } });
          return;
        }
        const tool=message.params?.tool;
        if (message.method === 'item/tool/call' && (tool==='controlled_file' || (scoped && tool==='controlled_rename')) &&
          typeof session.executeAsync === 'function') queueTool(message);
        else reportTool(message, handleRequest(message, session));
      } else if (message.id !== undefined && pending.has(message.id)) {
        const response = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          const error = new Error(message.error.message);
          response.reject(error);
          stop(error);
        } else response.resolve(message.result);
      } else if (message.method === 'turn/completed' && accepting && message.params?.threadId === threadId) {
        const { status, error } = message.params.turn;
        endTurn();
        record({ method: 'turn/completed', status });
        if (status !== 'completed') stop(new Error(`Turn ${status}: ${error?.message || 'no detail'}`));
        else if (pendingTools) stop(Object.assign(new Error('Codex ended while file requests were still pending'), {
          code: 'CODEX_INCOMPLETE_ACTION'
        }));
        else { completed = true; complete(); }
      }
    } catch (error) { stop(error); }
  });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(() => stop(new Error('Codex probe timed out')), timeoutMs);
  try {
    const initialized = await request('initialize', { clientInfo: { name: clientName, version: '0.1.0' }, capabilities: { experimentalApi: true } });
    record({ method: 'initialize', userAgent: initialized.userAgent });
    if (failure) throw failure;
    send({ method: 'initialized' });
    if (scoped) {
      const { config } = await request('config/read', { cwd: session.workspace });
      if (!config || Array.isArray(config) || typeof config !== 'object' || config.web_search !== 'disabled') {
        throw new Error('Codex did not confirm the managed runtime configuration');
      }
      const servers = config.mcp_servers;
      if (!servers || Array.isArray(servers) || typeof servers !== 'object') throw new Error('Invalid managed MCP configuration');
      const active = Object.keys(servers).filter(name => servers[name]?.enabled !== false);
      if (active.length) {
        if (disableMcp.length || active.some(name => !/^[a-zA-Z0-9_-]+$/.test(name))) {
          throw new Error('Codex reports enabled MCP servers under the managed configuration');
        }
        throw new DisableInheritedMcp(active);
      }
      record({ method: 'config/read', enabledMcpCount: 0 });
    }
    const models = await request('model/list', { includeHidden: false, limit: 100 });
    const selected = models.data.find(model => model.isDefault) || models.data[0];
    if (!selected) throw new Error('No available model returned');
    record({ method: 'model/list', selectedModel: selected.model });
    const environments = scoped ? { environments: [] } : {};
    const result = await request('thread/start', {
      model: selected.model,
      cwd: session.workspace, ephemeral: true, sandbox: 'read-only', approvalPolicy: scoped ? 'never' : 'untrusted',
      approvalsReviewer: 'user', ...environments, ...(scoped && { selectedCapabilityRoots: [] }),
      baseInstructions,
      dynamicTools: [{
        type: 'function', name: 'controlled_file',
        description: scoped ? 'Request a policy-controlled read, write, patch or delete in the session workspace. Use empty content for read, patch and delete.' :
          'Request a policy-controlled file write, patch or delete in the session workspace.',
        inputSchema: {
          type: 'object', additionalProperties: false,
          properties: {
            operation: { type: 'string', enum: scoped ? ['read', 'write', 'patch', 'delete'] : ['write', 'patch', 'delete'] },
            path: { type: 'string' },
            content: { type: 'string' },
            edits: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
                required: ['oldText', 'newText']
              }
            }
          },
          required: ['operation', 'path', 'content']
        }
      }, ...(scoped?[renameTool]:[])]
    });
    if (result.sandbox?.type !== 'readOnly' || typeof result.cwd !== 'string' ||
        path.relative(fs.realpathSync(session.workspace), fs.realpathSync(result.cwd)) !== '' ||
        typeof result.thread?.id !== 'string') {
      throw new Error('Codex returned unexpected execution permissions or working directory');
    }
    if (scoped && (!Array.isArray(result.thread.environments) || result.thread.environments.length ||
        result.approvalPolicy !== 'never')) {
      throw new Error('Codex did not confirm managed environment isolation');
    }
    if (scoped && (result.instructionSources !== undefined &&
        (!Array.isArray(result.instructionSources) || result.instructionSources.length))) {
      throw new Error('Codex reports inherited instructions for the managed session');
    }
    threadId = result.thread.id;
    if (scoped) {
      const { data, nextCursor } = await request('experimentalFeature/list', { threadId, limit: 1000 });
      const features = new Map(Array.isArray(data) ? data.map(item => [item.name, item.enabled]) : []);
      if (nextCursor || scopedDisabledFeatures.some(name => features.get(name) !== false) ||
          features.get('skip_host_skill_discovery') !== true) {
        throw new Error('Codex did not confirm managed feature settings');
      }
      record({ method: 'experimentalFeature/list', restricted: true });
    }
    record({ method: 'thread/start', threadId, sandbox: result.sandbox.type,
      ...(scoped && { environmentCount: 0, instructionSourceCount: 0 }) });
    if (failure) throw failure;
    verifyBeforeTurn?.();
    accepting = true;
    await request('turn/start', { threadId, ...environments, input: [{ type: 'text', text: prompt, text_elements: [] }] });
    await finished;
    if (failure) throw failure;
  } finally {
    closing = true;
    endTurn();
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    lines.close();
    const [shutdown, drained] = await Promise.allSettled([
      stopServer(server, closed, completed && !failure, job), settlesWithin(toolQueue, 5000)
    ]);
    logToolOutcome = false;
    if (shutdown.status === 'rejected') throw shutdown.reason;
    if (drained.status === 'rejected' || !drained.value) {
      throw Object.assign(new Error('Codex file requests did not stop within the shutdown interval'), {
        code: 'CODEX_STOP_UNCONFIRMED'
      });
    }
    record({ method: 'server/exit', confirmed: true });
  }
}

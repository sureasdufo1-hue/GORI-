import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';

const PROTOCOL_VERSION='2024-11-05';
const SERVER_INFO={name:'hook-ai-mcp',version:'0.1.0'};

export function mcpToolDefinitions({scoped=false}={}) {
  const tools=[{
    name:'controlled_file',
    description:scoped
      ?'Request a policy-controlled read, write, patch or delete in the isolated HookAI session workspace.'
      :'Request a policy-controlled file write, patch or delete in the isolated HookAI session workspace.',
    inputSchema:{
      type:'object',
      additionalProperties:false,
      properties:{
        operation:{type:'string',enum:scoped?['read','write','patch','delete']:['write','patch','delete']},
        path:{type:'string'},
        content:{type:'string'},
        edits:{
          type:'array',
          items:{
            type:'object',
            additionalProperties:false,
            properties:{oldText:{type:'string'},newText:{type:'string'}},
            required:['oldText','newText']
          }
        }
      },
      required:['operation','path']
    }
  }];
  if(scoped) {
    tools.push({
      name:'controlled_rename',
      description:'Request approval to move a file in the isolated HookAI session workspace to a nonexistent destination.',
      inputSchema:{
        type:'object',
        additionalProperties:false,
        properties:{path:{type:'string'},destination:{type:'string'}},
        required:['path','destination']
      }
    });
  }
  return tools;
}

function rpcResult(id,result) { return {jsonrpc:'2.0',id,result}; }
function rpcError(id,code,message) { return {jsonrpc:'2.0',id,error:{code,message}}; }
function toolContent(payload,isError) {
  return {content:[{type:'text',text:typeof payload==='string'?payload:JSON.stringify(payload)}],isError:Boolean(isError)};
}

export async function handleMcpMessage(message,session,{signal,nextCallId}={}) {
  if(!message || typeof message!=='object' || message.jsonrpc!=='2.0' || typeof message.method!=='string') {
    return rpcError(message?.id??null,-32600,'Invalid JSON-RPC 2.0 request');
  }
  const hasId=Object.hasOwn(message,'id');
  const {id,method,params}=message;

  // Notifications have no id and expect no response.
  if(!hasId) return null;

  if(method==='initialize') {
    return rpcResult(id,{
      protocolVersion:PROTOCOL_VERSION,
      capabilities:{tools:{}},
      serverInfo:SERVER_INFO
    });
  }
  if(method==='ping') return rpcResult(id,{});
  if(method==='tools/list') {
    return rpcResult(id,{tools:mcpToolDefinitions({scoped:Boolean(session.scope)})});
  }
  if(method==='tools/call') {
    const name=params?.name;
    const args=params?.arguments;
    const scoped=Boolean(session.scope);
    if(name!=='controlled_file' && !(scoped && name==='controlled_rename')) {
      return rpcResult(id,toolContent('Unsupported tool: '+String(name),true));
    }
    if(!args || typeof args!=='object' || Array.isArray(args)) {
      return rpcResult(id,toolContent('Tool arguments must be an object',true));
    }
    let action=args;
    if(name==='controlled_rename') {
      if(Object.keys(args).some(key=>key!=='path' && key!=='destination')) {
        return rpcResult(id,toolContent('Execution blocked; inspect local session state.',true));
      }
      action={operation:'rename',path:args.path,destination:args.destination};
    } else if(args.operation==='rename') {
      return rpcResult(id,toolContent('Execution blocked; inspect local session state.',true));
    }
    const callId=nextCallId?nextCallId():'mcp-'+randomUUID();
    try {
      const result=await session.executeAsync(callId,action,{signal});
      return rpcResult(id,toolContent(result,result.status!=='executed'));
    } catch {
      return rpcResult(id,toolContent('Execution blocked; inspect local session state.',true));
    }
  }
  return rpcError(id,-32601,'Method not found: '+method);
}

/**
 * Runs a line-delimited JSON-RPC 2.0 MCP server over `input` and `output` streams.
 * Processes tool calls sequentially so session mutations remain serialized.
 */
export async function serveMcpStdio(session,{input=process.stdin,output=process.stdout,signal}={}) {
  const reader=createInterface({input,crlfDelay:Infinity});
  const write=payload=>{
    if(payload!==null && !output.destroyed) output.write(JSON.stringify(payload)+'\n');
  };
  let counter=0;
  const nextCallId=()=>`mcp-${++counter}-${randomUUID().slice(0,8)}`;

  try {
    for await (const line of reader) {
      if(signal?.aborted) break;
      const trimmed=line.trim();
      if(!trimmed) continue;
      let message;
      try { message=JSON.parse(trimmed); }
      catch {
        write(rpcError(null,-32700,'Parse error'));
        continue;
      }
      const reply=await handleMcpMessage(message,session,{signal,nextCallId});
      write(reply);
    }
  } finally {
    reader.close();
  }
}

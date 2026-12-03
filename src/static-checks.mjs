import path from 'node:path';
import {spawn} from 'node:child_process';
import {stripTypeScriptTypes} from 'node:module';

const checkerVersion='static-checks/1';
const maxSnapshotBytes=10*1024*1024;
const maxEncodedLength=4*Math.ceil(maxSnapshotBytes/3);
const maxNodeChecks=32;
const totalNodeTimeMs=6000;
const perNodeTimeMs=1500;
const utf8=new TextDecoder('utf-8',{fatal:true});
const nodeEnvironment=process.platform==='win32'&&process.env.SystemRoot?
  {SystemRoot:process.env.SystemRoot}:{};
const pythonEnvironment=process.platform==='win32'
  ?{...(process.env.SystemRoot&&{SystemRoot:process.env.SystemRoot}),...(process.env.PATH&&{PATH:process.env.PATH}),...(process.env.Path&&{Path:process.env.Path})}
  :{...(process.env.PATH&&{PATH:process.env.PATH})};
const nodeDirectory=path.dirname(process.execPath);
const nodeKinds=new Set(['.js','.mjs','.cjs']);
const tsKinds=new Set(['.ts','.mts','.cts']);
const pyKinds=new Set(['.py']);

const unavailable=reason=>({status:'unavailable',reason});
const passed={status:'passed'};
const failed={status:'failed',reason:'syntax-error'};
const pathKey=name=>process.platform==='win32'?name.toLowerCase():name;

function textSnapshot(content) {
  if(typeof content!=='string') return {reason:'invalid-snapshot-content'};
  if(content.length>maxEncodedLength) return {reason:'size-limit'};
  const bytes=Buffer.from(content,'base64');
  if(bytes.length>maxSnapshotBytes) return {reason:'size-limit'};
  if(bytes.toString('base64')!==content) return {reason:'invalid-snapshot-content'};
  try { return {bytes,text:utf8.decode(bytes)}; }
  catch { return {reason:'invalid-utf8'}; }
}

function jsonSyntax(text) {
  try { JSON.parse(text); return passed; }
  catch { return failed; }
}

function packageModes(files) {
  const nearest=new Map();
  return file=>{
    let folder=path.posix.dirname(file);
    const visited=[];
    let mode;
    for(;;) {
      const key=pathKey(folder);
      if(nearest.has(key)) { mode=nearest.get(key); break; }
      visited.push(key);
      const config=files.get(pathKey(path.posix.join(folder,'package.json')));
      if(config) {
        const {text,reason}=textSnapshot(config.content);
        if(reason) mode='invalid';
        else {
          try {
            const type=JSON.parse(text)?.type;
            mode=type==='commonjs'||type==='module'?type:undefined;
          } catch { mode='invalid'; }
        }
        break;
      }
      if(folder==='.' || path.posix.basename(folder)==='node_modules') break;
      const parent=path.posix.dirname(folder);
      if(parent===folder) break;
      folder=parent;
    }
    for(const key of visited) nearest.set(key,mode);
    return mode;
  };
}

function nodeCheck(bytes,mode,timeout) {
  return new Promise(resolve=>{
    let child;
    try {
      child=spawn(process.execPath,['--check','--input-type='+mode,'-'],{
        cwd:nodeDirectory,env:nodeEnvironment,windowsHide:true,stdio:['pipe','ignore','ignore']
      });
    } catch {
      resolve(unavailable('checker-start-failed'));
      return;
    }
    let processError=false,inputError=false,timedOut=false;
    const timer=setTimeout(()=>{
      timedOut=true;
      // This is a single parser process started by this check with no project children.
      if(!child.kill('SIGKILL') && child.exitCode===null && child.signalCode===null) {
        child.stdin.destroy();
        child.unref();
        resolve(unavailable('checker-timeout'));
      }
    },timeout);
    child.on('error',()=>{processError=true;});
    child.stdin.on('error',()=>{inputError=true;});
    child.once('close',(code,signal)=>{
      clearTimeout(timer);
      if(timedOut) resolve(unavailable('checker-timeout'));
      else if(processError) resolve(unavailable('checker-start-failed'));
      else if(inputError) resolve(unavailable('checker-input-failed'));
      else if(signal || (code!==0 && code!==1)) resolve(unavailable('checker-exit-unconfirmed'));
      else resolve(code===0?passed:failed);
    });
    child.stdin.end(bytes);
  });
}

function pythonCheck(bytes,timeout) {
  const candidates=process.platform==='win32'
    ?[['python',['-I','-S','-c','import ast,sys; ast.parse(sys.stdin.read())']],
      ['py',['-3','-I','-S','-c','import ast,sys; ast.parse(sys.stdin.read())']]]
    :[['python3',['-I','-S','-c','import ast,sys; ast.parse(sys.stdin.read())']]];
  function attempt(index) {
    if(index>=candidates.length) return Promise.resolve(unavailable('checker-unavailable'));
    const [cmd,args]=candidates[index];
    return new Promise(resolve=>{
      let child;
      try {
        child=spawn(cmd,args,{cwd:nodeDirectory,env:pythonEnvironment,windowsHide:true,stdio:['pipe','ignore','ignore']});
      } catch {
        resolve(attempt(index+1));
        return;
      }
      let processError=false,notFound=false,inputError=false,timedOut=false;
      const timer=setTimeout(()=>{
        timedOut=true;
        if(!child.kill('SIGKILL') && child.exitCode===null && child.signalCode===null) {
          child.stdin.destroy();
          child.unref();
          resolve(unavailable('checker-timeout'));
        }
      },timeout);
      child.on('error',err=>{
        processError=true;
        if(err?.code==='ENOENT') notFound=true;
      });
      child.stdin.on('error',()=>{inputError=true;});
      child.once('close',(code,signal)=>{
        clearTimeout(timer);
        if(timedOut) resolve(unavailable('checker-timeout'));
        else if(notFound) resolve(attempt(index+1));
        else if(processError) resolve(unavailable('checker-start-failed'));
        else if(inputError) resolve(unavailable('checker-input-failed'));
        else if(signal || (code!==0 && code!==1)) resolve(unavailable('checker-exit-unconfirmed'));
        else resolve(code===0?passed:failed);
      });
      child.stdin.end(bytes);
    });
  }
  return attempt(0);
}

export async function runStaticChecks(baseline,current) {
  const prior=new Map(baseline.filter(entry=>entry.type==='file').map(entry=>[entry.path,entry.content]));
  const changed=current.filter(entry=>entry.type==='file' && prior.get(entry.path)!==entry.content)
    .sort((left,right)=>left.path<right.path?-1:left.path>right.path?1:0);
  const filesByPath=new Map(current.filter(entry=>entry.type==='file').map(entry=>[pathKey(entry.path),entry]));
  const modeFor=packageModes(filesByPath);
  const files=[];
  let remainingChecks=maxNodeChecks,deadline;
  async function runBounded(fn) {
    deadline??=performance.now()+totalNodeTimeMs;
    const remainingTime=Math.floor(deadline-performance.now());
    if(remainingChecks===0 || remainingTime<1) return unavailable('check-limit');
    remainingChecks--;
    return await fn(Math.min(remainingTime,perNodeTimeMs));
  }
  const runNode=(bytes,mode)=>runBounded(timeout=>nodeCheck(bytes,mode,timeout));
  const runPython=(bytes)=>runBounded(timeout=>pythonCheck(bytes,timeout));

  for(const entry of changed) {
    const extension=path.posix.extname(entry.path).toLowerCase();
    const isJson=extension==='.json';
    const isJs=nodeKinds.has(extension);
    const isTs=tsKinds.has(extension);
    const isPy=pyKinds.has(extension);
    if(!isJson && !isJs && !isTs && !isPy) continue;
    const kind=isJson?'json-syntax':isJs?'javascript-syntax':isTs?'typescript-syntax':'python-syntax';
    const {bytes,text,reason}=textSnapshot(entry.content);
    let result;
    if(reason) result=unavailable(reason);
    else if(isJson) result=jsonSyntax(text);
    else if(isPy) result=await runPython(bytes);
    else if(isTs) {
      if(typeof stripTypeScriptTypes!=='function') {
        result=unavailable('checker-unavailable');
      } else {
        let stripped;
        try { stripped=stripTypeScriptTypes(text,{mode:'strip'}); }
        catch { result=failed; }
        if(!result) {
          const mode=extension==='.mts'?'module':extension==='.cts'?'commonjs':modeFor(entry.path);
          if(mode==='invalid') result=unavailable('invalid-package-config');
          else {
            const strippedBytes=Buffer.from(stripped,'utf8');
            result=await runNode(strippedBytes,mode??'module');
            if(!mode && result.status==='failed') result=await runNode(strippedBytes,'commonjs');
          }
        }
      }
    } else {
      const mode=extension==='.mjs'?'module':extension==='.cjs'?'commonjs':modeFor(entry.path);
      if(mode==='invalid') result=unavailable('invalid-package-config');
      else {
        // --check on stdin does not itself retry ambiguous CommonJS as ESM.
        result=await runNode(bytes,mode??'commonjs');
        if(!mode && result.status==='failed') result=await runNode(bytes,'module');
      }
    }
    files.push({path:entry.path,kind,...result});
  }
  const status=files.some(file=>file.status==='failed')?'failed':files.some(file=>file.status==='unavailable')?'unavailable':
    files.length?'passed':'not-run';
  return {status,files,projectTests:{status:'not-run'},checkerVersion};
}

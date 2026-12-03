import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {projectStorage} from './storage.mjs';

const HASH=/^[a-f0-9]{64}$/;
const NAME=/^[a-z0-9_-]{1,48}$/i;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

function compilerPath() {
  return path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
}

function plainFile(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1) return null;
  if(fs.realpathSync.native(file).toLowerCase()!==file.toLowerCase()) return null;
  return stat;
}

function plainDirectory(dir) {
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  if(!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  return fs.realpathSync.native(dir).toLowerCase()===dir.toLowerCase();
}

function cacheDirectory(customRoot) {
  const base=customRoot ?? projectStorage;
  fs.mkdirSync(base,{recursive:true});
  const realBase=fs.realpathSync.native(base);
  const dir=path.join(realBase,'.native-cache');
  if(!fs.existsSync(dir)) fs.mkdirSync(dir);
  if(!plainDirectory(dir)) throw new Error('Native build cache directory is not a plain directory');
  return dir;
}

function readCachedBinary(cachedExe,cachedHashFile) {
  try {
    if(!plainFile(cachedExe) || !plainFile(cachedHashFile)) return null;
    const expected=fs.readFileSync(cachedHashFile,'utf8').trim();
    if(!HASH.test(expected)) return null;
    const bytes=fs.readFileSync(cachedExe);
    if(sha(bytes)!==expected) return null;
    return bytes;
  } catch {
    return null;
  }
}

function writeAtomic(target,bytes) {
  const staging=target+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(staging,bytes,{flag:'wx',flush:true});
    fs.renameSync(staging,target);
  } catch(error) {
    fs.rmSync(staging,{force:true});
    if(error.code!=='EEXIST' && error.code!=='EPERM') throw error;
  }
}

function storeCache(cachedExe,cachedHashFile,bytes) {
  try {
    const digest=sha(bytes);
    writeAtomic(cachedExe,bytes);
    writeAtomic(cachedHashFile,Buffer.from(digest+'\n','utf8'));
  } catch {
    // Cache persistence is best-effort; callers still receive the freshly compiled binary.
  }
}

/**
 * Compiles a Windows C# helper with csc.exe using a hash-verified local cache,
 * then writes a standalone verified copy to `outputPath`.
 * Returns `{ binary: outputPath, cacheHit: boolean, sha256: string }`.
 */
export function compileCachedHelper({name,sourcePath,outputPath,optimize=true,cacheRoot}) {
  if(process.platform!=='win32') throw new Error('Native C# helpers require Windows');
  if(!NAME.test(name)) throw new Error('Invalid native helper name');
  const compiler=compilerPath();
  const compilerStat=fs.statSync(compiler,{throwIfNoEntry:false});
  if(!compilerStat?.isFile()) throw new Error('64-bit .NET Framework csc.exe compiler was not found');
  const source=fs.realpathSync.native(sourcePath);
  const sourceBytes=fs.readFileSync(source);
  const flags=['/nologo','/target:exe',...(optimize?['/optimize+']:[])];
  const key=sha(Buffer.concat([
    Buffer.from(`${name}\n${flags.join(' ')}\n${compilerStat.size}:${compilerStat.mtimeMs}\n`,'utf8'),
    sourceBytes
  ]));

  const dir=cacheDirectory(cacheRoot);
  const cachedExe=path.join(dir,`${name}-${key}.exe`);
  const cachedHashFile=path.join(dir,`${name}-${key}.sha256`);

  let bytes=readCachedBinary(cachedExe,cachedHashFile);
  let cacheHit=bytes!==null;

  if(!bytes) {
    const build=fs.mkdtempSync(path.join(dir,`.build-${name}-`));
    const compiled=path.join(build,`${name}.exe`);
    try {
      execFileSync(compiler,[...flags,'/out:'+compiled,source],{
        windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:30000
      });
      bytes=fs.readFileSync(compiled);
    } finally {
      fs.rmSync(build,{recursive:true,force:true});
    }
    storeCache(cachedExe,cachedHashFile,bytes);
  }

  const outDir=path.dirname(outputPath);
  const staging=path.join(outDir,`${path.basename(outputPath)}.${randomUUID()}.tmp`);
  let written=false;
  try {
    fs.writeFileSync(staging,bytes,{flag:'wx',flush:true});
    written=true;
    fs.renameSync(staging,outputPath);
    written=false;
  } finally {
    if(written) fs.rmSync(staging,{force:true});
  }
  return {binary:outputPath,cacheHit,sha256:sha(bytes)};
}

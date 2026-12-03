import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {compileCachedHelper} from '../src/native-cache.mjs';

const processJobSource=fileURLToPath(new URL('../src/process-job/ProcessJob.cs',import.meta.url));

test('compileCachedHelper caches compiled binaries and recovers from cache tampering',{skip:process.platform!=='win32'},()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hookai-native-cache-'));
  try {
    const cacheRoot=path.join(root,'cache');
    const out1=path.join(root,'out1.exe');
    const out2=path.join(root,'out2.exe');
    const out3=path.join(root,'out3.exe');

    const first=compileCachedHelper({name:'process-job',sourcePath:processJobSource,outputPath:out1,cacheRoot});
    assert.equal(first.cacheHit,false);
    assert.match(first.sha256,/^[a-f0-9]{64}$/);
    const id1=execFileSync(out1,['identity',String(process.pid)],{encoding:'utf8',windowsHide:true}).trim();
    assert.match(id1,/^\d+$/);

    const second=compileCachedHelper({name:'process-job',sourcePath:processJobSource,outputPath:out2,cacheRoot});
    assert.equal(second.cacheHit,true);
    assert.equal(second.sha256,first.sha256);
    const id2=execFileSync(out2,['identity',String(process.pid)],{encoding:'utf8',windowsHide:true}).trim();
    assert.equal(id2,id1);

    // Tamper with the cached executable and verify that the cache rejects it and recompiles.
    const cacheDir=path.join(cacheRoot,'.native-cache');
    const cachedExe=fs.readdirSync(cacheDir).find(name=>name.endsWith('.exe'));
    assert.ok(cachedExe);
    fs.writeFileSync(path.join(cacheDir,cachedExe),'tampered-binary');

    const third=compileCachedHelper({name:'process-job',sourcePath:processJobSource,outputPath:out3,cacheRoot});
    assert.equal(third.cacheHit,false);
    const id3=execFileSync(out3,['identity',String(process.pid)],{encoding:'utf8',windowsHide:true}).trim();
    assert.equal(id3,id1);
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

test('publishing installs both verified releases, repairs a missing bundle and preserves installed bundles',t=>{
  const destination=fs.mkdtempSync(path.join(os.tmpdir(),'publish-helpers-'));
  t.after(()=>fs.rmSync(destination,{recursive:true,force:true}));
  const cli=fileURLToPath(new URL('../scripts/publish-write-helpers.mjs',import.meta.url));
  const publish=()=>spawnSync(process.execPath,[cli,destination],{encoding:'utf8',windowsHide:true});
  const first=publish();assert.equal(first.status,0,first.stderr);
  const catalog=path.join(destination,'write-helpers.json'), saved=fs.readFileSync(catalog);
  assert.equal(JSON.parse(saved).current,'2');
  const v1=path.join(destination,'helpers','1');
  fs.renameSync(v1,path.join(destination,'saved-v1'));
  assert.equal(publish().status,0);
  const script=path.join(v1,'restore-reviewed.ps1');
  assert.deepEqual(fs.readFileSync(script),fs.readFileSync(path.join(destination,'saved-v1','restore-reviewed.ps1')));
  fs.unlinkSync(script);
  const repair=publish();assert.equal(repair.status,0,repair.stderr);
  assert.deepEqual(fs.readFileSync(script),fs.readFileSync(path.join(destination,'saved-v1','restore-reviewed.ps1')));
  fs.writeFileSync(script,'mismatched installed package');
  assert.equal(publish().status,1);
  assert.equal(fs.readFileSync(script,'utf8'),'mismatched installed package');
  assert.deepEqual(fs.readFileSync(catalog),saved);
});

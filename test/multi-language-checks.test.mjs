import test from 'node:test';
import assert from 'node:assert/strict';
import {runStaticChecks} from '../src/static-checks.mjs';

const file=(path,text)=>({path,type:'file',content:Buffer.from(text,'utf8').toString('base64')});

test('runStaticChecks validates TypeScript syntax via native type stripping without external tsc',async()=>{
  const baseline=[file('src/app.ts','export const x: number = 1;\n')];
  const validCurrent=[file('src/app.ts','export interface User { id: number; name: string }\nexport const u: User = { id: 1, name: "gori" };\n')];
  const ok=await runStaticChecks(baseline,validCurrent);
  assert.equal(ok.status,'passed');
  assert.equal(ok.files.length,1);
  assert.equal(ok.files[0].kind,'typescript-syntax');
  assert.equal(ok.files[0].status,'passed');

  const brokenCurrent=[file('src/app.ts','export const broken: number = ;\n')];
  const bad=await runStaticChecks(baseline,brokenCurrent);
  assert.equal(bad.status,'failed');
  assert.equal(bad.files[0].kind,'typescript-syntax');
  assert.equal(bad.files[0].status,'failed');
  assert.equal(bad.files[0].reason,'syntax-error');
});

test('runStaticChecks checks Python syntax safely via AST or reports unavailable when Python is absent',async()=>{
  const baseline=[file('script.py','x = 1\n')];
  const validCurrent=[file('script.py','def greet(name: str) -> str:\n    return f"hi {name}"\n')];
  const ok=await runStaticChecks(baseline,validCurrent);
  assert.equal(ok.files.length,1);
  assert.equal(ok.files[0].kind,'python-syntax');
  assert.ok(['passed','unavailable'].includes(ok.files[0].status));

  if(ok.files[0].status==='passed') {
    const brokenCurrent=[file('script.py','def broken(:\n    pass\n')];
    const bad=await runStaticChecks(baseline,brokenCurrent);
    assert.equal(bad.status,'failed');
    assert.equal(bad.files[0].status,'failed');
    assert.equal(bad.files[0].reason,'syntax-error');
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';

test('safe scope paths preserve supported Unicode and nested names while rejecting Windows aliases',async ()=>{
  const {safeRelativePath}=await import('../src/scope.mjs');
  for(const name of ['src/app.mjs','문서/설계 문서.md','src/component.test.tsx','a-file.txt','@scope/package.json']) {
    assert.equal(safeRelativePath(name),true,name);
  }
  for(const name of ['', '../file','src/../file','src/./file','src//file','/file','C:/file','src\\file','file:stream',
    'src/a.','src/a ','src/NUL.txt','AUX','com1.log','LPT9','COM¹.txt','.git/config','src/.GIT/config','a\u0000b','a\u202eb']) {
    assert.equal(safeRelativePath(name),false,JSON.stringify(name));
  }
});

test('scope normalization binds bounded literal paths with deterministic case-insensitive decisions',async ()=>{
  const {normalizeScope,scopeRule}=await import('../src/scope.mjs');
  const a=normalizeScope({protectedPaths:['Docs/Rules.md','CONFIG','docs/rules.md'],excludePaths:['tmp/cache','PRIVATE']});
  const b=normalizeScope({excludePaths:['private','TMP/CACHE'],protectedPaths:['config','docs/rules.md']});
  assert.deepEqual(a,b);
  assert.equal(scopeRule('docs/RULES.md',a),'protected');
  assert.equal(scopeRule('CONFIG/app.json',a),'protected');
  assert.equal(scopeRule('config-new/app.json',a),'editable');
  assert.equal(scopeRule('PRIVATE/key.txt',a),'excluded');
  assert.equal(scopeRule('tmp/cache/new.txt',a),'excluded');
  assert.equal(scopeRule('protected.txt',a),'protected');
  assert.equal(scopeRule('src/index.ts',a),'editable');
  assert.throws(()=>normalizeScope({protectedPaths:['../outside']}),/scope|path/i);
  assert.throws(()=>normalizeScope({excludePaths:Array(129).fill('a')}),/limit|many|128/i);
  assert.throws(()=>normalizeScope({protectedPaths:'src'}),/array/i);
  assert.throws(()=>normalizeScope({excludePaths:null}),/array/i);
});

test('hard exclusions cover credential aliases and generated trees before attempting to read them',async ()=>{
  const {normalizeScope,scopeRule}=await import('../src/scope.mjs');
  const scope=normalizeScope({protectedPaths:['guides','node_modules']});
  for(const name of ['.git/config','sub/.GIT/HEAD','.env','.ENV.production','.env.example','config/private.KEY',
    '.aws/credentials','.ssh/id_rsa','settings/credentials.json','node_modules/package/index.js','sub/.venv/bin/python',
    'dist/bundle.js','coverage/lcov.info','build/output.obj','../secret','src\\.env']) {
    assert.equal(scopeRule(name,scope),'excluded',name);
  }
  assert.equal(scopeRule('guides/readme.md',scope),'protected');
  assert.equal(scopeRule('src/tokenizer.ts',scope),'editable');
  assert.equal(scopeRule('docs/environment.md',scope),'editable');
});

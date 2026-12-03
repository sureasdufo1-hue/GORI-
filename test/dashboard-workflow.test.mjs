import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {attentionFor,nextStep,reviewSections} from '../src/dashboard/workflow.mjs';

test('dashboard provides project home, guarded request stage, and separate session panels',()=>{
  const page=fs.readFileSync(new URL('../src/dashboard/index.html',import.meta.url),'utf8');
  assert.match(page,/<nav\b[^>]*aria-label="작업 공간"/);
  assert.match(page,/<section\b[^>]*id="home-projects"/);
  assert.match(page,/<section\b[^>]*id="home-attention"/);
  assert.match(page,/<section\b[^>]*id="request-step"[^>]*\bhidden\b/);
  for (const panel of ['changes','audit','checks']) {
    assert.match(page,new RegExp(`role="tab"[^>]*aria-controls="tab-${panel}"`));
    assert.match(page,new RegExp(`id="tab-${panel}"[^>]*role="tabpanel"`));
  }
});

test('dashboard leads with Gori branding and groups approval decisions with the current step',()=>{
  const page=fs.readFileSync(new URL('../src/dashboard/index.html',import.meta.url),'utf8');
  assert.match(page,/<title>고리 작업 관리<\/title>/);
  assert.match(page,/<link\b[^>]*rel="icon"[^>]*href="\/gori-icon\.png"/);
  assert.match(page,/<img\b[^>]*class="brand-mark"[^>]*src="\/gori-icon\.png"/);
  assert.ok(page.indexOf('id="home-attention"') < page.indexOf('id="home-projects"'));
  const workflow=page.match(/<section class="workflow"[\s\S]*?<div class="session-tabs"/)[0];
  assert.match(workflow,/id="workflow-mascot"[\s\S]*id="approval-panel"/);
});

test('review separates exact patch bytes using file metadata and accepts a full diff fallback',()=>{
  const first='diff --git a/a b/a\r\n@@ sample @@\r\n+diff --git in file text\r\n';
  const second='diff --git "a/한 글" "b/한 글"\nGIT binary patch\n';
  const files=[{path:'a',kind:'modified'},{path:'한 글',kind:'added'}];
  assert.deepEqual(reviewSections(first+second,files),[{...files[0],patch:first},{...files[1],patch:second}]);
  assert.deepEqual(reviewSections(first+second,files.slice(0,1)),[]);
});

test('interrupted original writes take priority over apply and preserve distinct workflow states',()=>{
  const base={loaded:true,session:{status:'completed'},artifacts:{},canReview:true};
  assert.equal(nextStep(base).action,'review');
  assert.equal(nextStep({...base,canCommit:true}).action,'commit');
  assert.equal(nextStep({...base,canApply:true}).action,'apply');
  assert.equal(nextStep({...base,canApply:true,artifacts:{applyPending:true}}).target,'recovery');
  assert.equal(nextStep({...base,canApply:true,hasConflict:true}).target,'conflict');
  assert.equal(nextStep({...base,canReview:true,checksFailed:true}).target,'checks');
  assert.deepEqual(attentionFor({status:'completed',attention:'apply-recovery'}),['반영 복구 필요',0]);
  assert.deepEqual(attentionFor({status:'completed',attention:'review'}),['변경 검토 필요',2]);
  assert.equal(attentionFor({status:'completed'}),null);
});

test('workflows pair each Gori pose with the verified step and hide it while state is unknown',()=>{
  const base={loaded:true,session:{status:'completed'},artifacts:{}};
  assert.equal(nextStep({...base,session:{status:'ready'}}).mascot,'idle');
  assert.equal(nextStep({...base,session:{status:'running'}}).mascot,'working');
  assert.equal(nextStep({...base,session:{status:'awaiting-approval'}}).mascot,'approval');
  assert.equal(nextStep({...base,canReview:true}).mascot,'review');
  assert.equal(nextStep({...base,canApply:true}).mascot,'review');
  assert.equal(nextStep({...base,artifacts:{applyOperation:'apply'}}).mascot,'working');
  assert.equal(nextStep({...base,artifacts:{applyOperation:'recover-apply'}}).mascot,'recovery');
  assert.equal(nextStep({...base,artifacts:{applyPending:true}}).mascot,'recovery');
  assert.equal(nextStep({...base,session:{status:'interrupted'}}).mascot,'recovery');
  assert.equal(nextStep({...base,hasConflict:true}).mascot,'recovery');
  assert.equal(nextStep({...base,artifacts:{apply:{}}}).mascot,'applied');
  assert.equal(nextStep({...base,session:{status:'restored'}}).mascot,'idle');
  assert.equal(nextStep({...base,session:{status:'unavailable'}}).mascot,undefined);
  assert.equal(nextStep({...base,loaded:false,artifacts:{apply:{}}}).mascot,undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import * as audit from '../src/audit.mjs';
const {fileDiff,requestSummary,taskRequestPreview}=audit;

const examples={
  'GitHub fine-grained format':'github_pat_'+('fixture_'.repeat(6)),
  'GitHub App format':'ghs_'+('testletter'.repeat(4)),
  'AWS temporary key ID format':'ASIA'+'FIXTURE000000000',
  'compact JWT format':['{"alg":"HS256"}','{"sub":"fixture"}','synthetic signature'].map(value=>Buffer.from(value).toString('base64url')).join('.'),
  'JSON authorization header':'{"Authorization":"Basic '+Buffer.from('fixture:user').toString('base64')+'"}'
};

for(const [name,marker] of Object.entries(examples)) {
  test(`${name} is masked in request, review metadata and audit diff`,()=>{
    const original=Buffer.from(`fixture output ${marker}`),safe=Buffer.from('ordinary output');
    const request=requestSummary({operation:'write',path:'report.txt',content:original.toString()});
    assert.equal(request.preview,'[redacted]');
    assert.equal(request.sha256,createHash('sha256').update(original).digest('hex'));
    assert.equal(taskRequestPreview(original.toString()),'[redacted]');
    for(const change of [fileDiff('report.txt',null,original),fileDiff('report.txt',original,safe),fileDiff('report.txt',original,null)]) {
      assert.equal(change.omitted,'sensitive');
      assert.equal(change.diff,undefined);
      assert.ok(change.before?.sha256 || change.after?.sha256);
    }
  });
}

test('ordinary format documentation and output without credential values stay visible',()=>{
  const text='Identifiers ASIA and github_pat_ are documented prefixes. Version 1.23.45.';
  assert.equal(taskRequestPreview(text),text);
  assert.match(fileDiff('report.txt',null,Buffer.from(text)).diff,/documented prefixes/);
});

test('current audit display masks historic request and diff text without mutating historical evidence',()=>{
  const marker=examples['GitHub fine-grained format'];
  const events=[
    {type:'session.started',request:'fixture '+marker},
    {type:'action.requested',request:{path:'sample.txt',preview:marker,sha256:'example-metadata'}},
    {type:'action.executed',changes:[{path:'sample.txt',diff:'+'+marker,truncated:false,after:{sha256:'example-metadata'}}]},
    {type:'action.executed',changes:[{path:'public.txt',diff:'+ordinary addition',truncated:false}]}
  ];
  const original=JSON.stringify(events),displayed=audit.auditEventsForDisplay(events);
  assert.ok(!JSON.stringify(displayed).includes(marker));
  assert.equal(displayed[0].request,'[redacted]');
  assert.deepEqual(displayed[1].request,{path:'sample.txt',preview:'[redacted]',sha256:'example-metadata'});
  assert.deepEqual(displayed[2].changes,[{path:'sample.txt',omitted:'sensitive',after:{sha256:'example-metadata'}}]);
  assert.deepEqual(displayed[3],events[3]);
  assert.equal(JSON.stringify(events),original);
});

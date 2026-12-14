import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPrefixHistory} from '../src/prefix-proof.js';
import {recordUsage,aggregateLedger} from '../src/ledger.js';
test('UTF8 exact bytes and order',()=>{const h=createPrefixHistory();h.record('{"messages":[{"content":"中文","role":"user"}],"tools":[]}');assert.equal(h.record('{"messages":[{"role":"user","content":"中文"}],"tools":[]}').pureAppend,false)});
test('append proof',()=>{const h=createPrefixHistory();h.record('{"messages":[{"content":"中"}]}');assert.equal(h.record('{"messages":[{"content":"中"},{"content":"next"}]}').pureAppend,true)});
test('missing usage stays unknown and reasoning separate',()=>{const r=recordUsage({prompt_tokens:100,completion_tokens:20,completion_tokens_details:{reasoning_tokens:10}});assert.equal(r.credit,null);assert.equal(aggregateLedger([r]).completion,20);assert.equal(aggregateLedger([r]).weightedCached,null)});
test('ledger percentiles, reasoning subset and partial cost coverage',()=>{
 const rows=[10,20,30,40].map((ttft,i)=>recordUsage({prompt_tokens:100,completion_tokens:20,completion_tokens_details:{reasoning_tokens:10},...(i===3?{}:{credit:2})},{ttft,failed:i===3,usageMissing:i===3}));
 const r=aggregateLedger(rows);assert.equal(r.ttftMedian,25);assert.equal(r.ttftP90,40);assert.equal(r.completion,80);assert.equal(r.reasoning,40);assert.equal(r.outputReasoningShare,.5);
 assert.equal(r.credit,null);assert.equal(r.observedCredit,6);assert.deepEqual(r.coverage.credit,{known:3,total:4});assert.equal(r.counts.failed,1);assert.equal(r.netBenefit.classification,'legacyEstimate');assert.equal(r.netBenefit.causal,false);
 assert.equal(aggregateLedger([]).credit,null);assert.equal(recordUsage(null).prompt,null);
});

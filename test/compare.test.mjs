import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recordUsage,aggregateLedger} from '../src/ledger.js';
test('invalid tokens unknown and finite refund retained',()=>{const r=recordUsage({prompt_tokens:10,cached_tokens:11,completion_tokens:-1,credit:-2});assert.equal(r.cached,null);assert.equal(r.completion,null);assert.equal(r.credit,-2);assert.equal(aggregateLedger([r]).activeDuration,null)});

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { zstdCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {createHash} from 'node:crypto';
const cli=fileURLToPath(new URL('../scripts/compare-sessions.mjs',import.meta.url));
const base=process.env.AI_TMP_ROOT||os.tmpdir();
const usage=(prompt,cached,completion,reasoning,credit)=>({prompt_tokens:prompt,prompt_tokens_details:{cached_tokens:cached},completion_tokens:completion,total_tokens:prompt+completion,completion_tokens_details:{reasoning_tokens:reasoning},credit});

async function ledgerFixture(rows,check){
 const root=await fs.mkdtemp(path.join(base,'ai-tmp_smart-ledger_'));
 try{const file=path.join(root,'ledger.jsonl');await fs.writeFile(file,rows.map(JSON.stringify).join('\n'));const r=JSON.parse(execFileSync(process.execPath,[cli,'--left',file,'--right',file,'--json'],{encoding:'utf8'})).left;check(r);}finally{await fs.rm(root,{recursive:true});}
}
test('cross-source IDs differ, exact usage plus unique time keeps wire once; native summary usage is not charged twice',async()=>{
 const u=usage(20,10,4,2,1);
 await ledgerFixture([{req_id:'wire',ts:1000,raw_usage:u,ttft_ms:10,total_ms:30,final_wire_verified:true},
  {record_type:'request',req_id:'smart',ts:1000,session_hash:'s',purpose:'compaction',raw_usage:u,ttft_ms:999},
  {record_type:'native-compaction',status:'summary',compaction_id:'c',summary_usage:u}],r=>{
  assert.equal(r.summarySteps,1);assert.equal(r.steps,0);assert.equal(r.credit,1);assert.equal(r.allObserved.credit,1);assert.equal(r.summary.ttftMedian,10);assert.equal(r.crossSourceMatched,1);assert.equal(r.compressionCount,1);
 });
});
test('failed calls without usage are visible, title-only records are not main steps',async()=>{
 await ledgerFixture([{record_type:'request',req_id:'title',session_hash:'s',purpose:'title',raw_usage:usage(10,0,2,1,.02)},
  {req_id:'failed',session_hash:'s',ts:2000,http_status:401,observation:'error',raw_usage:null}],r=>{
  assert.equal(r.steps,0);assert.equal(r.titleSteps,1);assert.equal(r.allObserved.steps,2);assert.equal(r.allObserved.credit,null);assert.equal(r.allObserved.observedCredit,.02);assert.equal(r.allObserved.counts.failed,1);assert.equal(r.allObserved.counts.missingUsage,1);
 });
});
test('explicit different purposes survive identical usage and timestamp',async()=>{
 const u=usage(20,0,4,2,1);
 await ledgerFixture([{req_id:'wire',ts:1000,purpose:'title',raw_usage:u},
  {record_type:'request',req_id:'smart',ts:1000,purpose:'user',raw_usage:u}],r=>{
  assert.equal(r.main.steps,1);assert.equal(r.title.steps,1);assert.equal(r.allObserved.credit,2);assert.equal(r.crossSourceMatched,0);assert.equal(r.attributionAmbiguities,0);
 });
});
test('native summary-only LLM evidence keeps unobserved credit unknown',async()=>{
 await ledgerFixture([{type:'compaction/summary',seq:1,data:{compactionId:'native',llmStreamCall:true,usage:{inputTokens:20,cacheReadTokens:5,outputTokens:4}}}],r=>{
  assert.equal(r.summary.steps,1);assert.equal(r.summary.prompt,25);assert.equal(r.summary.credit,null);assert.ok(r.warnings.includes('NATIVE_SUMMARY_USAGE_ONLY'));
 });
});
test('native summary dedup matches individual usage and time, not counts or failed calls',async()=>{
 const native=[{type:'compaction/start',seq:2,time:1100,data:{compactionId:'a'}},
  {type:'compaction/summary',seq:3,time:1190,data:{compactionId:'a',llmStreamCall:true,usage:{inputTokens:100,outputTokens:5,totalTokens:105}}},
  {type:'compaction/start',seq:4,time:2100,data:{compactionId:'b'}},
  {type:'compaction/summary',seq:5,time:2190,data:{compactionId:'b',llmStreamCall:true,usage:{inputTokens:200,outputTokens:5,totalTokens:205}}}];
 const second={record_type:'request',req_id:'second',session_hash:'s',purpose:'compaction',ts:2110,raw_usage:{prompt_tokens:200,completion_tokens:5,total_tokens:205,credit:2}};
 await ledgerFixture([...native,second],r=>{assert.equal(r.summary.steps,2);assert.equal(r.summary.prompt,300);assert.equal(r.summary.completion,10);assert.equal(r.summary.credit,null);assert.equal(r.summary.observedCredit,2);});
 await ledgerFixture([...native,second,{record_type:'request',req_id:'failed',session_hash:'s',purpose:'compaction',ts:1110,http_status:500,observation:'error',raw_usage:null}],r=>{assert.equal(r.summary.steps,3);assert.equal(r.summary.credit,null);assert.equal(r.summary.observedCredit,2);assert.equal(r.summary.coverage.prompt.known,2);assert.equal(r.summary.counts.failed,1);});
});
test('unknown mirror purpose does not overwrite known wire title',async()=>{
 const u=usage(20,0,4,2,1);
 await ledgerFixture([{req_id:'wire',ts:1000,purpose:'title',raw_usage:u},{record_type:'request',req_id:'smart',ts:1000,purpose:'unknown',raw_usage:u}],r=>{assert.equal(r.title.steps,1);assert.equal(r.unknown.steps,0);assert.equal(r.allObserved.credit,1);assert.equal(r.crossSourceMatched,1);});
});
test('ambiguous native summary evidence is excluded and total remains unknown',async()=>{
 const events=[1,2].map(seq=>({type:'compaction/summary',seq,data:{compactionId:String(seq),llmStreamCall:true,usage:{inputTokens:100,outputTokens:5}}}));
 await ledgerFixture([...events,{record_type:'request',req_id:'wire',purpose:'compaction',raw_usage:{prompt_tokens:100,completion_tokens:5,credit:2}}],r=>{
  assert.equal(r.summary.steps,1);assert.equal(r.summary.prompt,null);assert.equal(r.summary.credit,null);assert.equal(r.summary.observedCredit,2);assert.equal(r.nativeSummaryEvidence.ambiguous,2);assert.equal(r.allObserved.attributionComplete,false);assert.ok(r.warnings.includes('NATIVE_SUMMARY_MATCH_AMBIGUOUS_EXCLUDED'));
 });
 await ledgerFixture([{type:'compaction/start',seq:1,time:1000,data:{compactionId:'a'}},{type:'compaction/summary',seq:2,time:1200,data:{compactionId:'a',llmStreamCall:true}},
  {record_type:'request',req_id:'wire',purpose:'compaction',ts:1100,raw_usage:{prompt_tokens:100,completion_tokens:5,credit:2}}],r=>{assert.equal(r.summary.steps,1);assert.equal(r.summary.credit,2);assert.equal(r.nativeSummaryEvidence.matched,1);});
});
test('ambiguous concurrent cross-source mirrors are excluded rather than double counted',async()=>{
 const u=usage(20,10,4,2,1);
 await ledgerFixture([{req_id:'w1',ts:1000,raw_usage:u},{req_id:'w2',ts:1000,raw_usage:u},
  {record_type:'request',req_id:'s',ts:1000,purpose:'user',raw_usage:u}],r=>{
  assert.equal(r.allObserved.steps,2);assert.equal(r.allObserved.credit,2);assert.equal(r.attributionAmbiguities,1);assert.equal(r.allObserved.attributionComplete,false);assert.ok(r.warnings.includes('CROSS_SOURCE_MATCH_AMBIGUOUS_EXCLUDED'));
 });
});
test('concurrent Session title windows cannot steal another session title',async()=>{
 const root=await fs.mkdtemp(path.join(base,'ai-tmp_smart-concurrent_'));
 try{
  await fs.mkdir(path.join(root,'telemetry'),{recursive:true});
  const session=id=>[{type:'session',id},{type:'turn/start',seq:1,time:1000,data:{turn:1}},
   {type:'step/start',seq:2,time:1100,data:{turn:1,step:1}},
   {type:'assistant/message',seq:3,time:1400,data:{usage:{inputTokens:100,cacheReadTokens:0,outputTokens:10,totalTokens:110}}},
   {type:'step/end',seq:4,time:1500,data:{turn:1,step:1}},
   {type:'session/title-llm-request',seq:5,time:1600,data:{}},{type:'session/title',seq:6,time:1900,data:{}},
   {type:'turn/end',seq:7,time:2000,data:{turn:1}}];
  for(const id of ['one','two']){const dir=path.join(root,'sessions',id);await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'session.v4.jsonl.zstd'),zstdCompressSync(Buffer.from(session(id).map(JSON.stringify).join('\n'))));}
  await fs.writeFile(path.join(root,'telemetry','wire-tap-fixture.jsonl'),[
   {req_id:'main',ts:1200,raw_usage:usage(100,0,10,2,1)},
   {req_id:'title',ts:1700,stream:false,raw_usage:usage(20,0,2,0,.02)}].map(JSON.stringify).join('\n'));
  const r=JSON.parse(execFileSync(process.execPath,[cli,'--left','one','--right','two','--json'],{encoding:'utf8',env:{...process.env,DSH_HOME:root}})).left;
  assert.equal(r.titleSteps,0);assert.equal(r.allObserved.credit,null);assert.equal(r.unattributedObserved.credit,1.02);assert.ok(r.warnings.includes('TITLE_ATTRIBUTION_AMBIGUOUS'));assert.ok(r.warnings.includes('MAIN_ATTRIBUTION_AMBIGUOUS_EXCLUDED'));assert.equal(r.allObserved.attributionComplete,false);
  await fs.writeFile(path.join(root,'telemetry','wire-tap-fixture.jsonl'),[
   {req_id:'main',ts:1200,raw_usage:usage(100,0,10,2,1)},
   {req_id:'title',session_hash:createHash('sha256').update('one').digest('hex').slice(0,12),purpose:'title',ts:1700,raw_usage:usage(20,0,2,0,.02)}].map(JSON.stringify).join('\n'));
  const bound=JSON.parse(execFileSync(process.execPath,[cli,'--left','one','--right','two','--json'],{encoding:'utf8',env:{...process.env,DSH_HOME:root}})).left;
  assert.equal(bound.title.steps,1);assert.equal(bound.title.credit,.02);assert.equal(bound.allObserved.observedCredit,.02);assert.ok(!bound.warnings.includes('TITLE_ATTRIBUTION_AMBIGUOUS'));
 }finally{await fs.rm(root,{recursive:true});}
});

test('CLI mixed ledger excludes auxiliaries, prefers final, includes summary costs and deduplicates native compaction',async()=>{
 const root=await fs.mkdtemp(path.join(base,'ai-tmp_smart-compare_'));
 try{
  const file=path.join(root,'ledger.jsonl');const rows=[
   {record_type:'request',req_id:'u',session_hash:'s',purpose:'user',raw_usage:usage(999,0,10,3,999),final_wire_verified:false},
   {record_type:'request',req_id:'u',session_hash:'s',purpose:'user',raw_usage:usage(100,80,10,3,2),final_wire_verified:true,total_ms:1000},
   {record_type:'request',req_id:'c',session_hash:'s',purpose:'compaction',raw_usage:usage(50,0,5,2,1),final_wire_verified:true,total_ms:200},
   {record_type:'request',req_id:'t',session_hash:'s',purpose:'other',raw_usage:usage(1,0,1,0,999),final_wire_verified:true},
   {record_type:'policy',session_hash:'s',decision:'cold'},
   {record_type:'compaction',session_hash:'s',status:'success',compaction_id:'own'},
   {record_type:'native-compaction',session_hash:'s',status:'start',compaction_id:'native'},
   {record_type:'native-compaction',session_hash:'s',status:'summary',compaction_id:'native'},
   {record_type:'native-compaction',session_hash:'s',status:'end',compaction_id:'native'},
   {record_type:'compaction-benefit',session_hash:'s',netBenefit:{status:'estimated',value:20}}
  ];await fs.writeFile(file,rows.map(JSON.stringify).join('\n'));
  const r=JSON.parse(execFileSync(process.execPath,[cli,'--left',file,'--right',file,'--json'],{encoding:'utf8'})).left;
  assert.equal(r.steps,1);assert.equal(r.summarySteps,1);assert.equal(r.excludedOther,1);assert.equal(r.credit,3);
  assert.equal(r.prompt,150);assert.equal(r.cached,80);assert.equal(r.reasoning,5);assert.equal(r.completion,15);
  assert.equal(r.compressionCount,1);assert.equal(r.estimatedTokenBalance.value,20);assert.equal(r.estimatedTokenBalance.netCreditSavings,null);
 }finally{await fs.rm(root,{recursive:true});}
});

test('CLI missing request usage remains unknown and multiple sessions require a selector',async()=>{
 const root=await fs.mkdtemp(path.join(base,'ai-tmp_smart-compare_'));
 try{
  const file=path.join(root,'ledger.jsonl');
  await fs.writeFile(file,[{record_type:'request',req_id:'1',session_hash:'s',purpose:'user',raw_usage:usage(10,5,1,0,1)},
    {record_type:'request',req_id:'2',session_hash:'s',purpose:'user',raw_usage:null}].map(JSON.stringify).join('\n'));
  let r=JSON.parse(execFileSync(process.execPath,[cli,'--left',file,'--right',file,'--json'],{encoding:'utf8'})).left;
  assert.equal(r.credit,null);assert.equal(r.coverage.credit.known,1);assert.equal(r.coverage.credit.total,2);
  await fs.appendFile(file,'\n'+JSON.stringify({record_type:'request',req_id:'3',session_hash:'other',raw_usage:usage(10,0,1,0,1)}));
  assert.throws(()=>execFileSync(process.execPath,[cli,'--left',file,'--right',file,'--json'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}),e=>String(e.stderr).trim()==='AMBIGUOUS_SESSION');
  r=JSON.parse(execFileSync(process.execPath,[cli,'--left',file,'--right',file,'--session','other','--json'],{encoding:'utf8'})).left;
  assert.equal(r.steps,0);assert.equal(r.unknown.steps,1);assert.equal(r.allObserved.credit,1);
 }finally{await fs.rm(root,{recursive:true});}
});

test('CLI native Session counts successful compress tool calls and uses turn boundaries',async()=>{
 const root=await fs.mkdtemp(path.join(base,'ai-tmp_smart-session_'));
 try{
  const dir=path.join(root,'sessions','workspace','session-fixture');await fs.mkdir(dir,{recursive:true});await fs.mkdir(path.join(root,'telemetry'));
  const records=[{type:'session',id:'fixture'},
   {type:'turn/start',seq:1,time:1000,data:{turn:1}},{type:'step/start',seq:2,time:1100,data:{turn:1,step:1}},
   {type:'assistant/message',seq:3,time:2000,data:{usage:{inputTokens:80,cacheReadTokens:20,outputTokens:10,totalTokens:110}}},
   {type:'tool/call',seq:4,time:2100,data:{name:'compress',callId:'c'}},
   {type:'tool/result',seq:5,time:2200,data:{message:{toolCallId:'c',isError:false}}},
   {type:'step/end',seq:6,time:2500,data:{turn:1,step:1}},{type:'turn/end',seq:7,time:3000,data:{turn:1}},
   {type:'session/title',seq:8,time:999999,data:{}}];
  await fs.writeFile(path.join(dir,'session.v4.jsonl.zstd'),zstdCompressSync(Buffer.from(records.map(JSON.stringify).join('\n'))));
  await fs.writeFile(path.join(root,'telemetry','wire-tap-fixture.jsonl'),JSON.stringify({req_id:'r',ts:new Date(1200).toISOString(),raw_usage:usage(100,20,10,3,2),total_ms:800,ttft_ms:100,final_wire_verified:true}));
  const r=JSON.parse(execFileSync(process.execPath,[cli,'--left','fixture','--right','fixture','--json'],{encoding:'utf8',env:{...process.env,DSH_HOME:root}})).left;
  assert.equal(r.steps,1);assert.equal(r.prompt,100);assert.equal(r.credit,2);assert.equal(r.compressionCount,1);
  assert.equal(r.activeDuration,2000);assert.equal(r.wallClock,2000);assert.equal(r.wireDuration,800);
  const session_hash=createHash('sha256').update('fixture').digest('hex').slice(0,12);
  await fs.writeFile(path.join(root,'telemetry','wire-tap-fixture.jsonl'),['retry1','retry2'].map(req_id=>JSON.stringify({req_id,session_hash,purpose:'user',ts:1200,raw_usage:usage(100,20,10,3,2)})).join('\n'));
  const retry=JSON.parse(execFileSync(process.execPath,[cli,'--left','fixture','--right','fixture','--json'],{encoding:'utf8',env:{...process.env,DSH_HOME:root}})).left;
  assert.equal(retry.main.steps,2);assert.equal(retry.prompt,200);assert.equal(retry.credit,4);assert.ok(retry.warnings.includes('NATIVE_USAGE_NOT_ADDED_TO_OBSERVED_REQUESTS'));
  await fs.writeFile(path.join(root,'telemetry','wire-tap-fixture.jsonl'),JSON.stringify({req_id:'different',session_hash,purpose:'user',ts:1200,raw_usage:usage(101,20,10,3,2)}));
  const fallback=JSON.parse(execFileSync(process.execPath,[cli,'--left','fixture','--right','fixture','--json'],{encoding:'utf8',env:{...process.env,DSH_HOME:root}})).left;
  assert.equal(fallback.main.steps,1);assert.equal(fallback.prompt,101);assert.equal(fallback.credit,2);
  const titled=records.filter(r=>r.type!=='session/title').concat([{type:'session/title-llm-request',seq:8,time:2600,data:{}},{type:'session/title',seq:9,time:2900,data:{}}]);
  await fs.writeFile(path.join(dir,'session.v4.jsonl.zstd'),zstdCompressSync(Buffer.from(titled.map(JSON.stringify).join('\n'))));
  await fs.writeFile(path.join(root,'telemetry','wire-tap-fixture.jsonl'),[
   {req_id:'main',session_hash,purpose:'user',ts:1200,raw_usage:usage(100,20,10,3,2)},
   {req_id:'old-title',session_hash,purpose:'other',ts:2700,raw_usage:usage(20,0,2,0,.02)}].map(JSON.stringify).join('\n'));
  const title=JSON.parse(execFileSync(process.execPath,[cli,'--left','fixture','--right','fixture','--json'],{encoding:'utf8',env:{...process.env,DSH_HOME:root}})).left;
  assert.equal(title.main.steps,1);assert.equal(title.title.steps,1);assert.equal(title.other.steps,0);assert.equal(title.allObserved.credit,2.02);
 }finally{await fs.rm(root,{recursive:true});}
});

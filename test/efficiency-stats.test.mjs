// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { measureEfficiency } from '../src/efficiency-stats.js';

const key='abc123def456',version='0.3.0';
function sample(ts,record_type,extra={}) {
  return {ts,session_hash:key,plugin_version:version,schema:2,record_type,private:'HIDDEN_NOTE',...extra};
}
const request=(t,id,reasoning=1)=>sample(t,'request',{purpose:'user',validated_user_usage:true,req_id:id,
  raw_usage:{prompt_tokens:120,completion_tokens:80,total_tokens:200,completion_tokens_details:{reasoning_tokens:reasoning}}});
const native=(t,step,turn=1)=>sample(t,'native-measurement',{role:'assistant',turn,step,usage:{inputTokens:20,cacheReadTokens:100,outputTokens:80,totalTokens:200}});
const tool=(t,status='same_transition')=>sample(t,'tool-output',{status,changed:true});
const events=[request(100,'a'),native(200,1),tool(210),tool(300,'completed_job_labels'),request(500,'b',39),native(730,2),
  sample(790,'efficiency-advice',{reason:'reasoning'}),sample(791,'tool-output',{changed:true,status:'focused_matches',focused_lines:4})];

test('sort by request start and measure one gap after the last concurrent tool, without counting title, mirror, duplicate or content',()=>{
  const [r]=measureEfficiency([...events.toReversed(),request(100,'a'),{...request(99,'aux'),purpose:'title'},
    {...request(230,'mirror'),schema:1},sample(750,'native-compaction')]);
  assert.equal(r.matchedSteps,2);assert.equal(r.wireToAssistant.sumMs,330);
  assert.equal(r.observedReasoningShare,.25);assert.equal(r.zeroOrOneReasoningSteps,1);
  assert.equal(r.assistantToLastTool.count,1);assert.equal(r.assistantToLastTool.sumMs,100);
  assert.equal(r.lastToolToNextWire.medianMs,200);
  assert.equal(r.outputs.same_transition,1);assert.equal(r.outputs.completed_job_labels,1);
  assert.equal(r.hints.reasoning,1);assert.equal(r.focusedLines,4);
  assert.doesNotMatch(JSON.stringify(r),/HIDDEN_NOTE/);
});

test('unknowns, retries, unmatched usage, other turns and version changes are excluded from paired gaps',()=>{
  for(const second of [
    [request(400,'extra'),request(500,'b'),native(730,2)],
    [{...request(500,'b'),validated_user_usage:false},native(730,2)],
    [request(500,'b'),{...native(730,2),usage:{inputTokens:199,outputTokens:80,totalTokens:200}}],
    [request(500,'b'),native(730,1,2)],[request(500,'b'),native(730,3)],
    [request(500,'b'),{...native(730,2),plugin_version:'0.2.0'}]
  ]){
    const rr=measureEfficiency([...events.slice(0,4),...second]);
    assert.ok(rr.every(r=>!r.lastToolToNextWire.count && r.lastToolToNextWire.sumMs===null));
  }
  const [partial]=measureEfficiency([request(100,'retry'),request(200,'retry2'),native(250,1),request(300,'pending')]);
  assert.equal(partial.unmatchedSteps,1);assert.equal(partial.pendingRequests,1);
  assert.equal(partial.observedReasoningTokens,null);assert.equal(partial.observedReasoningShare,null);
  assert.equal(measureEfficiency(events,['000000000000']).length,0);
});

test('CLI measurement works with only numeric telemetry and does not need a sessions folder',()=>{
  const root=realpathSync(process.env.AI_TMP_ROOT||os.tmpdir());
  const dir=mkdtempSync(path.join(root,'ai-tmp_smart-measure_'));
  try{
    mkdirSync(path.join(dir,'telemetry'));
    writeFileSync(path.join(dir,'telemetry','smart-context-20260101.jsonl'),events.map(r=>JSON.stringify(r)).join('\n'));
    const cli=fileURLToPath(new URL('../scripts/replay-efficiency.mjs',import.meta.url));
    const answer=execFileSync(process.execPath,[cli,'--measure',key],{encoding:'utf8',env:{...process.env,DSH_HOME:dir}});
    assert.deepEqual(JSON.parse(answer).samples,measureEfficiency(events));
    assert.doesNotMatch(answer,/HIDDEN_NOTE/);
  }finally{
    assert.equal(path.dirname(realpathSync(dir)),root);
    rmSync(dir,{recursive:true});
  }
});

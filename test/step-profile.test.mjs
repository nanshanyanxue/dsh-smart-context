// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {stepProfile} from '../scripts/step-profile.mjs';
import {measureEfficiency} from '../src/efficiency-stats.js';
const hash='001122334455';
function example(){
  const events=[],rows=[];
  const usage={inputTokens:30,cacheReadTokens:50,outputTokens:20,totalTokens:100};
  for(let step=1;step<=3;step++){
    const n=step*100,d={turn:1,step},id='call-'+step;
    const add=(type,i,data={})=>events.push({type,time:n+i,data:{...d,...data}});
    const shared={schema:2,plugin_version:'0.2.0',session_hash:hash};
    rows.push({...shared,record_type:'request',ts:n+12,req_id:id,purpose:'user',session_source:'single-inflight',
      validated_user_usage:true,provider:'workbuddy',model:'test',messages_count:step*2,
      raw_usage:{prompt_tokens:80,prompt_cache_hit_tokens:50,completion_tokens:20,total_tokens:100,
        completion_tokens_details:{reasoning_tokens:1}},
      prefix_proof:{previousMessageCount:2*step-2,oldPrefixByteIdentical:true,oldMessagesByteIdentical:true,
        pureAppend:true,stableByteIdentical:true}},
      {...shared,ts:n+52,record_type:'native-measurement',role:'assistant',usage,...d});
    const command="$x=[IO.File]::ReadAllText('C:\\PRIVATE_PATH.js'); $x."+
      (step===2?'Substring(8300,500)':"IndexOf('PRIVATE_QUERY')");
    add('step/start',0);
    add('assistant/message',52,{usage,stream:[{type:'reasoning-chunks',time0:n+25},{type:'tool-call-chunks',time0:n+32}]});
    add('tool/call',53,{name:'pwsh',callId:id,arguments:JSON.stringify({command})});
    add('job/settled',59,{kind:'pwsh',status:'completed',detail:'exit code: 0',toolCall:{callId:id}});
    add('tool/result',60,{message:{toolCallId:id,content:[{type:'text',text:'PRIVATE_CONTENT 8555'}]}});
    add('step/end',79);
  }
  return {events,rows};
}
test('phase joins exclude pauses, account for append misses, flag both directions without source text',()=>{
  const {events,rows}=example();
  const s=stepProfile(events,rows,hash);
  assert.equal(s.timed,3);assert.equal(s.direct,0);assert.equal(s.betweenSteps.medianMs,21);
  assert.equal(s.stepToRequest.sumMs,36);assert.equal(s.requestToFirstGroup.sumMs,39);
  assert.equal(s.firstGroupToMessage.sumMs,81);
  assert.equal(s.comparableAppend.count,2);assert.equal(s.comparableAppend.uncached,60);
  assert.deepEqual([s.literalOffsets.positions,s.literalOffsets.extractions,s.literalOffsets.afterLookup,
    s.literalOffsets.beforeLookup,s.literalOffsets.lowReasoning],[2,1,1,1,1]);
  assert.doesNotMatch(JSON.stringify(s),/PRIVATE_|8555|call-/);
  const [a]=measureEfficiency(rows);
  assert.equal(a.usageTotals.promptTokens,240);assert.equal(a.usageTotals.uncached,90);
  assert.equal(a.streamToRequest.medianMs,null);
});
test('ambiguous, wrong-step or reversed timelines and unresolved command status cannot form pairs',()=>{
  for(const issue of ['ambiguous','bad-time','early','duplicate-message','wrong-step']){
    const {events,rows}=example();
    if(issue==='ambiguous')rows.push({...rows[2],req_id:'retry'});
    if(issue==='bad-time')rows[2].ts=233;
    if(issue==='early')rows[2].ts=199;
    if(issue==='duplicate-message')events.push(events.find(e=>e.type==='assistant/message'&&e.data.step===2));
    if(issue==='wrong-step')rows[3].step=4;
    const s=stepProfile(events,rows,hash);
    assert.ok(s.timed<3,issue);assert.equal(s.literalOffsets.withUsage,0);
    assert.equal(s.comparableAppend.count,0);
  }
  for(const issue of ['failed','background','different-source','status','second-call']){
    const {events,rows}=example();
    if(issue==='failed')events[3].data.detail='exit code: 1';
    if(issue==='background')events[2].data.arguments=JSON.stringify({...JSON.parse(events[2].data.arguments),run_in_background:true});
    if(issue==='different-source')events[2].data.arguments=events[2].data.arguments.replace('PRIVATE_PATH','other');
    if(issue==='status')events[4].data.message.content[0].text+=' [stderr]';
    if(issue==='second-call')events.push(events[2]);
    const s=stepProfile(events,rows,hash);
    assert.equal(s.literalOffsets.afterLookup,0);assert.equal(s.literalOffsets.beforeLookup,1);
  }
  const missing=measureEfficiency([example().rows[1]])[0];
  assert.equal(missing.usageTotals.uncached,null);assert.equal(missing.usageTotals.outputTokens,null);
});

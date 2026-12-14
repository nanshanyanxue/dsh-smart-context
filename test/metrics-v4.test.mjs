// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createTelemetry } from '../src/telemetry.js';
import { counters,matchesUsage } from '../src/usage.js';
import { recordUsage } from '../src/ledger.js';
import { readEnvelope } from '../src/wire/envelope.js';
import { compactEvidence,createPrefixHistory } from '../src/prefix-proof.js';
import { createSSEObserver,matchRequest,cacheStats } from '../src/wire/sse.js';
import { createOverview } from '../src/overview.js';
import { createStatus } from '../src/http.js';

const letters='中\\"`{}[\t😀][\r\n';
test('raw byte spans survive Unicode, nested structures and escaped top-level keys',()=>{
  const values=[{id:letters,content:[{str:letters},[1,false,0,null,{}]]},null,1e-7,letters];
  const text=' \n{"字段": "中文","\\u006dessages": '+JSON.stringify(values,null,1)+' }\r';
  const v=readEnvelope(text);
  assert.deepEqual(v.body.messages,values);
  for(const [i,x] of v.messages.entries()) assert.deepEqual(JSON.parse(v.bytes.subarray(x.start,x.end)),values[i]);
  assert.deepEqual(v.fields.map(x=>x.key),['字段','messages']);
  assert.throws(()=>readEnvelope('{"messages":[],"\\u006dessages":{}}'),/ambiguous/);
  assert.throws(()=>readEnvelope(Buffer.from([123,34,0xc3,34,58,48,125])));
  assert.throws(()=>readEnvelope('{"a":'+'['.repeat(130)+']'.repeat(130)+'}'),/budget/);
  assert.throws(()=>readEnvelope('{"x":1}{}'));
});
test('prefix evidence distinguishes retries, system messages, separators, appends and changed tails',()=>{
  const h=createPrefixHistory(), add=s=>h.record('{"messages":'+s+'}').change;
  assert.equal(add('[1]'),'first');
  assert.equal(add('[10]'),'history');
  assert.equal(add('[10]'),'repeat');
  assert.equal(add('[ 10 ]'),'separators');
  assert.equal(add('[ 10 ,20]'),'append');
  assert.equal(add('[{"role":"system","content":"a"}]'),'system');
  assert.equal(add('[{"role":"system","content":"b"}]'),'system');
  assert.equal(h.record('{"messages":[],"tools":[]}').change,'tools');
  assert.equal(h.record('{"messages":[],"tools":[],"model":"m"}').change,'model');
  assert.equal(h.record('{"messages":null}').change,'unsupported');
});
test('prefix memory is bounded, fixed metadata has no message, header or array of digests',()=>{
  const h=createPrefixHistory({maxEntries:1});
  const messages=Array.from({length:1500},(_,i)=>({role:'user',content:letters+' content-'+i}));
  function record(k){return h.record(JSON.stringify({messages,tools:[{name:'private-name'}]}),k);}
  record('a');messages.push({role:'assistant',content:letters});
  const proof=record('a'), serialized=JSON.stringify(compactEvidence(proof));
  assert.equal(proof.matchedOldMessages,1500);assert.equal(proof.pureAppend,true);
  assert.ok(serialized.length<700);assert.doesNotMatch(serialized,/private-name|content-|messageSpans|字段/);
  record('b');assert.equal(record('a').change,'first');
  const small=createPrefixHistory({maxBytes:100});
  assert.equal(small.record('{"messages":[]}').resetReason,'proof-budget');
  assert.equal(small.record('{"messages":[]}').change,'first');
});
test('known routes only, Messages exact target; no arbitrary compatible hosts or file endpoints',()=>{
  const match=url=>matchRequest(url,{method:'POST'});
  const endpoint='https://api.deepseek.com/anthropic/v1/messages';
  assert.equal(match(endpoint).protocol,'messages');
  for(const url of [endpoint+'/files',endpoint.replace('com','com.example.org'),endpoint.replace('https:','http:'),
      endpoint.replace('com','com:444'),endpoint.replace('//','//user@')])assert.equal(match(url),null);
  assert.equal(matchRequest(endpoint),null);
  assert.equal(match('https://www.workbuddy.ai/v2/chat/completions').route_family,'workbuddy');
});
const chat={prompt_cache_hit_tokens:80,prompt_cache_miss_tokens:20,completion_tokens:10,
  completion_thinking_tokens:6,total_tokens:110,credit:-1};
test('shared accounting for cache-only input, alias conflicts, refunds and native cache writes',()=>{
  assert.equal(cacheStats(chat).wire_cache_hit_rate,.8);
  assert.deepEqual(counters(chat),{prompt:100,cached:80,completion:10,total:110,reasoning:6,credit:-1,valid:true});
  assert.equal(recordUsage(chat).prompt,100);
  assert.equal(counters({...chat,prompt_tokens_details:{cached_tokens:70}}).cached,null);
  assert.equal(counters({...chat,prompt_tokens:99}).valid,false);
  assert.equal(counters({...chat,cached_tokens:0,cache_read_input_tokens:0}).cached,80);
  assert.equal(counters({...chat,total_tokens:109}).valid,false);
  assert.equal(counters({}).valid,false);
  assert.equal(counters({prompt_tokens:-1}).valid,false);
  assert.equal(counters({input_tokens:20,output_tokens:10,cache_read_input_tokens:75,cache_creation_input_tokens:5}).prompt,100);
  assert.ok(matchesUsage({inputTokens:20,cacheReadTokens:75,cacheWriteTokens:5,totalTokens:110,outputTokens:10},
    {input_tokens:20,output_tokens:10,cache_read_input_tokens:75,cache_creation_input_tokens:5}));
});
const frames=events=>events.map(x=>'data: '+JSON.stringify(x)+'\r\n\r\n').join('');
const messages=[
  {type:'message_start',message:{usage:{input_tokens:20,cache_read_input_tokens:75,cache_creation_input_tokens:5,output_tokens:1}}},
  {type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}},
  {type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'private-thought'}},
  {type:'content_block_stop',index:0},
  {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:10}},
  {type:'message_stop'},
];
function read(text,protocol='chat') {
  const p=createSSEObserver({},100,protocol);
  for (const byte of Buffer.from(text)) p.push(Buffer.from([byte]),140);
  return p.finish(160);
}
test('Messages SSE retains cumulative usage only and requires settled message_stop',()=>{
  const complete=read(frames(messages),'messages');
  assert.equal(complete.ttft_ms,40);assert.equal(complete.saw_done,true);
  assert.equal(complete.raw_usage.output_tokens,10);
  assert.equal(cacheStats(complete.raw_usage).wire_cache_hit_rate,.75);
  assert.doesNotMatch(JSON.stringify(complete),/private-thought/);
  for(const stream of [messages.slice(1),messages.slice(0,-1),messages.filter((_,i)=>i!==3),
      messages.filter((_,i)=>i!==4),[messages[0],...messages], [...messages.slice(0,-2),
      {type:'message_delta',usage:{output_tokens:-1}},messages.at(-1)]]) {
    const bad=read(frames(stream),'messages');
    assert.equal(bad.observation,'error');assert.equal(bad.raw_usage,null);
  }
});
test('non-streaming JSON has no invented TTFT, no response body, and withholds unsafe usage',()=>{
  const r=read(JSON.stringify({choices:[{message:{content:letters+' private-body'}}],usage:chat}));
  assert.deepEqual(r.raw_usage,chat);assert.equal(r.ttft_ms,null);
  assert.doesNotMatch(JSON.stringify(r),/private-body/);
  assert.equal(read('{"usage":{"text":"never"}}').usage_redacted,true);
  assert.equal(read('{"usage":').observation_reason,'malformed_json');
  assert.equal(read('{"error":{"message":"private"}}').observation_reason,'provider_error');
});
test('corrupt or cut off final frame invalidates previous partial counts',()=>{
  for (const suffix of ['','data: {"usage":','data: oops\n\ndata: [DONE]\n\n']){
    const r=read(frames([{usage:chat}])+suffix);
    assert.equal(r.raw_usage,null);assert.equal(r.observation,'error');
  }
});
test('real undici loopback requests for both protocols keep raw bodies out of the ledger',async t=>{
  const responses=[frames(messages),JSON.stringify({usage:chat}),JSON.stringify({usage:{}}),frames([{usage:chat}])];
  const records=[],server=createServer((req,res)=>{req.resume();res.end(responses.shift());}).listen(0,'127.0.0.1');
  await once(server,'listening');
  const observer=createTelemetry({matchRequest:url=>({route_family:'deepseek',protocol:url.endsWith('/messages')?'messages':'chat'}),
    onRecord:r=>records.push(r)}).install();
  t.after(()=>{observer.dispose();server.closeAllConnections();server.close();});
  for(const pathname of ['messages','json','empty','cut']){
    const stream=observer.wrapStream({sessionId:'s-private',provider:'deepseek',model:'test'},async function*(){
      const res=await fetch('http://127.0.0.1:'+server.address().port+'/'+pathname,
        {method:'POST',body:JSON.stringify({model:'test',messages:[{content:'hidden-question'}]})});
      yield await res.text();
    });
    for await(const chunk of stream) assert.ok(chunk);
    await observer.drain();
  }
  assert.equal(records.length,4);
  assert.deepEqual(records.map(r=>r.validated_user_usage),[true,true,false,false]);
  assert.equal(records[0].wire_cache_hit_rate,.75);
  assert.equal(records[1].wire_cache_hit_rate,.8);
  assert.equal(observer.lastForSession('s-private'),records[1]);
  assert.doesNotMatch(JSON.stringify(records),/s-private|private-thought|hidden-question/);
});
const id='abcdef012345';
test('overview keeps raw accounting, deduplicates physical repeats and compaction, and never leaks bodies',()=>{
  const view=createOverview({maxSessions:2});
  const row={record_type:'request',purpose:'user',session_hash:id,req_id:'unique',final_wire_verified:true,
    validated_user_usage:true,usage_final_wire_verified:true,raw_usage:chat,prefix_proof:{change:'repeat'},
    session_source:'single-inflight',extra:'private',ttft_ms:120,total_ms:800,ts:800};
  view.event(id,{type:'step/start',data:{turn:1,step:1},time:0});
  view.event(id,{type:'tool/call',data:{callId:'a',turn:1,step:1},time:100});
  view.event(id,{type:'tool/result',data:{message:{toolCallId:'a'},turn:1,step:1},time:250});
  view.event(id,{type:'step/start',data:{turn:1,step:2},time:500});
  view.observe(row);view.observe(row);
  view.observe({...row,attempt:2,session_source:'als'});
  view.observe({...row,req_id:'title',purpose:'title'});
  view.observe({...row,req_id:'bad',http_status:500,usage_final_wire_verified:false});
  view.observe({...row,session_hash:null,dropped_observations:2});
  const compact=status=>view.observe({record_type:'native-compaction',session_hash:id,compaction_id:'x',status,failed:status==='end'});
  view.event(id,{type:'request/context',data:{contextWindow:100}});
  const use=()=>view.observe({record_type:'native-measurement',session_hash:id,usage:{totalTokens:95}});
  use();assert.equal(view.pressure(id),.95);
  view.event(id,{type:'assistant/message',data:{}});assert.equal(view.pressure(id),null);
  use();compact('start');compact('start');use();assert.equal(view.pressure(id),null);
  compact('summary');compact('summary');compact('prune');compact('end');compact('end');
  assert.equal(view.pressure(id),null);
  const {selected:s,unassigned,missed}=view.snapshot();
  assert.equal(unassigned,1);assert.equal(missed,2);assert.equal(s.requests,4);assert.equal(s.failed,1);
  assert.deepEqual(s.compactions,{starts:1,summaries:1,pruned:1,running:false,failures:1});
  assert.equal(s.confirmed,1);assert.equal(s.inferred,1);assert.equal(s.cacheRatio,.8);assert.equal(s.reasoningRatio,.6);
  assert.equal(s.shape.repeat,2);assert.equal(s.breakdown.user.observed,-2);assert.equal(s.breakdown.title.known,1);
  assert.equal(s.toolTime.medianMs,150);assert.equal(s.gapTime.medianMs,550);
  assert.doesNotMatch(JSON.stringify(s),/private|unique/);
  s.shape.repeat=0;assert.equal(view.snapshot(id).selected.shape.repeat,2);
  for(const key of ['cc0000000000','bb0000000000']) view.observe({...row,session_hash:key});
  assert.equal(view.snapshot(id).selected,null);view.dispose();assert.equal(view.snapshot().sessions.length,0);
});
test('overview endpoint rejects cross-origin reads and unbounded session keys',()=>{
  const runtime={policy:{},overview:key=>({key})};
  const route=createStatus(runtime,{},()=>true)[1];
  const call=(headers={},method='GET',remoteAddress='127.0.0.1')=>{
    const res={setHeader(){},end(v){this.value=JSON.parse(v);}};
    route.handler({method,headers:{host:'127.0.0.1:3300','x-smart-context':'local',...headers},socket:{remoteAddress}},res);
    return res;
  };
  assert.equal(call({'x-smart-session':id}).value.key,id);
  assert.equal(call({'x-smart-session':'cc'}).statusCode,400);
  for (const r of [call({origin:'https://example.org'}),call({host:'example.org'}),call({'x-smart-context':undefined}),
    call({},'POST'),call({},'GET','192.0.2.1')])assert.equal(r.statusCode,403);
});

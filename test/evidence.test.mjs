// SPDX-License-Identifier: MIT
// Emit local diagnostics notifications only. No provider or socket is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { apply } from '../index.js';
import { consistentUsage } from '../src/usage.js';
import { createTelemetry } from '../src/telemetry.js';
import { createOverview } from '../src/overview.js';

const publish=(event,data)=>channel('undici:'+event).publish(data);
const session='s-private', route='/chat/completions';
const defaults={provider:'deepseek',model:'m',sessionId:session};
const text=value=>({role:'user',content:value});
const A=text('PRIVATE_TEXT'),B=text('SECOND_TEXT');
function request({messages=[A],path=route,model='m',origin='https://api.deepseek.com',envelope={},hit=80,prompt=100,status=200}={}) {
  const request={origin,method:'POST',path};
  publish('request:create',{request});
  const body=Buffer.from(JSON.stringify({model,messages,...envelope}));
  function send(){
    publish('client:sendHeaders',{request,headers:'content-length: '+body.length+'\r\n'});
    publish('request:bodyChunkSent',{request,chunk:body});
    publish('request:bodySent',{request});
  }
  send();
  return {send,finish(){
    publish('request:headers',{request,response:{statusCode:status,headers:[]}});
    const usage={prompt_tokens:prompt,prompt_tokens_details:{cached_tokens:hit},completion_tokens:500,
      completion_tokens_details:{reasoning_tokens:440},total_tokens:prompt+500};
    publish('request:bodyChunkReceived',{request,chunk:Buffer.from(JSON.stringify({usage}))});
    publish('request:trailers',{request});
  }};
}
function build(t,limits){
  const rows=[],telemetry=createTelemetry({limits,onRecord:r=>rows.push(r)}).install();
  t.after(()=>telemetry.dispose());
  const open=(args={},config=defaults)=>telemetry.wrapStream(config,async function*(){
    const op=request(args);
    if(args.resend)op.send();
    yield op;
    op.finish();
  })[Symbol.asyncIterator]();
  async function run(args,options){
    const it=open(args,options);
    await it.next();await it.next();await telemetry.drain();
    return rows.at(-1);
  }
  function frame(type,step=1,extra={}) {
    telemetry.frame(session,{type,turn:1,step,attemptId:'id-'+step,
      outcome:{kind:'committed',eventType:'assistant/message'},...extra});
  }
  return {telemetry,rows,open,run,frame};
}
test('a failed request leaves the observation intact but breaks cache comparison and automatic advice',async t=>{
  const {telemetry,run}=build(t);
  const first=await run();
  const bad=await run({messages:[text('other')],status:500});
  assert.equal(telemetry.lastForSession(session),first);
  assert.equal(bad.usage_final_wire_verified,false);
  assert.equal(bad.prefix_proof,undefined);
  const after=await run({messages:[A,B]});
  assert.equal(after.prefix_proof.change,'first');
  assert.equal(after.comparison_gap,'failed');
  assert.equal(telemetry.evidenceForSession(session),null);
  assert.equal((await run({messages:[A,B,B]})).prefix_proof.change,'append');
});
test('provider, route, protocol, model and request series each isolate comparisons',async t=>{
  const {telemetry,run}=build(t);
  await run();
  for(const [path,provider,model] of [['/v1/chat/completions','deepseek','m'],
    ['/anthropic/v1/messages','deepseek','m'],[route,'deepseek','m'],[route,'deepseek-compatible','m'],
    [route,'deepseek-compatible','m2']]) {
    const r=await run({path,messages:[A,B],model},{...defaults,provider,model});
    assert.equal(r.prefix_proof.change,'first');
  }
  telemetry.invalidate(session,'series');
  const r=await run({messages:[A,B,B],model:'m2'},{...defaults,model:'m2',provider:'deepseek-compatible'});
  assert.equal(r.prefix_proof.change,'first');assert.equal(r.comparison_gap,'series');
});
test('late results cannot replace the most recent success, overlap and physical retries cannot drive suggestions',async t=>{
  const {telemetry,open,run,rows}=build(t);
  const old=open({messages:[A]}),recent=open({messages:[A,B]});
  await old.next();await recent.next();await recent.next();await old.next();await telemetry.drain();
  assert.equal(rows.length,2);
  assert.equal(telemetry.lastForSession(session),rows[0]);
  for(const row of rows)assert.equal(row.attempt_bound,false);
  const r=await run({messages:[A,B,B]});assert.equal(r.prefix_proof.change,'first');
  const retry=await run({resend:true});
  assert.equal(retry.attempt,2);assert.equal(retry.attempt_bound,false);
  assert.equal((await run()).prefix_proof.change,'first');
});
test('only a matching, committed native attempt in an explicit stream is eligible',async t=>{
  const {telemetry,open,run,frame}=build(t);
  const it=open();
  frame('start');await it.next();await it.next();await telemetry.drain();
  assert.equal(telemetry.evidenceForSession(session),null);
  assert.equal(telemetry.lastForSession(session).attempt_bound,true);
  assert.equal(telemetry.lastForSession(session).dispatch_verified,undefined);
  frame('end');
  const evidence=telemetry.evidenceForSession(session);
  assert.equal(evidence.turn,1);assert.equal(evidence.step,1);
  assert.equal(evidence.session_source,'als');assert.equal(evidence.dispatch_verified,true);
  assert.doesNotMatch(JSON.stringify(evidence),/id-1|PRIVATE_TEXT|s-private/);
  frame('start',2);assert.equal(telemetry.evidenceForSession(session),null);
  await run();frame('end',2,{outcome:{kind:'abandoned'}});
  assert.equal(telemetry.evidenceForSession(session),null);
  telemetry.invalidate(session,'series');
  frame('start',2,{attemptId:'retry'});await run();frame('end',2,{attemptId:'retry'});
  assert.equal(telemetry.evidenceForSession(session),null);
  frame('start',3);await run();frame('end',3);
  assert.ok(telemetry.evidenceForSession(session));
  telemetry.invalidate(session,'compaction');
  assert.equal(telemetry.evidenceForSession(session),null);
});
test('single-inflight fallback remains descriptive and cannot seed an explicit comparison',async t=>{
  const {telemetry,rows,run,frame}=build(t);
  frame('start');
  const it=telemetry.wrapStream(defaults,async function*(){yield 1;})[Symbol.asyncIterator]();
  await it.next();
  request().finish();
  await it.next();frame('end');await telemetry.drain();
  assert.equal(rows[0].session_source,'single-inflight');
  assert.equal(rows[0].attempt_bound,false);
  assert.equal(telemetry.evidenceForSession(session),null);
  const r=await run({messages:[A,B]});
  assert.equal(r.prefix_proof.change,'first');
});
test('an unbound request cannot be inferred from a released but still open stream',async t=>{
  const {telemetry,rows}=build(t);
  const it=telemetry.wrapStream(defaults,async function*(){yield 1;})[Symbol.asyncIterator]();
  await it.next();telemetry.invalidate(session,'release');
  request().finish();await it.next();await telemetry.drain();
  assert.equal(rows[0].session_source,'unattributed');
  assert.equal(rows[0].session_hash,null);
  assert.equal(rows[0].validated_user_usage,false);
});
test('dropped observations interrupt comparison and advice',async t=>{
  const {telemetry,open,run,rows,frame}=build(t,{maxInflight:1});
  frame('start');const it=open();await it.next();
  request().finish();
  await it.next();frame('end');
  assert.equal(telemetry.evidenceForSession(session),null);
  assert.equal((await run()).dropped_observations,1);
  assert.equal(rows.length,2);
});
test('disposed sessions and older in-flight requests cannot revive stale evidence',async t=>{
  const {telemetry,open,run,rows}=build(t);
  const old=open();await old.next();
  telemetry.invalidate(session,'release');
  const latest=await run();await old.next();
  assert.equal(telemetry.lastForSession(session),latest);
  assert.equal(rows.length,2);
});
test('simultaneous old history, tools and system edits stay visible with absolute cache differences',async t=>{
  const {run,rows}=build(t);
  const definition={name:'PRIVATE_TOOL',description:'PRIVATE_DESCRIPTION'};
  await run({envelope:{tools:[],system:'old'}});
  const next=await run({messages:[B],envelope:{tools:[definition,definition],system:'new'},hit:90,prompt:200});
  assert.deepEqual([...next.prefix_proof.changes].sort(),['history','system','tools']);
  assert.deepEqual(next.cache_delta,{prompt:100,cached:10,uncached:90});
  assert.equal(next.input_shape.tool_count,2);assert.equal(next.input_shape.duplicate_tools,1);
  assert.equal(next.input_shape.system_bytes,Buffer.byteLength('"new"'));
  assert.equal(next.input_shape.tool_bytes,Buffer.byteLength(JSON.stringify([definition,definition])));
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_|SECOND_TEXT|s-private/);
  const overview=createOverview();
  for(const row of rows)overview.observe({record_type:'request',...row});
  const view=overview.snapshot().selected;
  assert.equal(view.comparisons,1);assert.equal(view.shape.tools,1);
  assert.equal(view.shape.system,1);assert.equal(view.shape.history,1);
  assert.equal(view.cacheChange.cached,10);assert.equal(view.cacheChange.uncached,90);
});

test('a released stream is still an ambiguous source until it exits, even when another stream is active',async t=>{
  const {telemetry,rows}=build(t);
  const start=sessionId=>telemetry.wrapStream({...defaults,sessionId},async function*(){yield 1;})[Symbol.asyncIterator]();
  const old=start(session),recent=start('another');
  await old.next();await recent.next();
  telemetry.invalidate(session,'release');
  request().finish();await telemetry.drain();
  assert.equal(rows[0].session_source,'unattributed');assert.equal(rows[0].session_hash,null);
  assert.equal(rows[0].validated_user_usage,false);
  await old.next();
  request().finish();await telemetry.drain();
  assert.equal(rows[1].session_source,'single-inflight');
  await recent.next();
});

test('known WorkBuddy regions cannot donate an inferred request to each other',async t=>{
  const {telemetry,rows}=build(t);
  const path='/v2/chat/completions';
  const cn='https://copilot.tencent.com',global='https://www.workbuddy.ai';
  for (const [provider,own,other] of [['workbuddy',cn,global],['workbuddy-ai',global,cn]]) {
    const it=telemetry.wrapStream({...defaults,provider},async function*(){yield 1;})[Symbol.asyncIterator]();
    await it.next();
    request({origin:other,path}).finish();await telemetry.drain();
    assert.equal(rows.at(-1).session_source,'unattributed');
    request({origin:own,path}).finish();await telemetry.drain();
    assert.equal(rows.at(-1).session_source,'single-inflight');
    await it.next();
  }
});
test('strict usage rejects disagreements across positive aliases, even when the primary fields align',()=>{
  const native={inputTokens:20,cacheReadTokens:80,outputTokens:500,totalTokens:600};
  const raw={prompt_tokens:100,prompt_tokens_details:{cached_tokens:80},completion_tokens:500,total_tokens:600,
    completion_tokens_details:{reasoning_tokens:450}};
  for (const conflict of [{input_tokens_details:{cached_tokens:60}},{input_tokens:50},{output_tokens:100},
    {cache_read_input_tokens:1},{cached_tokens:1},{prompt_cache_miss_tokens:30},{reasoning_tokens:100}])
    assert.equal(consistentUsage(native,{...raw,...conflict}),false,JSON.stringify(conflict));
  for(const miss of [80,100,140])assert.equal(consistentUsage(
    {inputTokens:100,outputTokens:500,totalTokens:600},
    {...raw,prompt_tokens_details:undefined,prompt_cache_miss_tokens:miss}),miss===100);
  assert.equal(consistentUsage(native,{...raw,cached_tokens:0,cache_read_input_tokens:0,output_tokens:0}),true);
});

test('integrated hooks require two committed probes; eviction cannot disguise a same-step retry',async t=>{
  const rows=[],hooks={};
  apply({on(name,cb){hooks[name]=cb;return ()=>delete hooks[name];}},
    {telemetry:{limits:{maxEntries:2}},sink:{write:row=>rows.push(row)}});
  const plugin=globalThis[Symbol.for('dsh-smart-context.active')];
  t.after(()=>plugin.cleanup());
  const selection={provider:'deepseek',model:'m',reasoningEffort:'low'};
  const usage={inputTokens:20,cacheReadTokens:80,outputTokens:500,totalTokens:600,reasoningTokens:440};
  const blocks=text=>[{type:'text',text}];
  for(const scenario of ['normal','failed-retry','evicted-retry','changed','dropped','native-reminder']){
    const session={id:'PRIVATE_'+scenario},agent={session};
    const emit=(type,step,data={})=>hooks['session/event'](session,{type,data:{turn:1,step,...data}});
    const frame=(type,step,attemptId,outcome,actor=agent)=>hooks['agent/assistant-stream']({agent:actor,
      frame:{type,turn:1,step,attemptId,outcome}});
    const committed={kind:'committed',eventType:'assistant/message'};
    const open=step=>hooks['agent/pre-step']({agent,turn:1,step,modelSelection:selection,messages:[]},async()=>{
      if(step===3 && scenario==='dropped')plugin.telemetry.invalidate(session.id,'compaction');
      return {kind:'enter',messages:step===3 && scenario==='native-reminder'?[{source:{kind:'repeat-tool-reminder'}}]:[]};
    });
    emit('turn/start',0);
    for(let step=1;step<=2;step++){
      assert.equal((await open(step)).messages.length,0);
      emit('step/start',step);
      if(step===2 && scenario.endsWith('retry')){
        frame('start',step,'first');
        emit('assistant/attempt',step);
        frame('end',step,'first',{kind:'committed',eventType:'assistant/attempt'});
        if(scenario==='evicted-retry')for(let j=0;j<3;j++){
          const peer={session:{id:'peer'+j}};
          frame('start',1,'peer',undefined,peer);
          frame('end',1,'peer',committed,peer);
        }
      }
      const id='PRIVATE_ATTEMPT'+step;
      const stream=hooks['llm/stream']({...defaults,sessionId:session.id},async function*(){
        request({messages:step===1?[A]:[A,B]}).finish();yield 'fixture';
      });
      frame('start',step,id);
      for await(const part of stream)assert.equal(part,'fixture');
      const callId='PRIVATE_CALL'+step,name='read',exec={agent,name,callId,rootCallId:callId};
      emit('assistant/message',step,{usage,message:{content:[{type:'tool-call',id:callId,name,arguments:'{}'}]}});
      frame('end',step,id,committed);
      emit('tool/call',step,{callId,name});
      const result={isError:false,content:blocks('PRIVATE_BODY')};
      const post=await hooks['tools/post-execute'](exec,result,async()=>({kind:'accept'}));
      const content=scenario==='changed' && step===2?blocks('host replacement'):post.content??result.content;
      hooks['tools/result'](exec,{...result,content});
      emit('tool/result',step,{message:{toolCallId:callId,content}});
      emit('step/end',step);
    }
    const hints=(await open(3)).messages.filter(m=>m.source?.kind==='smart-context');
    assert.equal(hints.length,scenario==='normal'?1:0,scenario);
    hooks['session/disposed'](session);
  }
  assert.equal(rows.filter(r=>r.record_type==='efficiency-advice').length,1);
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_|SECOND_TEXT/);
});

test('a never-pulled iterable cannot attach to a later incarnation of the same session',async t=>{
  const {telemetry,open,frame,rows}=build(t);
  const old=open();
  telemetry.invalidate(session,'release');
  frame('start',1);
  await old.next();await old.next();await telemetry.drain();frame('end',1);
  assert.equal(rows[0].session_source,'unattributed');
  assert.equal(telemetry.evidenceForSession(session),null);
});

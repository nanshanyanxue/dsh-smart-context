// SPDX-License-Identifier: MIT
// Use the installed pi-ai adapter and WorkBuddy shim. Replace the store and
// the upstream with memory fixtures; never start the account plugin.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createTelemetry } from '../src/telemetry.js';
import { sessionHash } from '../src/runtime.js';

const anchor=process.env.DSH_RUNTIME_PACKAGE ?? '';
const installed=join(homedir(),'.dsh','profiles','desktop','node_modules','dsh-workbuddy-connect','lib','index.js');
const connector=process.env.AI_TASK_WB_ENTRY ?? installed;
const options={skip:process.env.DSH_TEST_WORKBUDDY!=='1' || ![anchor,installed,connector].every(p=>existsSync(p)),timeout:30000};

test('pi-ai via the WorkBuddy shim preserves two same-model sessions and the exact outbound payload',options, async t=>{
  const hooks=registerHooks({resolve(specifier,context,next){
    if(specifier.startsWith('@deepseek-ai/'))return next(specifier,{...context,parentURL:pathToFileURL(anchor).href});
    if(specifier.startsWith('@earendil-works/'))return next(specifier,{...context,parentURL:pathToFileURL(installed).href});
    return next(specifier,context);
  }});
  t.after(()=>hooks.deregister());
  const {createWorkBuddyAdapter,createWorkBuddyShim,prepareCnChatBody}=await import(pathToFileURL(connector));
  const model='fixture-chat', rows=[], sent=[], received=[], seen=[];
  const server=createServer(async(req,res)=>{
    let data='';
    req.setEncoding('utf8');
    for await (const chunk of req) data+=chunk;
    received.push(data);
    const id=data.includes('PRIVATE_A')?'A':'B';
    const n=id==='A'?101:102;
    const frame=(delta,finish_reason=null)=>({id:'test',created:1,model,object:'chat.completion.chunk',
        choices:[{index:0,delta,finish_reason}]});
    const frames=[frame({role:'assistant',content:'OK'}),frame({},'stop'),
      {choices:[],usage:{prompt_tokens:n,completion_tokens:5,total_tokens:n+5,prompt_cache_hit_tokens:60,
          prompt_cache_miss_tokens:n-60,prompt_tokens_details:{cached_tokens:60},completion_tokens_details:{reasoning_tokens:1}}}];
    seen.push(id);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(frames.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n');
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const endpoint='http://127.0.0.1:'+server.address().port+'/v2/chat/completions';
  const catalog={current:()=>[{id:model,name:'Fixture',contextWindow:8192,maxTokens:512}]};
  let order=0, release, first;
  const arrived=new Promise(resolve=>{first=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const store={async resolve(){if(++order===1){first();await gate;} return {};}};
  const client={async chatStream(_cred,body,signal){
    const payload=prepareCnChatBody(body);
    sent.push(payload);
    return {ok:true,response:await fetch(endpoint,{method:'POST',body:payload,signal})};
  }};
  const shim=createWorkBuddyShim({store,client,catalog});
  await shim.ready;
  t.after(()=>shim.close());
  const {adapter}=createWorkBuddyAdapter({shim,store,catalog});
  const telemetry=createTelemetry({matchRequest:url=>url===endpoint?{
    route_family:'workbuddy',endpoint:'copilot.tencent.com/v2/chat/completions'}:null,onRecord:r=>rows.push(r)}).install();
  t.after(()=>telemetry.dispose());
  async function run(id,step){
    const sessionId='PRIVATE_'+id;
    const args={provider:'workbuddy',model,sessionId,purpose:'user',tools:[],messages:Array.from({length:step},(_,i)=>({
      id:'m'+i,role:'user',source:{kind:'user'},content:[{type:'text',text:sessionId+'-'+i}]}))};
    const stream=telemetry.wrapStream(args,()=>adapter.stream(args));
    const event={turn:1,step,attemptId:id+step};
    telemetry.frame(sessionId,{type:'start',...event});
    const chunks=[];
    for await(const chunk of stream)chunks.push(chunk.type);
    assert.ok(chunks.includes('text-delta') && chunks.includes('usage'));
    telemetry.frame(sessionId,{type:'end',...event,outcome:{kind:'committed',eventType:'assistant/message'}});
    await telemetry.drain();
    const proof=telemetry.evidenceForSession(sessionId);
    assert.ok(proof?.dispatch_verified,'missing committed attempt');
    assert.equal(proof.session_hash,sessionHash(sessionId));
    assert.equal(proof.session_source,'als');
    assert.equal(proof.raw_usage.prompt_tokens,id==='A'?101:102);
    assert.ok(proof.stream_to_request_ms>=proof.loopback_to_request_ms && proof.loopback_to_request_ms>=0);
    assert.equal(proof.prefix_proof.change,step===1?'first':'append');
    assert.equal(proof.input_shape.tool_count,0);
  }
  const firstTask=run('A',1);
  await Promise.race([arrived,firstTask]);
  try {await run('B',1);} finally {release();await firstTask;}
  assert.deepEqual(seen,['B','A']);
  await run('B',2);await run('A',2);
  assert.equal(rows.length,4); assert.deepEqual(sent,received);
  assert.ok(rows.every(r=>r.attempt_bound && r.validated_user_usage));
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_|clientPort|serverPort|Bearer /);
});

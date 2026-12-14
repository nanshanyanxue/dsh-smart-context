// SPDX-License-Identifier: MIT
// The actual DSH loop, session store, LLM runtime, native executor and read
// tool use synthetic responses over loopback and an in-memory source file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { apply } from '../index.js';
import { measureEfficiency } from '../src/efficiency-stats.js';
import { traceContext } from '../src/lineage.js';
const anchor = process.env.DSH_RUNTIME_PACKAGE ?? '';

test('DSH driver delivers committed tools, observes actual attempts and gates advice across sessions',
  { skip:!existsSync(anchor), timeout:15000 }, async t => {
  const native = createRequire(anchor);
  const { Context } = native('@deepseek-ai/cordis');
  const { LlmAdapter,createUserMessage } = native('@deepseek-ai/dsh-llm');
  const fileTools = native('@deepseek-ai/dsh-tool-fs');
  const root = new Context(), plugins=[], rows=[], errors=[], requests=[], snapshots=[];
  const logs=new WeakMap();
  const options={enabled:true}, received=[], waiting=[];
  let probe=false, miss=null, reads=0;
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!=='/fixture'){res.writeHead(404).end();return;}
    let body='';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body+=chunk;
      if(body.length>1048576){res.writeHead(413).end();return;}
    }
    try { received.push(JSON.parse(body)); }
    catch {res.writeHead(400).end();return;}
    const output=probe?500:20;
    res.end(JSON.stringify({usage:{prompt_tokens:100,
      ...(miss!==null?{prompt_cache_miss_tokens:miss}:{prompt_cache_hit_tokens:60,prompt_cache_miss_tokens:40}),
      completion_tokens:output,completion_tokens_details:{reasoning_tokens:probe?440:5},total_tokens:100+output}}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const endpoint='http://127.0.0.1:'+server.address().port+'/fixture';
  const telemetry={matchRequest:url=>url===endpoint?{route_family:'deepseek',protocol:'chat'}:null};
  const live=()=>globalThis[Symbol.for('dsh-smart-context.active')].runtime.overview().selected;
  const use=async p=>{plugins.push(await root.plugin(p));};
  t.after(async()=>{for(const f of plugins.reverse())await f.dispose();});
  for (const service of ['session','session-projection','agent','system-prompt','tools','tool-executor-native','llm','agent-loop']) {
    const p=native('@deepseek-ai/dsh-'+service);
    await use(p.default??p);
  }
  await use({name:'smart-loop-test',apply(ctx){
    apply(ctx,{telemetry,sink:{write:r=>rows.push(r)},efficiency:options});
    ctx.on('agent/error',({error})=>errors.push(error),{global:true});
    ctx.on('session/event',(s,e)=>{
      if (!logs.has(s)) logs.set(s,[]);
      logs.get(s).push(e);
    },{global:true});
  }});
  const lines=Array.from({length:32},(_,i)=>({number:i+1,text:'  PRIVATE_BODY '+i}));
  const path='C:/fixture/local.txt';
  const raw='<path>'+path+'</path>\n<type>file</type>\n<content>\n'+lines.map(l=>l.number+': '+l.text).join('\n')+
    '\n\n(End of file - total 32 lines)\n</content>';
  let driver;
  class MemoryAdapter extends LlmAdapter {
    async resolveModel(provider,model) {
      return {provider,id:model,name:model,context:{contextWindow:8192},
        reasoning:{efforts:[{id:'low',name:'Low'},{id:'high',name:'High'}]}};
    }
    async *stream(request) {
      requests.push(request);
      if(requests.length>30)throw Error('unexpected extra request');
      const read=reads>0;
      if(read)reads--;
      snapshots.push(live()?.activity?.phase);
      const {model,messages,tools}=request;
      const res=await fetch(endpoint,{method:'POST',body:JSON.stringify({model,messages,tools}),signal:request.signal});
      await res.text();
      yield {type:'reasoning-delta',index:0,text:'PRIVATE_REASONING'};
      snapshots.push(live()?.activity?.phase);
      if(read) yield {type:'tool-call-delta',index:1,name:'read',id:'private-call-'+requests.length,
        argumentsDelta:JSON.stringify({file_path:path,...(probe?{limit:3}:{})})};
      else yield {type:'text-delta',index:1,text:'PRIVATE_RESPONSE'};
      snapshots.push(live()?.activity?.phase);
      const outputTokens=probe?500:20;
      yield {type:'usage',usage:{inputTokens:miss===null?40:100,cacheReadTokens:miss===null?60:0,
        outputTokens,reasoningTokens:probe?440:5,totalTokens:100+outputTokens}};
      yield {type:'finish',reason:{kind:read?'tool-calls':'stop'}};
    }
  }
  let memory=lines.map(l=>l.text).join('\n');
  await use({inject:['llm','tools','agentLoop'],apply(ctx){
    ctx.llm.registerAdapter(['deepseek-fixture'],new MemoryAdapter());
    const fs={resolve:()=>({displayPath:path}),stat:()=>({size:Buffer.byteLength(memory),type:'file',version:'fixture'}),
      readText:()=>{waiting.push(live()?.activity?.phase);return memory;},streamText:async()=>[memory],processPath:target=>target.displayPath};
    fileTools.apply({fs,tools:ctx.tools,workingDirectory:{ensure(){}},emit(){},on(){return ()=>{};},
      systemPrompt:{section(){},getSectionOrder(){return 0;}}},
      {read:true,readLimit:2000,readMaxLineLength:2000,readMaxBytes:50000,readStreamMinSize:16000});
    driver=ctx.agentLoop;
  }});
  const create=selection=>driver.create('loop-fixture-'+requests.length,{provider:'deepseek-fixture',model:'synthetic',...selection});
  const run=async(agent,n)=>{
    reads=n;
    agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'PRIVATE_USER'}]}));
    await agent.whenIdle();
    assert.ifError(errors[0]);
    assert.equal(live().activity,null);
  };
  const agent=await create();
  for(const enabled of [true,false,true]){
    options.enabled=enabled;
    await run(agent,1);
    const last=received.at(-1).messages.findLast(m=>m.role==='tool');
    assert.ok(last);
    const text=last.content[0].text;
    if(enabled)assert.match(text,/\[L1-8\]/);
    else assert.equal(text,raw);
  }
  assert.deepEqual(rows.filter(r=>r.record_type==='tool-output').map(r=>r.dispatch),['eligible','disabled','eligible']);
  const panel=live();
  assert.equal(panel.projected,2);
  assert.equal(panel.nativeSteps,6);
  assert.equal(panel.capacity,8192);
  assert.equal(panel.stream.visible.count,6);
  assert.equal(panel.stream.reasoning.count,6);
  assert.equal(panel.stream.tool.count,3);
  assert.equal(panel.stream.text.count,3);
  assert.equal(panel.toolTime.count,3);
  assert.equal(panel.requests,6);
  assert.equal(panel.confirmed,6);
  assert.equal(panel.attempts,6);
  assert.equal(panel.cacheRatio,.6);
  assert.equal(panel.reasoningRatio,.25);
  assert.equal(panel.comparisons,5);
  assert.equal(panel.inputShape.tool_count,1);
  const [summary]=measureEfficiency(rows);
  assert.equal(summary.matchedSteps,6);
  assert.equal(summary.observedReasoningTokens,30);
  assert.deepEqual(snapshots,Array(3).fill(['request','reasoning','tool','request','reasoning','text']).flat());
  assert.equal(received.length,6);
  assert.deepEqual(waiting,['waiting','waiting','waiting']);
  // A verified small-tool sequence may produce exactly one notice. It is
  // carried by history into the fourth request, never re-injected there.
  probe=true;
  // With no wire hit and zero native reads, 100 input tokens require exactly
  // 100 misses. The low and high invalid cases vary only that one number.
  for(const [effort,reported,expected] of [
    ['high',null,0],['low',80,0],['low',100,1],['low',140,0],['low',null,1]
  ]){
    const start=received.length;
    miss=reported;
    const other=await create({reasoningEffort:effort});
    await run(other,3);
    assert.equal(received.length,start+4);
    const counts=received.slice(start).map(r=>r.messages.filter(m=>m.source?.kind==='smart-context').length);
    assert.deepEqual(counts,[0,0,expected,expected]);
    assert.equal(live().hints,expected);
    assert.equal(other.model.current().reasoningEffort,effort);
  }
  assert.equal(rows.filter(r=>r.record_type==='efficiency-advice').length,2);
  // Native pressure can later prune the complete grouped body. Its replacement
  // must lead back to the original event, without reusing that stale result.
  const {ToolResultPruner,DEFAULTS,PRUNE_MARKER}=native('@deepseek-ai/dsh-compaction-tool-result-pruner');
  const pruner=Object.create(ToolResultPruner.prototype);
  Object.defineProperties(pruner,{
    ctx:{value:{tokenMeter:{estimateMessage:()=>8000}}},config:{value:DEFAULTS},
  });
  probe=false;miss=null;
  memory=Array.from({length:1800},(_,i)=>i===1152?'PRIVATE_MIDDLE_FIRST':'item-'+String(i).padStart(4,'0')).join('\n');
  const recovery=await create();
  await run(recovery,1);
  const lastTool=()=>received.at(-1).messages.findLast(m=>m.role==='tool').content[0].text;
  assert.match(lastTool(),/PRIVATE_MIDDLE_FIRST/);
  assert.match(lastTool(),/\[L1-8\]/);
  const {pruned}=pruner.pruneSession(recovery.session);
  assert.equal(pruned.length,1);
  const trace=traceContext(logs.get(recovery.session),{seq:pruned[0].replacementSeq,query:'PRIVATE_MIDDLE_FIRST'});
  assert.equal(trace.matched,1);assert.equal(trace.unpaired,0);
  assert.equal(trace.results[0].seq,pruned[0].originalSeq);
  assert.doesNotMatch(JSON.stringify(trace),/PRIVATE_/);
  assert.equal(live().compactions.pruned,1);
  memory=memory.replace('PRIVATE_MIDDLE_FIRST','PRIVATE_MIDDLE_CHANGED');
  await run(recovery,1);
  const older=received.at(-1).messages.find(m=>m.role==='tool').content[0].text;
  assert.ok(older.includes(PRUNE_MARKER));assert.doesNotMatch(older,/PRIVATE_MIDDLE_FIRST/);
  assert.match(lastTool(),/PRIVATE_MIDDLE_CHANGED/);assert.equal(received.length,30);
  assert.doesNotMatch(JSON.stringify([rows,panel,live()]),/PRIVATE_|private-call-|loop-fixture/);
  assert.deepEqual(received.map(r=>r.messages),JSON.parse(JSON.stringify(requests.map(r=>r.messages))));
});

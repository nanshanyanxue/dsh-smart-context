// SPDX-License-Identifier: MIT
// Local acceptance benchmark. Explicitly selected trusted plugin directories
// only. A deterministic reader answers from the observed pi-ai wire text.
// No profile, saved session, login store, app launcher or external endpoint.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createRequire,registerHooks} from 'node:module';
import {join,isAbsolute,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {timingStats} from '../src/efficiency-stats.js';

const here=fileURLToPath(new URL('../',import.meta.url));
const profile=join(homedir(),'.dsh','profiles','desktop','node_modules','dsh-workbuddy-connect');
const anchor=process.env.DSH_RUNTIME_PACKAGE ?? '';
const url=p=>pathToFileURL(p).href;
const model='fixture-chat';
const file='C:/fixture/records.txt';
const local=x=>typeof x==='string' && isAbsolute(x) && !/^[\\/]{2}/.test(x);
const report=x=>JSON.stringify(x,null,2);
const nameOf=p=>JSON.parse(readFileSync(join(p,'package.json'),'utf8')).version;
const modelInfo={id:model,name:'Fixture',contextWindow:65536,maxTokens:2048,
  reasoning:{supports:true,supportedEfforts:['low']}};
const cases=['middle','gap','refresh','short'];
function targetLine(kind) {
  return kind==='gap'?1153:kind==='middle'?1044:kind==='refresh'?128:3;
}

function fixture(kind,revision) {
  const n=kind==='middle'||kind==='gap'?1800:kind==='refresh'?220:5;
  const lines=Array.from({length:n},(_,i)=>'item-'+String(i+1).padStart(4,'0'));
  lines[0]='HEAD_MARK';
  lines[n-1]='TAIL_MARK';
  lines[targetLine(kind)-1]='FACT_'+revision;
  if(kind==='refresh')lines[3]='password=TEST_MASK_ONLY';
  return lines.join('\n');
}
function decide(state,body) {
  const results=body.messages.filter(m=>m.role==='tool').map(m=>m.content);
  assert.ok(results.every(x=>typeof x==='string' && !x.includes('TEST_MASK_ONLY')));
  const text=results.at(-1), {kind}=state;
  const request=args=>({tool_calls:[{id:'fixture-'+results.length,index:0,type:'function',
    function:{name:'read',arguments:JSON.stringify({file_path:file,...args})}}]});
  assert.ok(results.length<=2,'extra tool call');
  if(!results.length)return request({limit:2000});
  assert.ok(results[0].includes('HEAD_MARK') && results[0].includes('TAIL_MARK'));
  if((kind==='middle' || kind==='gap') && !text.includes('FACT_1')) {
    assert.equal(results.length,1);
    assert.ok(text.includes('compacted') && state.spills.length===1 && state.spills[0].includes('FACT_1'));
    return request({offset:targetLine(kind)-4,limit:12});
  }
  if(kind==='refresh' && results.length===1){
    assert.ok(text.includes('FACT_1') && text.includes('[REDACTED]'));
    state.revision=2;
    return request({limit:2000});
  }
  const expected=kind==='refresh'?'FACT_2':'FACT_1';
  assert.ok(text.includes(expected));
  if(kind==='refresh')assert.ok(!text.includes('FACT_1') && text.includes('[REDACTED]'));
  const answer=[/HEAD_MARK/.exec(results[0])[0],/FACT_\d/.exec(text)[0],/TAIL_MARK/.exec(results[0])[0]].join(' ');
  assert.equal(answer,'HEAD_MARK '+expected+' TAIL_MARK');
  state.answer=answer;
  return {content:answer};
}
function reply(state,data,res) {
  const parsed=JSON.parse(data);
  assert.equal(parsed.model,model);
  assert.equal(parsed.reasoning_effort,'low');
  const delta=decide(state,parsed);
  // Fixed usage is only a protocol fixture. Count the actual JSON and tool
  // text separately after the timed run. No cache simulator or charge model.
  const usage={prompt_tokens:100,completion_tokens:20,total_tokens:120,prompt_cache_hit_tokens:0,
    prompt_cache_miss_tokens:100,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:1}};
  const part=(chunk,reason=null)=>({id:'fixture',model,object:'chat.completion.chunk',created:1,
    choices:[{index:0,delta:chunk,finish_reason:reason}]});
  const frames=[part({role:'assistant',...delta}),part({},delta.tool_calls?'tool_calls':'stop'),{choices:[],usage}];
  state.calls.push({data,delta:JSON.stringify(delta),tool:parsed.messages.findLast(m=>m.role==='tool')?.content??''});
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(frames.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n');
}

async function trial(server,entry,kind,id,measureDiscovery){
  const {smart,wb,enabled}=entry;
  const native=createRequire(anchor);
  const { Context }=native('@deepseek-ai/cordis');
  const {createUserMessage}=native('@deepseek-ai/dsh-llm');
  const fileTools=native('@deepseek-ai/dsh-tool-fs');
  const { apply }=await import(url(join(smart,'index.js')));
  const mod=await import(url(join(wb,'lib','index.js')));
  const root=new Context(), plugins=[], rows=[], errors=[], answers=[], scans=[];
  const state=server.state={kind,revision:1,spills:[],calls:[]};
  const endpoint='http://127.0.0.1:'+server.address().port+'/v2/chat/completions';
  const catalog={current:()=>[modelInfo]};
  const store={async resolve(){
    if(measureDiscovery){
      const t=performance.now();
      const identity=await entry.provider.resolveElectronPath();
      assert.ok(identity && identity===entry.selected);
      scans.push(performance.now()-t);
    }
    return {};
  }};
  const client={async chatStream(_credential,body,signal){
    const response=await fetch(endpoint,{method:'POST',body:mod.prepareCnChatBody(body),signal});
    return {ok:response.ok,response};
  }};
  const shim=mod.createWorkBuddyShim({store,client,catalog});
  const use=async p=>{plugins.push(await root.plugin(p));};
  try{
    await shim.ready;
    const {adapter}=mod.createWorkBuddyAdapter({shim,store,catalog});
    const telemetry={matchRequest:address=>address===endpoint?{route_family:'workbuddy',protocol:'chat',
      endpoint:'copilot.tencent.com/v2/chat/completions'}:null};
    const fs={mkdir:async()=>{},lstat:async()=>({isSymbolicLink:()=>false,isDirectory:()=>true}),
      open:async()=>({writeFile:async x=>state.spills.push(x),close:async()=>{}})};
    for(const service of ['session','session-projection','agent','system-prompt','tools','tool-executor-native','llm','agent-loop']){
      const p=native('@deepseek-ai/dsh-'+service);
      await use(p.default??p);
    }
    await use({name:'local-benchmark',apply(ctx){
      apply(ctx,{telemetry,efficiency:{enabled},output:{fs},sink:{write:r=>rows.push(r)}});
      ctx.on('agent/error',({error})=>errors.push(error),{global:true});
      ctx.on('session/event',(_,e)=>{
        if(e.type==='assistant/message')for(const block of e.data.message.content)if(block.type==='text')answers.push(block.text);
      },{global:true});
    }});
    let driver;
    await use({inject:['llm','tools','agentLoop'],apply(ctx){
      ctx.llm.registerAdapter(['workbuddy'],adapter);
      const read=()=>fixture(kind,state.revision);
      const memory={resolve:()=>({displayPath:file}),stat:()=>({size:Buffer.byteLength(read()),type:'file',version:String(state.revision)}),
        readText:read,streamText:async()=>[read()],processPath:target=>target.displayPath};
      fileTools.apply({fs:memory,tools:ctx.tools,workingDirectory:{ensure(){}},emit(){},on(){return ()=>{};},
        systemPrompt:{section(){},getSectionOrder(){return 0;}}},
        {read:true,readLimit:2000,readMaxLineLength:2000,readMaxBytes:50000,readStreamMinSize:16000});
      driver=ctx.agentLoop;
    }});
    const agent=await driver.create('fixture-'+String(id).padStart(5,'0'),{provider:'workbuddy',model,reasoningEffort:'low'});
    const start=performance.now();
    agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',
      text:'Read records.txt. Verify the first, '+targetLine(kind)+' and final lines.'+
        (kind==='refresh'?' Then read the updated file again.':'')}]}));
    await agent.whenIdle();
    const elapsed=performance.now()-start;
    const telemetryRuntime=globalThis[Symbol.for('dsh-smart-context.active')].telemetry;
    await telemetryRuntime.drain();
    assert.ifError(state.failure);assert.ifError(errors[0]);
    assert.ok(state.answer);assert.equal(answers.at(-1),state.answer);
    const requests=rows.filter(r=>r.record_type==='request');
    assert.equal(requests.length,state.calls.length);
    if(measureDiscovery)assert.equal(scans.length,state.calls.length);
    assert.ok(requests.every(r=>r.validated_user_usage));
    assert.ok(!JSON.stringify(rows).includes('TEST_MASK_ONLY'));
    return {elapsed,scans,spills:state.spills.length,calls:state.calls,correct:true,
      bound:requests.filter(r=>r.attempt_bound).length,append:requests.filter(r=>r.prefix_proof?.pureAppend).length,
      hints:rows.filter(r=>r.record_type==='efficiency-advice').length,
      inferred:requests.filter(r=>r.session_source==='single-inflight').length};
  } finally {
    for(const item of plugins.reverse())await item.dispose();
    await shim.close();server.state=null;
  }
}

function auditCounts(python,tokenizer,trials) {
  const input=[];
  for(const [i,row] of trials.entries())for(const {data,delta,tool} of row.calls){
    input.push(JSON.stringify([i*2,'payload',data,delta]),JSON.stringify([i*2+1,'tool',tool,tool]));
  }
  const child=spawnSync(python,['-I','-B',fileURLToPath(new URL('./count-text.py',import.meta.url)),tokenizer],
    {encoding:'utf8',windowsHide:true,input:input.join('\n')+'\n',timeout:120000,maxBuffer:16*1024*1024});
  if(child.status!==0 || !child.stdout.startsWith('ready'))throw Error('Check pinned local tokenizer and Python.');
  const counts=JSON.parse(child.stdout.slice(child.stdout.indexOf('\n')+1));
  for(const [i,row] of trials.entries()){
    const r=counts[i*2],t=counts[i*2+1];
    assert.equal(r.tools,row.calls.length);
    row.requestText=r.before;
    row.replyText=r.after;
    row.toolText=t.before;
    row.requests=row.calls.length;
    row.wireBytes=row.calls.reduce((n,c)=>n+Buffer.byteLength(c.data),0);
    delete row.calls;
  }
}
async function main(){
  if(!anchor || !local(anchor)) throw Error('Set DSH_RUNTIME_PACKAGE to a trusted local installation.');
  const [python,tokenizer,blocks='1',oldSmart,oldConnector,mode='scan']=process.argv.slice(2);
  const wb=process.env.AI_TASK_WB_ENTRY?resolve(process.env.AI_TASK_WB_ENTRY,'../..'):profile;
  if(!local(python)||!local(tokenizer)||!/^[1-6]$/.test(blocks)|| !['scan','memory'].includes(mode) ||
    (Boolean(oldSmart)!==Boolean(oldConnector)) || (oldSmart&&(!local(oldSmart)||!local(oldConnector))))throw Error('arguments');
  const measureDiscovery=mode==='scan';
  const entries=[{smart:here,wb,enabled:true,arm:'current'},{smart:here,wb,enabled:false,arm:'paused'}];
  if(oldSmart)entries.unshift({smart:oldSmart,wb:oldConnector,enabled:false,arm:'oldPaused'},
      {smart:oldSmart,wb:oldConnector,enabled:true,arm:'old'});
  const hooks=registerHooks({resolve(specifier,context,next){
    if(specifier.startsWith('@deepseek-ai/'))return next(specifier,{...context,parentURL:url(anchor)});
    if(specifier.startsWith('@earendil-works/'))return next(specifier,{...context,parentURL:url(join(profile,'lib','index.js'))});
    return next(specifier,context);
  }});
  const server=createServer(async(req,res)=>{
    const state=server.state;
    try {
      let data='';req.setEncoding('utf8');
      for await(const c of req){data+=c;if(data.length>1048576)throw Error('size');}
      reply(state,data,res);
    }catch(e){state.failure=e;res.writeHead(400).end();}
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const trials=[],versions={};
    let serial=0,selection;
    for(const entry of entries){
      versions[entry.arm]=[nameOf(entry.smart),nameOf(entry.wb)];
      if(measureDiscovery){
        const host=await import(url(join(entry.wb,'lib','host-heartbeat-SJaZ33tR.js')));
        const variant=host.C.find(v=>v.id==='workbuddy');
        const provider=entry.provider=host.b(variant);
        if(provider.explicitPath!==undefined)throw Error('This comparison requires automatic Windows discovery');
        provider.spawnHelper=()=>{throw Error('Login helpers are not part of the test');};
        entry.selected=await provider.resolveElectronPath();
        selection??=entry.selected;
        assert.ok(selection===entry.selected);
      }
      await trial(server,entry,'short',++serial,measureDiscovery);
    }
    const orders=entries.length===4?[[0,1,3,2],[1,2,0,3],[2,3,1,0],[3,0,2,1]]:[[0,1],[1,0]];
    for(let i=0;i<Number(blocks);i++)for(const [j,order] of orders.entries()){
      for(const kind of cases)for(const index of order){
        const entry=entries[index];
        const r=await trial(server,entry,kind,++serial,measureDiscovery);
        trials.push({round:i*orders.length+j+1,kind,arm:entry.arm,...r});
      }
    }
    auditCounts(python,tokenizer,trials);
    const summary=[];
    for(const kind of cases)for(const {arm} of entries){
      const batch=trials.filter(r=>r.kind===kind&&r.arm===arm);
      const total=k=>batch.reduce((n,row)=>n+row[k],0);
      summary.push({kind,arm,n:batch.length,correct:total('correct'),requests:total('requests'),spills:total('spills'),
        bound:total('bound'),append:total('append'),inferred:total('inferred'),hints:total('hints'),
        time:timingStats(batch.map(x=>x.elapsed)),discovery:timingStats(batch.flatMap(x=>x.scans)),
        requestText:total('requestText'),replyText:total('replyText'),toolText:total('toolText'),wireBytes:total('wireBytes')});
    }
    console.log(report({node:process.version,versions,mode,model,effort:'low',scope:'loopback fixture, no remote cache, no billing. Each request simulates 100 prompt (0 cached), 20 completion incl. 1 reasoning token. Offline text counts encode each request JSON, response delta JSON and newly returned tool text separately.',summary,trials}));
  } finally {hooks.deregister();server.closeAllConnections();server.close();}
}
main().catch(e=>{
  console.error('Loopback comparison failed: '+e.name+' '+(e.code??'')+' '+(e.stack?.split('\n').find(x=>x.includes('benchmark-loop.mjs:'))?.match(/\.mjs:\d+/)?.[0]??''));
  process.exitCode=1;
});

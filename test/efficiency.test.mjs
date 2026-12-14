// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../src/runtime.js';

const native = { provider:'workbuddy', model:'fixture', reasoningEffort:'low' };
const usage = { inputTokens:20, cacheReadTokens:80, outputTokens:600, totalTokens:700 };
const success = { kind:'foreground',exitCode:0,signal:null,aborted:false,timedOut:false };
const source = String.raw`$file='D:\private-source-fixture.js'; $s=[IO.File]::ReadAllText($file); $s.Substring(200,20)`;
const browser = String.raw`& "D:\fixture\Tabbit-cli.exe" eval`;
const blocks = text => [{type:'text',text}];
function tab(value, t={}, extra={}) {
  return JSON.stringify({result:{elapsedMs:3,requestId:randomUUID(),value},
    status:'succeeded',transition:{closedPages:[],documentGeneration:2,openedPages:[],pageCount:2,targetEpoch:4,
      url:'https://example.org/path/long-path-for-test',urlChanged:false,...t},...extra}) + '\r\n';
}

function fixture(efficiency) {
  const rows=[], handlers={}, latest=new Map();
  const ctx={on(name, fn){ handlers[name]=fn; return () => delete handlers[name]; }, get(){return undefined;}};
  const runtime=createRuntime(ctx,{efficiency,latestWire:id=>latest.get(id),sink:{write:x=>rows.push(x)}}).install();
  function actor() {
    const session={id:randomUUID()},agent={session,ctx};
    let step=0,turn=1;
    const emit = (type,data={}) => handlers['session/event'](session,{type,data:{turn,step,...data}});
    async function open(o={}) {
      step++;
      const messages = o.messages ?? [];
      const original = o.pre ?? {kind:'enter', messages, startsRequestSeries:false};
      const signal = o.abort ? AbortSignal.abort() : new AbortController().signal;
      const before=await handlers['agent/pre-step']({agent,turn,step,messages,modelSelection:o.selection??native,signal},o.next??(()=>original));
      const hints = before.messages?.filter(m=>m.source?.kind==='smart-context')??[];
      return {before,original,hints,signal};
    }
    async function run(o={}) {
      const pre=await open(o), name=o.name??'pwsh', callId=randomUUID(), command=o.command??browser;
      const args = o.args??{command};
      const one={type:'tool-call',id:callId,name,arguments:JSON.stringify(args)};
      const content = o.many?[one,{...one,id:randomUUID()}]:[one];
      emit('assistant/message',{message:{content},usage:o.usage??usage,interrupted:o.interrupted});
      if(o.job) emit('job/registered',{jobId:o.job,kind:name,label:command,toolCall:{callId}});
      const text=o.text??'fixture-output';
      const result={isError:!!o.error,content:o.content??blocks(text),value:o.value??{...success,stdout:{text},...o.flags},additionalContexts:o.contexts,meta:{private:'PRIVATE_META'}};
      const decision = o.decision??{kind:'accept'};
      const exec={agent,arguments:args,name,callId:o.mismatch?'other':callId,
        signal:pre.signal,parent:o.parent,rootCallId:callId};
      const post=await handlers['tools/post-execute'](exec,result,async()=>decision);
      const admitted = post.content??result.content;
      if (!o.uncommitted) handlers['tools/result']?.(exec,{...result,content:o.replace??admitted});
      if (!o.uncommitted) emit('tool/result',{message:{toolCallId:callId,isError:!!o.error,content:o.replace??admitted}});
      const raw_usage={prompt_tokens:100,prompt_tokens_details:{cached_tokens:80},completion_tokens:600,total_tokens:700,completion_tokens_details:{reasoning_tokens:o.think??0}};
      latest.set(session.id,{req_id:o.id??randomUUID(),model:'fixture',provider:'workbuddy',
        session_source:'als',purpose:'user',attempt:1,step,turn,dispatch_verified:true,
        validated_user_usage:o.verified??true,raw_usage,...o.wire});
      return {...pre,result,post,admitted,text:admitted[0]?.text};
    }
    return {run,open,emit,turn(){emit('turn/end');turn++;step=0;},session};
  }
  return {rows,actor,runtime,latest};
}

test('one source hint after three separate successful same-file probes, no quoted arguments or injected answer',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());const a=f.actor();
  for(let i=0;i<3;i++) assert.equal((await a.run({command:source+i})).hints.length,0);
  const d=await a.run({command:source});
  assert.equal(d.hints.length,1);assert.match(d.hints[0].content[0].text,/批量提取/);
  assert.equal(d.before.startsRequestSeries,false);assert.ok(Object.isFrozen(d.hints[0]));
  assert.equal(d.original.messages.length,0);
  for(let i=0;i<3;i++) assert.equal((await a.run({command:source})).hints.length,0);
  assert.doesNotMatch(JSON.stringify([f.rows,d.hints]),/private-source|PRIVATE_META|fixture-output/);
  assert.equal(f.rows.filter(x=>x.record_type==='efficiency-advice').length,1);
});

test('low effort advice requires two distinct exact verified measurements, never changes active selection',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose()); const a=f.actor();
  const selected=Object.freeze({...native});
  for(const n of [420,500]) assert.equal((await a.run({think:n,selection:selected})).hints.length,0);
  const r=await a.run({selection:selected});assert.equal(r.hints.length,1);
  assert.match(r.hints[0].content[0].text,/原任务/);
  assert.equal(f.rows.find(r=>r.record_type==='efficiency-advice')?.reason,'reasoning');assert.deepEqual(selected,native);
});

test('no advice on high effort, partial, duplicate, unknown, interrupted, interjected, erroneous, or mismatched steps',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());
  for(const o of [{id:'same'},{verified:false},{wire:{provider:'other'}},{wire:{model:'other'}},
    {usage:{...usage,totalTokens:701}},{usage:{...usage,inputTokens:21}},{think:383},{think:780},
    {wire:{raw_usage:{prompt_tokens:100,completion_tokens:600,total_tokens:700,prompt_tokens_details:{cached_tokens:80},
      completion_tokens_details:{reasoning_tokens:450},reasoning_tokens:10}}},
    {usage:{inputTokens:100,outputTokens:600,totalTokens:700}},
    {usage:{...usage,inputTokens:19,cacheWriteTokens:1}},{usage:{...usage,reasoningTokens:0}},{wire:{session_source:'single-inflight'}},{wire:{step:0}},
    {wire:{dispatch_verified:false}},{wire:{attempt:2}},{wire:{purpose:'title'}},
    {selection:{...native,reasoningEffort:'high'}},{error:true},{many:true},{interrupted:true},
    {uncommitted:true},{replace:blocks('other')},{mismatch:true},{parent:{}},{abort:true},
    {messages:[{source:{kind:'user'}}]},{flags:{kind:'background'}},{flags:{exitCode:1}},
    {flags:{timedOut:true}},{flags:{signal:'SIGTERM'}},{flags:{stopped:'user'}},
    {flags:{sandbox:{runnerFailed:true}}},{flags:{sandbox:{denied:true}}},{flags:{stdout:{truncated:true}}},
    {decision:{kind:'accept',content:blocks('fixture-output')}},
    {decision:{kind:'accept',additionalContexts:[{source:{kind:'tool-jobs'}}]}},
    {contexts:[{source:{kind:'tool-jobs'}}]},
    {text:'[killed by signal: SIGINT]'},{text:'[stopped: user]'}]){
    const a=f.actor();for(let i=0;i<3;i++) assert.equal((await a.run({think:440,...o})).hints.length,0);
  }
});

test('intervening turn, compaction, changed source, or UI policy prevents a stale or spending notice', async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());
  for(const kind of ['new-turn','compaction','new-source','user','veto','aborted','emptied','duplicate']){
    const a=f.actor();
    for(let i=0;i<3;i++)await a.run({command:kind==='new-source'&&i===1?source.replace('source','next'):source});
    if(kind==='new-turn')a.turn();
    if(kind==='compaction')a.emit('compaction/start');
    const messages=kind==='emptied'?[{source:{kind:'tool-jobs'}}]:kind==='user'?[{source:{kind:'user'}}]:
      kind==='duplicate'?[{source:{kind:'repeat-tool-reminder'}}]:[];
    const pre=kind==='veto'?{kind:'reject'}:kind==='emptied'?{kind:'enter',messages:[]}:undefined;
    const v=await a.open({messages,pre,abort:kind==='aborted'});
    assert.equal(v.before,v.original); assert.equal(v.hints.length,0);
  }
});

test('a native reminder consumes this turn even before the third probe, and does not trigger a delayed hint',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());
  for(const at of [1,3,4]){
    const a=f.actor();
    for(let i=1;i<=7;i++){
      const pre=i===at?{kind:'enter',messages:[{source:{kind:'repeat-tool-reminder'}}]}:undefined;
      assert.equal((await a.run({pre,command:source})).hints.length,0);
    }
  }
});
test('pre-step rechecks settings, compaction, request series and the session after next resolves',async t=>{
  const prefs={},f=fixture(prefs);t.after(()=>f.runtime.dispose());
  for(const action of ['compact','off','series','rebase','dispose']){
    const a=f.actor();prefs.enabled=true;
    for(let i=0;i<3;i++)await a.run({command:source});
    const o=await a.open({next:async()=>{
      await new Promise(resolve=>setImmediate(resolve));
      if(action==='compact')a.emit('compaction/prune');
      if(action==='off')prefs.enabled=false;
      if(action==='rebase')a.emit('request/header',{reason:'series'});
      if(action==='dispose')f.runtime.dispose();
      return {kind:'enter',messages:[],startsRequestSeries:action==='series'};
    }});
    assert.equal(o.hints.length,0);
  }
});
test('live switches take effect both ways and never reuse a previous browser transition',async t=>{
  const opts={},f=fixture(opts); t.after(()=>f.runtime.dispose());
  const a=f.actor(), text=tab({x:1});
  await a.run({text});
  for(const key of ['enabled','transitions']){
    opts[key]=false;
    assert.equal((await a.run({text})).text,text);
    opts[key]=true;
    assert.equal((await a.run({text})).text,text);
    assert.ok((await a.run({text})).text.length<text.length);
  }
});

test('lost attempt proof during an asynchronous downstream decision cancels reasoning advice',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());
  const a=f.actor();
  await a.run({think:440});await a.run({think:440});
  const r=await a.open({next:async()=>{
    f.latest.delete(a.session.id);
    return {kind:'enter',messages:[]};
  }});
  assert.equal(r.hints.length,0);
});

test('Tabbit keeps the complete current result and ID, a bounded reference refreshes, session and step scoped',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose()); const a=f.actor(),b=f.actor();
  const init=tab({x:1},{urlChanged:true}); assert.equal((await a.run({text:init})).text,init);
  assert.equal((await b.run({text:init})).text,init);
  for(let i=0;i<4;i++){
    const text=tab({changed:i,id:'PRIVATE_VALUE'});
    const d=await a.run({text});
    assert.ok(d.text.length<text.length);
    const got=JSON.parse(d.text);
    assert.deepEqual(got.result,JSON.parse(text).result);assert.equal(got.transition.urlChanged,false);
    assert.equal(d.result.content[0].text,text);
  }
  const full=tab({x:3});assert.equal((await a.run({text:full})).text,full);
  a.turn();assert.equal((await a.run({text:full})).text,full);
  a.emit('compaction/prune');assert.equal((await a.run({text:full})).text,full);
  assert.doesNotMatch(JSON.stringify(f.rows),/PRIVATE_VALUE|example.org|tabbit-cli/i);
});

test('changed pages, unsupported shape, unknown values, parallel calls and third-party replacements stay explicit',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose()); const normal=tab({x:1});
  for(const text of [tab({}, {urlChanged:true}),tab({},{pageCount:3}),tab({},{url:'https://example.org/diff'}),
    tab({},{targetEpoch:7}),tab({},{documentGeneration:9}),tab({},{closedPages:[1]}),tab({},{openedPages:[1]}),
    tab({},{},{unknown:true}),normal.replace('"value":','"extra":1,"value":'),normal.replace('"value":','"value":1,"value":'),
    normal.replace('"succeeded"','"failed"'),normal.replace('"x":1','"x":9007199254740993')]){
    const a=f.actor();await a.run({text:normal});assert.equal((await a.run({text})).text,text);
  }
  for(const extra of [{many:true},{error:true},{mismatch:true},{command:'echo hello'},{parent:{}},{uncommitted:true},{replace:blocks('other')}]) {
    const a=f.actor();await a.run({text:normal,...extra});assert.equal((await a.run({text:normal})).text,normal);
  }
  const a=f.actor();await a.run({text:normal});
  const post=await a.run({text:normal,many:true});assert.equal(post.text,normal);
  const b=f.actor();await b.run({text:normal});
  const d=await b.run({text:'different',decision:{kind:'accept',content:blocks(normal)}});assert.equal(d.text,normal);
});

test('job roster only compresses commands already known by id and content with explicit zero exit; repeat recovers full labels',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());const a=f.actor();
  const cmd='echo '+'fixture '.repeat(600), other=cmd+'999';
  await a.run({job:'first',command:cmd});
  await a.run({job:'second',command:other});
  a.turn();
  const jobs=[{id:'first',kind:'pwsh',status:'completed',detail:'exit code: 0',label:cmd},
    {id:'second',kind:'pwsh',status:'completed',detail:'exit code: 1',label:other},
    {id:'third',kind:'pwsh',status:'running',label:'live output'}];
  const make=items=>({name:'job_list',value:items,text:items.map(x=>`${x.id} [${x.kind}] ${x.status} — ${x.label}`).join('\n')});
  const ask=make(jobs);
  const r=await a.run(ask);
  assert.match(r.text,/first \[pwsh\] completed — \[exit 0; command at turn 1, step 1\]/);
  assert.ok(r.text.includes(other));assert.ok(r.text.includes('live output'));
  assert.equal((await a.run(ask)).text, ask.text);
  for(const decision of [{kind:'accept',content:blocks(ask.text)},{kind:'accept',additionalContexts:[{source:{kind:'tool-jobs'}}]}]){
    assert.equal((await a.run({...ask,decision})).post,decision);
  }
  for(const field of [{label:other},{status:'running'},{detail:null},{detail:'exit code: 0; sandbox'},{id:'unknown'}]){
    const input=make([{...jobs[0],...field},jobs[1]]); assert.equal((await a.run(input)).text,input.text);
  }
  a.emit('compaction/summary');assert.equal((await a.run(ask)).text,ask.text);
  assert.equal((await f.actor().run(ask)).text,ask.text);
});

test('switches opt out without affecting normal tool text',async t=>{
  for(const opts of [{enabled:false},{transitions:false,advice:false,jobs:false}]){
    const f=fixture(opts);t.after(()=>f.runtime.dispose());const a=f.actor(),text=tab({n:1});
    for(let i=0;i<5;i++){const v=await a.run({text,think:530});assert.equal(v.text,text);assert.equal(v.hints.length,0);}
  }
});

test('compaction drops old evidence without allowing a second reminder in one turn',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());const a=f.actor();
  for(let i=0;i<3;i++)await a.run({command:source});
  assert.equal((await a.run({command:source})).hints.length,1);
  a.emit('compaction/start');a.emit('compaction/end');
  for(let i=0;i<5;i++)assert.equal((await a.run({command:source})).hints.length,0);
  a.turn();
  for(let i=0;i<3;i++)await a.run({command:source});
  assert.equal((await a.run({command:source})).hints.length,1);
});

test('the active advice switch works in both directions without replaying old probes',async t=>{
  const options={advice:false},f=fixture(options),a=f.actor();
  t.after(()=>f.runtime.dispose());
  for(let i=0;i<5;i++)assert.equal((await a.run({command:source})).hints.length,0);
  options.advice=true;
  for(let i=0;i<3;i++)assert.equal((await a.run({command:source})).hints.length,0);
  assert.equal((await a.run({command:source})).hints.length,1);
  a.turn();
  for(let i=0;i<3;i++)await a.run({command:source});
  options.advice=false;
  assert.equal((await a.run({command:source})).hints.length,0);
});

test('each type of notice is sent at most once across turns before context reset',async t=>{
  const f=fixture();t.after(()=>f.runtime.dispose());
  const a=f.actor();
  const probe=async args=>{
    const n=args.command?4:3;
    let count=0;
    for(let i=0;i<n;i++)count+=(await a.run(args)).hints.length;
    a.turn();return count;
  };
  assert.equal(await probe({command:source}),1);
  assert.equal(await probe({command:source}),0);
  assert.equal(await probe({think:540}),1);
  assert.equal(await probe({think:540}),0);
  a.emit('compaction/summary');
  assert.equal(await probe({command:source}),1);
});

test('turning off large-output clipping does not make oversized output a short probe',async t=>{
  const f=fixture({trim:false});t.after(()=>f.runtime.dispose());
  for(const [name,size,expect] of [['pwsh',12001,0],['pwsh',12000,1],['read',24001,0],['web_fetch',30000,0]]){
    const a=f.actor(),text='x'.repeat(size);
    for(let step=0;step<2;step++) assert.equal((await a.run({name,text,think:475})).text,text);
    assert.equal((await a.open()).hints.length,expect,name+' '+size);
  }
});

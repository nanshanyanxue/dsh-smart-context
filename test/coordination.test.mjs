// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { apply } from '../index.js';
import { createStatus } from '../src/http.js';
import { createOverview } from '../src/overview.js';
import { liveOptions,fields,effectivePolicy } from '../src/settings.js';
import { streamTimes,createStepTimes,jobWait,measureEfficiency } from '../src/efficiency-stats.js';
import { textLength } from '../src/spill.js';

const key='abcdef012345';
test('one master preserves all child preferences, including adaptive when trim is inactive',()=>{
  const values={smartLineGroups:false,smartTransitions:false};
  const settings=Object.fromEntries(Object.values(fields).map(k=>[k,{get:()=>values[k]}]));
  const options=liveOptions(settings);
  const status=createStatus({policy:{}},{efficiency:options},()=>true)[0];
  const get=()=>{
    const res={setHeader(){},end(s){this.value=JSON.parse(s);}};
    status.handler({method:'GET',headers:{host:'localhost'},socket:{remoteAddress:'::1'}},res);
    return res.value;
  };
  const before=get();
  assert.equal(before.efficiency.lineGroups,false);assert.equal(before.efficiency.transitions,false);
  values.smartOptimize=false;
  const off=get();
  assert.ok(Object.values(off.efficiency).every(x=>!x));assert.equal(off.preferences.jobs,true);
  assert.equal(off.redactionIndependent,true);assert.equal(off.compactionBackend,'native');
  values.smartOptimize=true;
  assert.deepEqual(get().efficiency,before.efficiency);
  values.smartTrim=false;
  assert.equal(get().efficiency.adaptive,false);assert.equal(get().preferences.adaptive,true);
  values.smartTrim=true;
  assert.equal(get().efficiency.adaptive,true);
  const client=readFileSync(new URL('../client.js',import.meta.url),'utf8');
  for(const [id,k] of Object.entries(fields)){
    values[k]=false;assert.equal(effectivePolicy(options)[id],false);
    values[k]=true;assert.equal(effectivePolicy(options)[id],true);
    assert.ok(client.includes("'"+k+"'"),'UI control missing '+k);
  }
});
test('native attempt clock uses type and timestamp only; no negative, fabricated, or partial samples',()=>{
  const timing=(type,time0)=>({type,time0,
    get texts(){throw Error('private reasoning');}, get args(){throw Error('private arguments');}});
  const s={stream:[timing('reasoning-chunks',130),timing('text-chunks',240),timing('tool-call-chunks',260)]};
  assert.deepEqual(streamTimes(s,100,280),{reasoning:30,text:140,tool:160,visible:140});
  for(const d of [{},{stream:[]},{...s,interrupted:true},{stream:[timing('reasoning-chunks',1)]},
      {stream:[timing('text-chunks',222),timing('tool-call-chunks',221)]}])assert.equal(streamTimes(d,100),null);
  assert.equal(streamTimes(s,100,230),null);
  const stats=createStepTimes();
  const event=(type,step,time,data={})=>({type,time,data:{turn:1,step,...data}});
  stats.collect([event('step/start',1,100),event('assistant/attempt',1,110),
    event('assistant/message',1,280,s),event('step/start',2,300),
    event('assistant/message',2,400,{...s,interrupted:true}),event('step/start',3,500)]);
  const report=stats.summary();
  assert.equal(report.attempts,1);assert.equal(report.retried,1);assert.equal(report.unmatched,2);
  assert.equal(report.visible.medianMs,140);assert.equal(report.reasoningToVisible.medianMs,110);
  assert.equal(report.stepToMessage.medianMs,180);
});
test('session state keeps aggregate request timings, no raw attempt or chunk fields',async t=>{
  const hooks={},rows=[],session={id:'PRIVATE_SESSION'},agent={session};
  apply({on(name,fn){hooks[name]=fn;return ()=>delete hooks[name];}}, {sink:{write:r=>rows.push(r)}});
  const plugin=globalThis[Symbol.for('dsh-smart-context.active')];
  t.after(()=>plugin.cleanup());
  const id='PRIVATE_ATTEMPT';
  const frame=type=>hooks['agent/assistant-stream']({agent,frame:{type,attemptId:id,turn:1,step:2}});
  const emit=(type,data,time)=>hooks['session/event'](session,{type,data,time});
  frame('start');
  const now=Date.now();
  emit('assistant/message',{turn:1,step:2,usage:{totalTokens:20},stream:[
    {type:'reasoning-chunks',time0:now+42,texts:['PRIVATE_REASONING']},
    {type:'tool-call-chunks',time0:now+120,args:['PRIVATE_TOOLS']}]},now+160);
  frame('end');
  assert.equal(rows.length,1);
  const {stream}=plugin.runtime.overview().selected;
  assert.equal(stream.text.count,0);assert.equal(stream.visible.count,1);
  assert.equal(stream.visible.medianMs-stream.reasoning.medianMs,78);
  assert.equal(stream.tool.medianMs,stream.visible.medianMs);
  const [measured]=measureEfficiency(rows);
  assert.equal(measured.attemptToDelta.visible.medianMs,stream.visible.medianMs);
  assert.doesNotMatch(JSON.stringify([rows,plugin.runtime.overview()]),/PRIVATE_/);
});
test('job waiting is explicit, bounded and separate from shell execution and model time',()=>{
  const view=createOverview();
  for(const [i,duration] of [66000,10,40].entries()){
    const callId='fixture-'+i,data={turn:1,step:i+1};
    const args=JSON.stringify({job_id:'PRIVATE_JOB',...(i===1?{}:{wait:i===0?true:'yes'})});
    view.event(key,{type:'tool/call',time:100,data:{name:'job_output',arguments:args,callId,...data}});
    view.event(key,{type:'tool/result',time:100+duration,data:{...data,message:{toolCallId:callId}}});
  }
  const s=view.snapshot().selected;
  assert.equal(s.byTool.job.count,3);assert.equal(s.jobWaits.blocking.medianMs,66000);
  assert.equal(s.jobWaits.nonblocking.medianMs,10);assert.equal(s.wireTime.count,0);
  assert.doesNotMatch(JSON.stringify(s),/PRIVATE_JOB|fixture-/);
  assert.equal(jobWait({name:'job_output',arguments:'raw'}),undefined);
});
test('duplicate reads are observable only inside one series and cannot replace the delivered result',()=>{
  const view=createOverview();
  const text='<path>PRIVATE</path>\n<type>file</type>\n<content>\n'+('完整😀\n'.repeat(260))+'</content>';
  const snapshot=()=>view.snapshot().selected;
  function read(step,turn=1,body=text) {
    const callId='fixture-'+step,data={turn,step};
    const message={toolCallId:callId,content:[{type:'text',text:body}]};
    view.event(key,{type:'tool/call',time:100,data:{name:'read',callId,...data}});
    view.event(key,{type:'tool/result',time:101,data:{...data,message}});
    assert.equal(message.content[0].text,body);
  }
  read(1);read(12);
  assert.equal(snapshot().repeatedReads,1);assert.equal(snapshot().repeatedReadChars,Array.from(text).length);
  assert.deepEqual(snapshot().readMatches,[{turn:1,from:1,to:12}]);
  view.observe({record_type:'native-compaction',session_hash:key,status:'prune'});
  read(14);read(15,2);read(16,2,text.replace('完整','不同'));
  view.event(key,{type:'request/header',data:{reason:'series'}});read(17,2);
  view.event(key,{type:'user/message',data:{source:{kind:'user'}}});
  read(18,2);
  assert.equal(snapshot().repeatedReads,1);
  assert.doesNotMatch(JSON.stringify(snapshot()),/PRIVATE|完整|fixture|readDigests/);
});
test('UTF-16 code point counting matches iteration for mixed and malformed text',()=>{
  for(const text of ['','a','a😃','a😃😃😀\\','中文','\ud83d\ud83d\ude02','\udc02!𐀀𐀀\ud800'])
    assert.equal(textLength(text),Array.from(text).length);
});

test('activity reports only time, phase and position, then clears on finish, cancellation or release',async t=>{
  const hooks={},rows=[],session={id:'PRIVATE_SESSION'},agent={session};
  apply({on(name,fn){hooks[name]=fn;return ()=>delete hooks[name];}}, {sink:{write:r=>rows.push(r)}});
  const plugin=globalThis[Symbol.for('dsh-smart-context.active')];
  t.after(()=>plugin.cleanup());
  const now=Date.now(), pos={turn:1,step:4};
  const emit=(type,data={},time=now)=>hooks['session/event'](session,{type,data:{...pos,...data},time});
  const active=()=>plugin.runtime.overview().selected.activity;
  const frame=(type,extra={},attemptId='PRIVATE_A')=>hooks['agent/assistant-stream']({agent,frame:{type,...pos,...extra,attemptId}});
  emit('step/start');
  frame('start');
  assert.equal(active().phase,'request');assert.equal(active().step,4);
  const chunk=type=>({time:Date.now(),chunk:{type,get text(){throw Error('body accessed');},
    get argumentsDelta(){throw Error('arguments accessed');}}});
  frame('chunk',chunk('reasoning-delta'));
  assert.equal(active().phase,'reasoning');
  frame('chunk',chunk('text-delta'),'PRIVATE_OLD');
  frame('end',{},'PRIVATE_OLD');
  assert.equal(active().phase,'reasoning');
  frame('chunk',chunk('tool-call-delta'));assert.equal(active().phase,'tool');
  frame('chunk',chunk('usage'));assert.equal(active().phase,'tool');
  frame('end',{outcome:{kind:'abandoned'}});assert.equal(active(),null);
  const t0=Date.now();
  emit('tool/call',{name:'job_output',callId:'PRIVATE_J',arguments:'{"job_id":"PRIVATE_VALUE","wait":true}'},t0-17000);
  emit('tool/call',{name:'PRIVATE_TOOL',callId:'PRIVATE_OTHER'},t0-200);
  assert.equal(active().phase,'waiting');assert.equal(active().count,2);
  assert.equal(active().blocking,1);assert.equal(active().group,'job');
  assert.ok(active().elapsedMs>=17000);assert.equal(active().step,4);
  assert.doesNotMatch(JSON.stringify(plugin.runtime.overview()),/PRIVATE/);
  emit('tool/result',{message:{toolCallId:'PRIVATE_J'}},t0);
  assert.equal(active().blocking,0);assert.equal(active().group,'other');
  emit('step/end');assert.equal(active(),null);
  frame('start');hooks['agent/disposed']({agent});assert.equal(active(),null);
  frame('start');hooks['session/disposed'](session);assert.equal(active(),null);
  assert.equal(rows.length,0);
});

// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime,sessionHash } from '../src/runtime.js';
import { nativeSearch } from '../src/dispatch.js';
import { effectivePolicy } from '../src/settings.js';

const content=text=>[{type:'text',text}];
const log='normal line\n'.repeat(800);
function fixture(t,options={}) {
  let writes=0;
  const hooks={},rows=[],prefs={},session={id:'A'},agent={session};
  const ctx={on(name,cb){hooks[name]=cb;return ()=>delete hooks[name];}};
  const fs={mkdir:async()=>{},lstat:async()=>({isSymbolicLink:()=>false,isDirectory:()=>true}),
    open:async()=>({writeFile:async()=>{writes++;},close:async()=>{}})};
  const runtime=createRuntime(ctx,{sink:{write:r=>rows.push(r)},efficiency:prefs,output:{fs},...options}).install();
  t.after(()=>runtime.dispose());
  const emit=(type,data={},s=session,extra={})=>hooks['session/event'](s,{type,data,...extra});
  function pressure(n=910) {
    emit('request/context',{contextWindow:1000});
    emit('assistant/message',{usage:{totalTokens:n}});
  }
  async function run({text=log,next=async()=>({kind:'accept'}),execution={},completed={},extra={},settle=true}={}) {
    const exec={name:'pwsh',agent,callId:'c',...execution},result={content:content(text),isError:false,...extra};
    const accepted=await hooks['tools/post-execute'](exec,result,next);
    const done=()=>hooks['tools/result']?.(exec,{...result,...accepted,...completed});
    if(settle)done();
    return {accepted,done};
  }
  return {hooks,rows,prefs,emit,pressure,run,session,agent,runtime,get writes(){return writes;}};
}
test('active session pressure survives display eviction and stops on interruption or series boundaries',async t=>{
  const f=fixture(t);
  f.pressure();
  for(let i=0;i<40;i++) f.emit('turn/start',{turn:1},{id:'other-'+i});
  assert.equal(f.runtime.overview(sessionHash('A')).selected,null);
  const r=await f.run();
  assert.ok(r.accepted.content[0].text.length<6001);assert.equal(f.writes,1);
  assert.equal(f.rows.at(-1).pressure_limited,true);
  for(const [type,data] of [['assistant/message',{usage:{totalTokens:970},interrupted:true}],
    ['request/header',{reason:'change'}],['request/header',{startsSeries:true}],
    ['step/start',{step:4}],['compaction/start',{}]]) {
    f.pressure();f.emit(type,data);
    assert.equal((await f.run()).accepted.content,undefined);
  }
  f.pressure();assert.equal((await f.run()).accepted.content,undefined);
  f.emit('compaction/end');assert.equal((await f.run()).accepted.content,undefined);
  f.pressure();assert.ok((await f.run()).accepted.content);
});
test('privacy remains active while another policy, a child, errors, or the master switch owns large outputs',async t=>{
  const f=fixture(t),text=log.repeat(2)+'\npassword=FAKE_FIXTURE';
  for(const [owner,opts] of [
    ['other_policy',{next:async()=>({kind:'accept',content:content(text)})}],
    ['other_policy',{next:async()=>({kind:'accept',additionalContexts:[{}]})}],
    ['other_policy',{extra:{additionalContexts:[{}]}}],
    ['nested',{execution:{parent:{}}}],['nested',{execution:{rootCallId:'outer'}}],
    ['tool_error',{extra:{isError:true}}],['disabled',{}]]) {
    if(owner==='disabled')f.prefs.enabled=false;
    const {accepted}=await f.run({...opts,text});
    assert.equal(accepted.content[0].text,log.repeat(2)+'\npassword=[REDACTED]');
    assert.equal(f.rows.at(-1).dispatch,owner);assert.equal(f.rows.at(-1).persisted,false);
  }
  assert.equal(f.writes,0);
  assert.ok(Object.values(effectivePolicy(f.prefs)).every(v=>!v));
  f.prefs.enabled=true;f.prefs.trim=false;f.pressure();
  assert.equal((await f.run({text:log.repeat(2)})).accepted.content,undefined);
  assert.equal(effectivePolicy(f.prefs).adaptive,false);
  f.prefs.trim=true;assert.ok((await f.run()).accepted.content);
  assert.equal(f.writes,1);
  assert.doesNotMatch(JSON.stringify(f.rows),/FAKE_FIXTURE|normal line/);
});
test('only a confirmed host result can claim savings, repeated final notifications are ignored',async t=>{
  const f=fixture(t);
  const {done}=await f.run({text:log.repeat(2),settle:false,completed:{content:content('final host decision')}});
  assert.equal(f.rows.length,0);done();done();
  assert.equal(f.rows.length,1);assert.equal(f.rows[0].status,'superseded');
  assert.equal(f.rows[0].changed,false);assert.equal(f.rows[0].returned_chars,null);
  const s=f.runtime.overview().selected;
  assert.equal(s.projected,0);assert.equal(s.before,0);assert.equal(s.after,0);
  await f.run({text:log.repeat(2),completed:{isError:true}});
  assert.equal(f.rows.at(-1).status,'superseded');
});
test('optional projection failures keep redaction, downstream exceptions propagate once',async t=>{
  const f=fixture(t,{spiller:{async process(){throw Error('PRIVATE_ERROR');}}});
  const r=await f.run({text:'password=FIXTURE_PRIVATE'});
  assert.equal(r.accepted.content[0].text,'password=[REDACTED]');
  assert.equal(f.rows.at(-1).dispatch,'fallback');assert.doesNotMatch(JSON.stringify(f.rows),/PRIVATE/);
  let count=0;const error=Error('downstream');
  await assert.rejects(f.run({next:()=>{count++;throw error;}}),e=>e===error);
  assert.equal(count,1);
});
test('a projection being prepared when settings change cannot leak through',async t=>{
  let release;
  const f=fixture(t,{spiller:{process:()=>new Promise(resolve=>{release=resolve;})}});
  const updating=f.run({text:'password=FAKE'});
  await new Promise(resolve=>setImmediate(resolve));
  f.prefs.enabled=false;
  release({result:{content:content('stale')},changed:true,meta:{reason:'compacted'}});
  assert.equal((await updating).accepted.content[0].text,'password=[REDACTED]');
  assert.equal(f.rows.at(-1).dispatch,'stale');
});
test('a release, setting change or compaction while waiting for next cancels optional output',async t=>{
  for(const kind of ['release','enabled','compaction']){
    const f=fixture(t);
    if(kind==='enabled')f.prefs.enabled=false;
    const next=async()=>{
      if(kind==='release')f.hooks['session/disposed'](f.session);
      if(kind==='enabled')f.prefs.enabled=true;
      if(kind==='compaction'){f.emit('compaction/start');f.emit('compaction/end');}
      return {kind:'accept'};
    };
    const r=await f.run({text:log.repeat(2)+'password=FAKE',next});
    assert.equal(r.accepted.content[0].text,log.repeat(2)+'password=[REDACTED]');
    assert.equal(f.writes,0);
    assert.equal(f.rows.at(-1).dispatch,'stale');
  }
});
test('truncated presentation metadata alone does not own a complete search result',()=>{
  for(const name of ['grep','glob']) {
    const key=name==='grep'?'matches':'paths';
    assert.equal(nativeSearch({name},{content:content('Found 3 matches\n\nexample.txt'),value:{[key]:[1,2,3]},
      meta:{shape:key,truncated:true,total:3}}),false);
  }
});

test('tool decisions use verified concurrent call positions and fixed categories only',async t=>{
  const f=fixture(t), at={turn:2,step:17};
  f.emit('step/start',at);
  const first={callId:'PRIVATE_FIRST',name:'pwsh'},second={callId:'PRIVATE_SECOND',name:'job_output'};
  for(const d of [first,second]) f.emit('tool/call',{...at,...d});
  await f.run({execution:second});await f.run({execution:first});
  assert.deepEqual(f.rows.map(r=>[r.tool_group,r.turn,r.step]),[['job',2,17],['shell',2,17]]);
  const [latest]=f.runtime.overview().selected.decisions;
  assert.deepEqual([latest.group,latest.turn,latest.step],['shell',2,17]);
  const unknown={name:'PRIVATE_TOOL',callId:'PRIVATE_THIRD'};
  f.emit('tool/call',{...at,...unknown,step:16});await f.run({execution:unknown});
  assert.equal(f.rows.at(-1).tool_group,'other');
  for (const data of [{...at,...first,step:-1},{...at,...first,name:'bash'},{...at,...first,turn:1.5}]) {
    f.emit('step/start',at);f.emit('tool/call',data);await f.run({execution:first});
  }
  f.emit('step/start',at);f.emit('tool/call',{...at,...first});
  await f.run({execution:{...first,parent:{}}});
  f.emit('step/end',at);await f.run({execution:first});
  for(const r of f.rows.slice(2))assert.equal(r.step,undefined);
  assert.doesNotMatch(JSON.stringify([f.rows,f.runtime.overview()]),/PRIVATE_|normal line|pwsh|job_output/);
});

test('foreground failures, promoted commands, stderr and native shell spill paths stay intact',async t=>{
  const f=fixture(t);f.pressure(940);
  const success={kind:'foreground',exitCode:0,signal:null,timedOut:false,aborted:false};
  for(const name of ['bash','pwsh']){
    for(const patch of [{exitCode:1},{aborted:true},{timedOut:true},{stopped:'user'},{signal:'SIGTERM'},
      {kind:'promoted'},{kind:'background'},{sandbox:{denied:true}},{sandbox:{runnerFailed:true}},
      {stderr:{text:'check details'}},{stdout:{truncated:true,spillPath:'native-copy'}}]) {
      const marker='[stderr]\nDetails from native-copy\n';
      const text=log+marker+log+'password=PRIVATE_VALUE';
      const {accepted}=await f.run({execution:{name},extra:{value:{...success,...patch}},text});
      assert.equal(accepted.content[0].text,log+marker+log+'password=[REDACTED]');
      assert.equal(f.rows.at(-1).dispatch,'shell_status');assert.equal(f.writes,0);
    }
  }
  const clean=await f.run({extra:{value:{...success,stdout:{text:log},stderr:{text:''}}}});
  assert.ok(clean.accepted.content[0].text.length<=6000);assert.equal(f.writes,1);
});

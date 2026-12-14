// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/runtime.js';
import { groupRead } from '../src/read-groups.js';
import { createSpiller } from '../src/spill.js';
import { slices } from '../src/slices.js';
import { redact } from '../src/redact.js';

const fixture=(N=53,start=105,total=N+start-1,capped=false)=>{
  const lines=Array.from({length:N},(_,i)=>({number:start+i,text:[i+'  value','  😀  ','','\t中文','// c'][i%5]}));
  const last=start+N-1, end=last===total?'(End of file - total '+total+' lines)':
    '(Showing lines '+start+'-'+last+' of '+total+'. Use offset='+(last+1)+' to continue.)';
  const footer=capped?'(Output capped. Showing lines '+start+'-'+last+'. Use offset='+(last+1)+' to continue.)':end;
  const text='<path>fixture.txt</path>\n<type>file</type>\n<content>\n'+
    lines.map(x=>x.number+': '+x.text).join('\n')+'\n\n'+footer+'\n</content>';
  return {content:[{type:'text',text}],value:{path:'fixture.txt',offset:start,totalLines:total,lines},meta:{card:true}};
};
const exec={name:'read'}, processed={changed:false,meta:{reason:'small',redactions:0}};
test('exact read round trip preserves original source, offsets, blank lines, footer and UI metadata',()=>{
  for(const a of [fixture(),fixture(49,99,509),fixture(48,1,100,true),fixture(16,1),fixture(17,29,520),fixture(47,808)]){
    const original=structuredClone(a),r=groupRead(exec,a,processed);
    assert.equal(r.meta.reason,'line_groups');
    assert.equal(r.result.value,a.value);assert.equal(r.result.meta,a.meta);assert.deepEqual(a,original);
    const unpacked=r.result.content[0].text.split('\n').slice(3,-3);
    let offset=a.value.offset;
    for(let i=0;i<a.value.lines.length;i++){
      if(i%8===0){
        const end=i===0 || i+8>=a.value.lines.length ? '-'+Math.min(offset+7,a.value.lines.at(-1).number) : '';
        assert.equal(unpacked.shift(),'[L'+offset+end+']');
      }
      assert.equal(unpacked.shift(),a.value.lines[i].text);offset++;
    }
    assert.equal(unpacked.length,0);
    assert.equal(r.result.content[0].text.split('\n').at(-2),a.content[0].text.split('\n').at(-2));
    assert.ok(r.meta.returnedChars<Array.from(a.content[0].text).length);
  }
});
test('malformed read, changed presentation, nested execution and changed or redacted output keep baseline',()=>{
  for(const mutate of [a=>a.isError=true,a=>a.value.lines[3].number++,a=>a.value.lines[4].text='[L2-3]',a=>a.value.lines[4].text='[L113]',
    a=>a.content[0].text+=' ',a=>a.value.path='other',a=>a.content.push({type:'image'})]){
    const a=fixture();mutate(a);assert.equal(groupRead(exec,a,processed),undefined);
  }
  for(const p of [{...exec,parent:{}},{name:'read',rootCallId:'outer'}, {name:'grep'}, {...exec,signal:AbortSignal.abort()}])
    assert.equal(groupRead(p,fixture(),processed),undefined);
  assert.equal(groupRead(exec,fixture(15),processed),undefined);
  assert.equal(groupRead(exec,fixture(),{...processed,changed:true}),undefined);
  assert.equal(groupRead(exec,fixture(),{meta:{reason:'small',redactions:1}}),undefined);
});
const log='a normal log message\n'.repeat(525);
test('native measurement alone adapts recoverable logs at 80/90%; failures, source and search retain full budgets',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'dsh-v4-log-'));
  t.after(()=>rm(directory,{force:true,recursive:true}));
  const spiller=createSpiller({directory});
  const run=(pressure,toolName='pwsh',isError=false)=>spiller.process({pressure,toolName,
    result:{content:[{type:'text',text:log}],isError}});
  for(const n of [null,0,.799,NaN])assert.equal((await run(n)).changed,false);
  for(const [n,max] of [[.8,9000],[.9,6000]]) {
    const r=await run(n);
    assert.equal(r.meta.pressureLimited,true);assert.ok(r.meta.returnedChars<=max);
    assert.equal(await readFile(r.meta.path,'utf8'),log);assert.ok(r.result.content[0].text.includes(r.meta.path));
  }
  for(const name of ['grep','read'])assert.equal((await run(.96,name)).changed,false);
  assert.equal((await run(.97,'pwsh',true)).changed,false);
  const broken=createSpiller({directory,fs:{mkdir(){throw Error('no writable destination');}}});
  assert.equal((await broken.process({pressure:1,toolName:'bash',result:{content:[{type:'text',text:log}]}})).changed,false);
});
test('runtime observes live preferences, never uses stale pressure or overwrites prior decisions',async t=>{
  const ctx={},h={},reports=[],pressures=[];
  ctx.on=(name,cb)=>{h[name]=cb;return ()=>delete h[name];};
  const options={adaptive:true,lineGroups:true};
  const underlying=createSpiller();
  const runtime=createRuntime(ctx,{sink:{write:r=>reports.push(r)},efficiency:options,
    spiller:{process:async input=>{pressures.push(input.pressure);return underlying.process(input);}}}).install();
  t.after(()=>runtime.dispose());
  const session={id:'only'},agent={session};
  const emit=(type,data)=>h['session/event'](session,{type,data,time:123});
  const run=(decision={kind:'accept'})=>h['tools/post-execute']({agent,name:'read'},fixture(),async()=>decision);
  emit('request/context',{contextWindow:1000});
  emit('assistant/message',{usage:{totalTokens:900}});
  assert.match((await run()).content[0].text,/\[L105-112\]/);assert.equal(pressures.at(-1),.9);
  options.lineGroups=false;options.adaptive=false;
  assert.equal((await run()).content,undefined);assert.equal(pressures.at(-1),null);
  options.lineGroups=true;options.adaptive=true;
  const prior={kind:'accept',content:fixture().content};
  assert.equal(await run(prior),prior);assert.equal(pressures.at(-1),null);
  emit('assistant/message',{});
  await run();assert.equal(pressures.at(-1),null);
  emit('assistant/message',{usage:{totalTokens:905}});
  await run();assert.equal(pressures.at(-1),.905);
  emit('compaction/summary',{compactionId:'one'});
  await run();assert.equal(pressures.at(-1),null);
  runtime.observe({raw_usage:null,usage_redacted:true});
  assert.equal(reports.at(-1).usage_redacted,true);
});
test('literal batch retrieval preserves Unicode, merges windows and reports missing, repeated and omitted terms',()=>{
  const text='😀'.repeat(115)+'function a(){}😀function b(){}'+'a'.repeat(800)+'function c(){}';
  const r=slices(text,['function','b()','absent','@230','c()'],{radius:41});
  assert.equal(r.hits[0].at,230);assert.equal(r.hits[0].more,true);
  assert.equal(r.hits[2].at,null);assert.equal(r.excerpts.length,2);
  for(const e of r.excerpts) {
    assert.ok(e.text.isWellFormed());assert.equal(e.text,text.slice(e.start,e.end));
  }
  const cut=slices('line\n'.repeat(900),['@1000','@3000'],{radius:400,budget:1024});
  assert.equal(cut.omitted,1);assert.equal(cut.hits[1].included,false);
});
test('a sensitive range is withheld before slicing; no partial credentials or dump in output',()=>{
  const input='password="synthetic-field-value😀" target '+'abc '.repeat(160)+' allowed-function';
  const r=slices(input,['target','allowed-function','synthetic-field'],{radius:50});
  assert.equal(r.hits[0].included,false);assert.equal(r.hits[1].at,input.indexOf('allowed-function'));
  assert.equal(r.hits[2].at,null);assert.doesNotMatch(JSON.stringify(r),/synthetic|password/);
  for(const x of ['Authorization: Bearer placeholder','https://user:pass@example.org','{"token":"placeholder-1234"}']){
    assert.equal(redact(x,{markOffsets:true}).text.length,x.length);
    assert.ok(!redact(x).text.includes('placeholder'));
  }
  for (const x of ['{"role":"user","content":"private"}','x\0y','\uD800'])assert.throws(()=>slices(x,['s']));
  assert.throws(()=>slices('source',Array(13).fill('s')));
});
test('CLI reads only stdin, never a path or executable input',()=>{
  const script=fileURLToPath(new URL('../scripts/slices.mjs',import.meta.url));
  const run=input=>spawnSync(process.execPath,[script,'alpha','@3','@500'],{input,encoding:'utf8',timeout:3000});
  const ok=run('😀 alpha beta');
  assert.equal(ok.status,0);assert.match(ok.stdout,/1=3 2=3 3=missing/);
  const bad=run('{"role":"assistant","content":"sensitive"}');
  assert.equal(bad.status,1);assert.doesNotMatch(bad.stdout+bad.stderr,/sensitive/);
});

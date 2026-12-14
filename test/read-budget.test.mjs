// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createSpiller} from '../src/spill.js';
import {createRuntime} from '../src/runtime.js';
import {slices} from '../src/slices.js';
import {projectRead} from '../scripts/replay-reads.mjs';

function native(lines,offset=1) {
  const totalLines=lines.length+offset-1;
  const value={offset,totalLines,path:'fixture.js',lines:lines.map((text,i)=>({number:offset+i,text}))};
  const text='<path>fixture.js</path>\n<type>file</type>\n<content>\n'+
    value.lines.map(l=>l.number+': '+l.text).join('\n')+'\n\n(End of file - total '+totalLines+' lines)\n</content>';
  return {content:[{type:'text',text}],value,meta:structuredClone(value)};
}
const long=()=>Array.from({length:1800},(_,i)=>i===1152?'中段证据😀':'item-'+String(i+1).padStart(4,'0'));
const make=()=>{
  const files=[];
  const fs={mkdir:async()=>{},lstat:async()=>({isDirectory:()=>true,isSymbolicLink:()=>false}),
    open:async()=>({writeFile:async x=>files.push(x),close:async()=>{}})};
  const read=createSpiller({fs});
  return {files,run:(result,options={})=>read.process({toolName:'read',result,groupLines:true,...options})};
};
function unpack(text){
  const rows=text.replace(/^\[已脱敏\]\n/,'').split('\n').slice(3,-3);
  return rows.filter(x=>!/^\[L\d+(?:-\d+)?\]$/.test(x));
}
test('all 1800 source lines fit before spill, ordinary shortage and disabled grouping keep recovery intact',async()=>{
  const f=make(),lines=long(),input=native(lines);
  assert.ok(input.content[0].text.length>24000);
  const packed=await f.run(input);
  assert.equal(packed.meta.reason,'line_groups');assert.equal(packed.meta.persisted,false);
  assert.equal(f.files.length,0);assert.ok(packed.meta.returnedChars<24000);
  assert.deepEqual(unpack(packed.result.content[0].text),lines);
  const old=await f.run(input,{groupLines:false});
  assert.equal(old.meta.reason,'compacted');assert.doesNotMatch(old.result.content[0].text,/中段证据/);
  assert.equal(f.files.at(-1),input.content[0].text);
  const tooLarge=native(lines.map(x=>x+' '.repeat(7)));
  const over=await f.run(tooLarge);
  assert.equal(over.meta.reason,'compacted');assert.equal(f.files.at(-1),tooLarge.content[0].text);
  const bad=native(lines);bad.meta.lines[180].text='altered';
  assert.equal((await f.run(bad)).meta.reason,'compacted');
  const other=native(lines);other.value.lines[0].text='changed';
  assert.equal((await f.run(other)).meta.reason,'compacted');
  assert.equal((await f.run(input,{signal:AbortSignal.abort()})).meta.reason,'aborted');
});
test('canonical masked lines keep only sanitized text, generic presentation and correct replay coverage',async()=>{
  const f=make(),lines=long();
  lines[118]='  password=PRIVATE_VALUE';lines[640]='';lines[701]='\t  two';
  const input=native(lines,70);
  const actual=await f.run(input);
  assert.equal(actual.meta.reason,'line_groups');assert.equal(actual.meta.redactions,1);
  assert.ok(actual.result.content[0].text.startsWith('[已脱敏]\n<path>'));
  assert.doesNotMatch(actual.result.content[0].text,/PRIVATE_VALUE/);assert.equal(f.files.length,0);
  const expected=lines.slice();expected[118]='  password=[REDACTED]';
  assert.deepEqual(unpack(actual.result.content[0].text),expected);
  const visible=input.content[0].text.replace('PRIVATE_VALUE','[REDACTED]');
  for(const prefix of ['','[已脱敏]\n']){
    const replay=await projectRead({...input,content:[{type:'text',text:prefix+visible}]},{recoverMask:true});
    assert.equal(replay.visible,prefix+visible);
    assert.deepEqual(replay.result.content,actual.result.content);
    assert.doesNotMatch(JSON.stringify(replay),/PRIVATE_VALUE/);
  }
  const forged={...input,content:[{type:'text',text:visible.replace('item-0001','modified')}]};
  assert.equal(await projectRead(forged,{recoverMask:true}),undefined);
});
test('masking active when paused; unknown, stale, nested and prior owners never opt into grouping',async t=>{
  const h={},prefs={},session={id:'fixture'};
  const rt=createRuntime({on(key,fn){h[key]=fn;return ()=>delete h[key];}},
    {sink:{write(){}},efficiency:prefs}).install();
  t.after(()=>rt.dispose());
  const data=Array.from({length:35},(_,i)=>i===21?'password=PRIVATE_VALUE':'line '+i);
  const result=native(data);
  const read=(exec={},d={kind:'accept'})=>h['tools/post-execute']({name:'read',agent:{session},...exec},result,async()=>d);
  assert.match((await read()).content[0].text,/\[L1-8\]/);
  for(const x of [{parent:{}},{rootCallId:'else'}]){
    const out=await read(x);assert.doesNotMatch(out.content[0].text,/PRIVATE_VALUE|\[L1/);
  }
  const prior=await read({},{kind:'accept',content:result.content});
  assert.doesNotMatch(prior.content[0].text,/PRIVATE_VALUE|\[L1/);
  for(const k of ['enabled','lineGroups']){
    prefs[k]=false;
    const out=await read();assert.doesNotMatch(out.content[0].text,/PRIVATE_VALUE|\[L1/);
    prefs[k]=true;
  }
  h['session/event'](session,{type:'compaction/start'});
  assert.doesNotMatch((await read()).content[0].text,/PRIVATE_VALUE|\[L1/);
});
test('logical cross-line secrets and date-bearing dumps are blocked before grouping or spilling',async()=>{
  const f=make();
  for(const [reason,first,second] of [
    ['cross_block_sensitive','  password:','  PRIVATE_VALUE'],
    ['cross_block_sensitive','  "access_token":','  "PRIVATE_VALUE"'],
    ['sensitive_dump','Password dump:','PRIVATE_VALUE'],
    ['sensitive_dump','Secret store:','PRIVATE_VALUE'],
    ['sensitive_dump','credential vault:','PRIVATE_VALUE'],
    ['sensitive_dump','{"id":"2026-12-14","role":"user","content":"PRIVATE_VALUE"}',''],
    ['sensitive_dump','{"id":"2026-12-14","credentials":"PRIVATE_VALUE"}','']
  ]){
    for(const n of [24,1800])for(const opt of [{},{groupLines:false,redactOnly:true}]) {
      const input=native([first,second,...Array(n).fill('  safe fixture  ')]);
      const out=await f.run(input,opt);
      assert.equal(out.meta.reason,reason);assert.doesNotMatch(out.result.content[0].text,/PRIVATE_VALUE/);
    }
    const grep=await f.run({content:[{type:'text',text:'Found 2 matches\n\nsample.js\nLine 9: '+first+'\nLine 10: '+second}]},{toolName:'grep'});
    assert.doesNotMatch(grep.result.content[0].text,/PRIVATE_VALUE/);
  }
  assert.equal(f.files.length,0);
  assert.equal((await f.run(native(['const role = "user"',...Array(30).fill('   safe')]))).meta.reason,'line_groups');
});
test('literal multi-hit search returns originals, offsets, missing and bounded windows in one call',()=>{
  const data=['a'.repeat(510),'let target=1;','b'.repeat(620),'let target=2;','c'.repeat(710),'let target=3;'].join('\n');
  const r=slices(data,['target','absent'],{radius:80,perQuery:2});
  assert.equal(r.hits.length,3);assert.deepEqual(r.hits.map(h=>h.occurrence),[1,2,undefined]);
  assert.equal(r.hits[1].more,true);assert.equal(r.hits[2].at,null);
  assert.equal(r.excerpts.length,2);
  for(const x of r.excerpts)assert.equal(x.text,data.slice(x.start,x.end));
  const script=fileURLToPath(new URL('../scripts/slices.mjs',import.meta.url));
  function run(args){return spawnSync(process.execPath,[script,...args],{input:data,encoding:'utf8',timeout:5000});}
  const use=run(['--hits=2','--radius=80','target']);
  assert.equal(use.status,0);assert.match(use.stdout,/let target=1;/);assert.match(use.stdout,/let target=2;/);
  assert.doesNotMatch(use.stdout,/let target=3;/);
  assert.match(run(['--ranges','@510..524']).stdout,/\[510,524\)/);
  for(const flag of ['--hits=0','--hits=5','--hits=bad','--radius=2001'])assert.equal(run([flag,'target']).status,1);
});
test('exact ranges merge only affordable safe overlap and do not include a cut surrogate',()=>{
  const text='abc '.repeat(1200);
  for(const [queries,want] of [
    [['@0..800','@1300..1500','@1400..1700'],[true,true,false]],
    [['@0..500','@1000..2000','@1200..1400'],[true,false,true]],
    [['@0..700','@500..1000','@500..1011'],[true,true,true]],
    [['@0..1200','@200..400','@400..600'],[false,true,true]]
  ]){
    const r=slices(text,queries,{exactRanges:true,budget:1024});
    assert.deepEqual(r.hits.map(x=>x.included),want);assert.equal(r.omitted,want.filter(x=>!x).length);
    assert.ok(r.excerpts.reduce((n,x)=>n+x.text.length,0)<=1024);
    for(const e of r.excerpts)assert.equal(e.text,text.slice(e.start,e.end));
  }
  const x=slices('😀z password=PRIVATE ',['@1..3','@2..19','@45..46'],{exactRanges:true});
  assert.equal(x.excerpts[0].text,'😀z');assert.doesNotMatch(JSON.stringify(x),/PRIVATE/);
  assert.deepEqual(x.hits.map(h=>h.included),[true,false,false]);
});

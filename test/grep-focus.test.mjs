// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {createRuntime} from '../src/runtime.js';
import {createSpiller,isDump} from '../src/spill.js';
import {focusGrep} from '../src/grep-focus.js';

const anchor=process.env.DSH_RUNTIME_PACKAGE ?? '';
const match=(line,lineNumber=10,path='minified.js')=>({line,lineNumber,path});
const line=';'.repeat(2500)+'🌊'.repeat(257)+'function targetAlpha(){return guardBeta();}'+';'.repeat(4000);
const native=(matches,pattern='targetAlpha|guardBeta',render) => {
  const text=`Found ${matches.length} ${matches.length===1?'match':'matches'}\n\n${matches[0].path}\n`+
    matches.map(x=>`Line ${x.lineNumber}: ${x.line.length>2000?x.line.slice(0,2000)+' (line truncated)':x.line}`).join('\n');
  const value={matches};
  return {exec:{name:'grep',callId:'c',agent:{session:{id:'demo'}},arguments:{pattern}},
    result:{isError:false,value,content:render?render({pattern},value):[{type:'text',text}]}};
};
async function run(pair,{decision={kind:'accept'},options={}}={}){
  const hooks={},rows=[];
  const runtime=createRuntime({on(n,fn){hooks[n]=fn},get(){return undefined}},
    {sink:{write:r=>rows.push(r)},output:{fs:{lstat:async()=>{throw Error('no persistence')}}},...options}).install();
  try{
    const seen=await hooks['tools/post-execute'](pair.exec,pair.result,async()=>decision);
    hooks['tools/result'](pair.exec,{...pair.result,...seen});
    return {rows,seen,text:(seen.content??pair.result.content)[0].text};
  }finally{runtime.dispose();}
}

test('long literal searches return exact UTF-16 positions with original file and line',async()=>{
  const pair=native([match(line),match('targetAlpha is present',22)]);
  const before=structuredClone(pair.result),r=await run(pair);
  assert.match(r.text,/minified\.js\nLine 10: \[first literal hits/);
  assert.ok(r.text.includes('"targetAlpha"@'+line.indexOf('targetAlpha')));
  assert.ok(r.text.includes('"guardBeta"@'+line.indexOf('guardBeta')));
  assert.doesNotMatch(r.text,/function targetAlpha|return guardBeta/);
  assert.ok(!r.text.includes('\uFFFD') && r.text.isWellFormed());
  assert.match(r.text,/Line 22: targetAlpha is present/);
  assert.ok(r.text.length<before.content[0].text.length);
  assert.equal(r.rows[0].focused_lines,1);
  assert.equal(r.rows[0].returned_chars,Array.from(r.text).length);
  assert.deepEqual(pair.result,before);
  assert.doesNotMatch(JSON.stringify(r.rows),/guardBeta|targetAlpha|minified/);
});

test('hidden suffixes stay hidden even for compound credential names, embedded conversations and split secrets',async()=>{
  const exposed='FIXTURE_SENSITIVE';
  const data=';'.repeat(2400)+'const secret = "'+'x'.repeat(500)+'targetAlpha '+exposed+'"; guardBeta();'+';'.repeat(2500);
  const r=await run(native([match(data)]));assert.doesNotMatch(r.text,/FIXTURE_SENSITIVE/);
  const dump=JSON.stringify({role:'user',content:'!'.repeat(2500)+'targetAlpha '+exposed});
  const p=await run(native([match(dump)]));assert.doesNotMatch(p.text,/FIXTURE_SENSITIVE|targetAlpha/);
  for(const hidden of [`const dbPassword="${exposed}"; targetAlpha();`,
    `const oauth2_token="${exposed}"; targetAlpha();`,
    `const history=[{"role":"user","content":"${exposed} targetAlpha"}];`]){
    const result=await run(native([match(';'.repeat(2460)+hidden)]));
    assert.doesNotMatch(result.text,/FIXTURE_SENSITIVE|dbPassword|oauth2_token|history=/);
    assert.match(result.text,/"targetAlpha"@\d+/);
  }
  const pem=';'.repeat(3000)+'-----BEGIN PRIVATE KEY----- targetAlpha '+exposed+' -----END PRIVATE KEY-----';
  assert.doesNotMatch((await run(native([match(pem)]))).text,/FIXTURE_SENSITIVE/);
});

test('unsupported patterns, mixed files, untrusted wrappers, existing policy decisions and native hits remain unchanged',async()=>{
  for(const p of ['target.*','a|targetAlpha','(?i)targetAlpha','a{2,}','targetAlpha|','\\btargetAlpha\\b']){
    const pair=native([match(line)],p);assert.equal((await run(pair)).text,pair.result.content[0].text);
  }
  for(const pair of [native([match(line,10,'private.log')]),native([match('targetAlpha'+line)]),
    native([match(line),match(line,20,'other.js')]),native([match(line,10),match(line,9)])]){
    assert.equal((await run(pair)).text,pair.result.content[0].text);
  }
  const pair=native([match(line)]);
  for(const options of [{efficiency:{enabled:false}},{efficiency:{focusSearch:false}}]){
    assert.equal((await run(pair,{options})).text,pair.result.content[0].text);
  }
  const override={kind:'accept',content:[{type:'text',text:'other policy'}]};
  assert.equal((await run(pair,{decision:override})).text,'other policy');
  const context={kind:'accept',additionalContexts:[{source:{kind:'notices'}}]};
  assert.equal((await run(pair,{decision:context})).seen,context);
  const block={kind:'block',feedback:[]};assert.equal((await run(pair,{decision:block})).seen,block);
  pair.result.content[0].text=pair.result.content[0].text.replace('Line 10:','Line 77:');
  assert.equal((await run(pair)).text,pair.result.content[0].text);
});

test('full value never goes into a spill; already-visible rows alone can be replaced',async()=>{
  const pair=native(Array.from({length:25},(_,i)=>match(line.replace('targetAlpha','targetAlpha'+i),i+1)));
  const pending=[];
  const fs={mkdir:async()=>{},lstat:async()=>({isSymbolicLink:()=>false,isDirectory:()=>true}),
    open:async()=>({writeFile:async text=>pending.push(text),close:async()=>{}})};
  const spiller=createSpiller({fs,searchChars:7500});
  const p=await spiller.process({toolName:'grep',toolArguments:pair.exec.arguments,result:pair.result});
  const focused=focusGrep(pair.exec,pair.result,p,isDump);
  assert.equal(p.meta.persisted,true);assert.equal(pending.length,1);assert.doesNotMatch(pending[0],/targetAlpha/);
  assert.ok(focused.meta.returnedChars<p.meta.returnedChars && focused.meta.focusedLines>0);
  const labels=text=>text.match(/^Line \d+:/gm);
  assert.deepEqual(labels(focused.result.content[0].text),labels(p.result.content[0].text));
  assert.match(focused.result.content[0].text,/omitted output lines/);
});

test('installed DSH grep renderer can locate matches beyond its real byte cap', {skip:!existsSync(anchor)},async()=>{
  const mod=createRequire(anchor)('@deepseek-ai/dsh-tool-fs-search');let tool;
  mod.applyGrepTool({systemPrompt:{getSectionOrder(){return 1;},section(){}},tools:{register(t){tool=t;}},on(){}},
    {maxMatches:mod.GREP_MAX_MATCHES,maxLineBytes:mod.GREP_MAX_LINE_BYTES,maxMetaBytes:mod.SEARCH_META_MAX_BYTES});
  const pair=native([match(line)],'guardBeta',tool.output.render);
  assert.ok(!pair.result.content[0].text.includes('guardBeta'));
  const result=await run(pair);assert.match(result.text,/guardBeta/);
});

test('leave over-cap search recovery, shorter previews, extra wrappers, and synthetic redaction terms alone',async()=>{
  const capped=native([match(line)]);
  capped.result.value.matches.push(match(line,11));
  capped.result.content[0].text=capped.result.content[0].text.replace('Found 1 match','Found 1 of 2 matches');
  const partial=native([match(line)]);
  partial.result.content[0].text=partial.result.content[0].text.replace(';'.repeat(2000),';'.repeat(300));
  const extra=native([match(line)]);extra.result.content[0].text+='\nwrapper';
  const synthetic=native([match(';'.repeat(2600)+'const secret="fake";')],'REDACTED');
  for (const pair of [capped,partial,extra,synthetic]){
    assert.equal((await run(pair)).text,pair.result.content[0].text);
  }
});

test('installed DSH over-cap renderer retains the native complete-result path', {skip:!existsSync(anchor)},async()=>{
  const mod=createRequire(anchor)('@deepseek-ai/dsh-tool-fs-search');let tool,hook;
  mod.applyGrepTool({systemPrompt:{getSectionOrder(){return 1;},section(){}},tools:{register(t){tool=t;},get(){return tool;}},
    on(name,h){if(name==='tools/post-execute')hook=h;}},
    {maxMatches:mod.GREP_MAX_MATCHES,maxLineBytes:mod.GREP_MAX_LINE_BYTES,maxMetaBytes:mod.SEARCH_META_MAX_BYTES});
  const pair=native([match(line,1),...Array.from({length:250},(_,i)=>match('guardBeta',i+2))],'guardBeta',tool.output.render);
  assert.match(pair.result.content[0].text,/Found 250 of 251 matches/);
  const decision={kind:'accept'};
  const r=await run(pair,{decision});
  assert.equal(r.seen,decision);
  assert.equal(typeof hook,'function');
});

// Exercise registration order with the installed formatter, selector, and
// spill policy. A shortened preview alone cannot prove retrieval works.
async function nativeRoundtrip(name,smartFirst,{broken=false,sensitive=false}={}) {
  const mod=createRequire(anchor)('@deepseek-ai/dsh-tool-fs-search');
  const stored=[],local=[],rows=[],hooks={};
  let tool,post;
  const ctx={systemPrompt:{getSectionOrder(){return 1;},section(){}},logger:{warn(){}},
    tools:{register(t){tool=t;},get(){return tool;}},
    get(k){if(k==='spillStore')return {async saveText(d){if(broken)throw Error('offline');stored.push(d.content);
      return {locator:'memory/complete.txt',retrievalHint:'Use read.'};}};},
    on(key,h){if(key==='tools/post-execute')post=h;}};
  if(name==='grep')mod.applyGrepTool(ctx,{maxMatches:250,maxLineBytes:2000,maxMetaBytes:mod.SEARCH_META_MAX_BYTES});
  else mod.applyGlobTool(ctx,{maxResults:100,sampleOverCapGlobResults:true,maxMetaBytes:mod.SEARCH_META_MAX_BYTES});
  const fs={mkdir:async()=>{},lstat:async()=>({isSymbolicLink:()=>false,isDirectory:()=>true}),
    open:async()=>({writeFile:async text=>local.push(text),close:async()=>{}})};
  const runtime=createRuntime({on(n,h){hooks[n]=h;}},{output:{fs,searchChars:4100},sink:{write:r=>rows.push(r)}}).install();
  const value=name==='grep'?{matches:Array.from({length:251},(_,i)=>match(i===250?'LAST_VALUE':
    sensitive&&i===0?'password=FAKE_PRIVATE_VALUE':line,i+1))}:
    {root:'.',paths:Array.from({length:101},(_,i)=>i===100?'LAST_VALUE':'dir/file-'+i+'-'.repeat(300)+'.js')};
  const args={pattern:'guardBeta'},exec={agent:{session:{id:'demo',header:{id:'demo'}}},name,callId:'c',arguments:args};
  const result={value,content:tool.output.render(args,value),meta:tool.output.presentationMeta(args,value),isError:false};
  const smart=hooks['tools/post-execute'],[outer,inner]=smartFirst?[smart,post]:[post,smart];
  try {
    const decision=await outer(exec,result,()=>inner(exec,result,async()=>({kind:'accept'})));
    const final={...result,...decision};
    hooks['tools/result'](exec,final);
    return {stored,local,rows,text:final.content[0].text};
  } finally {runtime.dispose();}
}
for(const name of ['grep','glob'])for(const smartFirst of [false,true]){
  test('native '+name+' keeps exactly one complete search, Smart '+(smartFirst?'outer':'inner'),
    {skip:!existsSync(anchor)},async()=>{
      const ok=await nativeRoundtrip(name,smartFirst);
      assert.equal(ok.stored.length,1);
      assert.equal(ok.local.length,0);
      assert.ok(ok.stored[0].endsWith('LAST_VALUE'));
      assert.match(ok.text,/memory\/complete\.txt/);
      assert.equal(ok.rows.length,1);
      assert.equal(ok.rows[0].dispatch,'native_search');
      assert.equal(ok.rows[0].returned_chars,Array.from(ok.text).length);
      assert.equal(ok.rows[0].changed,false);
      assert.doesNotMatch(JSON.stringify(ok.rows),/LAST_VALUE|guardBeta|memory|dir\/file/);
      const bad=await nativeRoundtrip(name,smartFirst,{broken:true});
      assert.equal(bad.local.length,0);
      assert.match(bad.text,/could not be saved/);
    });
}
test('redaction stays active for a sensitive search handed to native recovery',{skip:!existsSync(anchor)},async()=>{
  for(const order of [true,false]){
    const {text,local,rows}=await nativeRoundtrip('grep',order,{sensitive:true});
    assert.equal(local.length,0);
    assert.doesNotMatch(text+JSON.stringify(rows),/FAKE_PRIVATE_VALUE/);
    assert.match(text,/REDACTED/);
  }
});

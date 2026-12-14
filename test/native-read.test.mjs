// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { createRuntime } from '../src/runtime.js';
const anchor = process.env.DSH_RUNTIME_PACKAGE ?? '';

test('installed DSH read executes on memory FS, Smart folds text, and native presentation retains exact lines', {skip:!existsSync(anchor)},async t=>{
  const plugin=createRequire(anchor)('@deepseek-ai/dsh-tool-fs');
  let fsText=Array.from({length:180},(_,i)=>i%4===0?'':'  中文 😀 '+i).join('\n');
  const path='C:/fixture/test.js',h={},rows=[];
  let tool;
  const ctx={
    fs:{resolve:()=>({displayPath:path}),stat:()=>({size:Buffer.byteLength(fsText),type:'file',version:'fixture'}),
      readText:()=>fsText,streamText:async()=>[fsText],processPath:target=>target.displayPath},
    workingDirectory:{ensure:()=>undefined},
    emit(){},tools:{register:spec=>{tool=spec;}},systemPrompt:{section(){},getSectionOrder(){return 0;}},
    on(k,cb){h[k]=cb;return ()=>delete h[k];},
  };
  plugin.apply(ctx,{read:true,readLimit:2000,readMaxLineLength:2000,readMaxBytes:50000,readStreamMinSize:16000});
  const copies=[];
  const fs={mkdir:async()=>{},lstat:async()=>({isSymbolicLink:()=>false,isDirectory:()=>true}),
    open:async()=>({writeFile:async text=>copies.push(text),close:async()=>{}})};
  const runtime=createRuntime(ctx,{output:{fs},sink:{write:r=>rows.push(r)}}).install();
  t.after(()=>runtime.dispose());
  assert.equal(tool.name,'read');
  const exec={agent:{session:{id:'fixture'}},signal:new AbortController().signal,name:'read',callId:'a',rootCallId:'a',
    arguments:{file_path:path,offset:16,limit:110}};
  const value=await tool.execute(exec.arguments,exec);
  const content=tool.output.render(exec.arguments,value), meta=tool.output.presentationMeta(exec.arguments,value);
  const result={value,content,meta,isError:false};
  const decision=await h['tools/post-execute'](exec,result,async()=>({kind:'accept'}));
  h['tools/result'](exec,{...result,...decision});
  assert.equal(rows.at(-1).status,'line_groups');
  assert.match(decision.content[0].text,/\[L16-23\]/);
  assert.ok(content[0].text.length>decision.content[0].text.length);
  const view=tool.presentResult(exec.arguments,{...result,content:decision.content});
  assert.equal(view.card,'read');assert.equal(view.offset,16);assert.equal(view.totalLines,180);
  assert.deepEqual(view.lines,meta.lines);
  assert.deepEqual(view.lines.map(x=>x.text),fsText.split('\n').slice(15,125));
  assert.equal(decision.value,undefined);
  async function large(sensitive) {
    fsText=Array.from({length:132},(_,i)=>i===76 && sensitive?'password=PRIVATE_VALUE':'item '+i+' '.repeat(295)).join('\n');
    const value=await tool.execute(exec.arguments,exec);
    const meta=tool.output.presentationMeta(exec.arguments,value);
    const content=tool.output.render(exec.arguments,value);
    const result={value,meta,content,isError:false};
    const decision=await h['tools/post-execute'](exec,result,async()=>({kind:'accept'}));
    h['tools/result'](exec,{...result,...decision});
    const text=decision.content[0].text;
    assert.ok(text.length<=24000);assert.match(text,/tool output compacted/);
    const card=tool.presentResult(exec.arguments,{...result,content:decision.content});
    if(sensitive){
      assert.doesNotMatch(text+copies.at(-1),/PRIVATE_VALUE/);
      assert.equal(card,undefined);
    }else{
      assert.equal(card?.card,'read');assert.deepEqual(card.lines,meta.lines);assert.equal(copies.at(-1),content[0].text);
      assert.match(text,/Showing lines 16-125 of 132/);
    }
  }
  await large(false);await large(true);
  // A valid read envelope instructs DSH to show the original meta.lines,
  // even if the body has been masked. Small reads must use the safe fallback.
  fsText=Array.from({length:50},(_,i)=>i===28?'password=PRIVATE_VALUE':'safe').join('\n');
  const small=await tool.execute(exec.arguments,exec);
  const raw={value:small,meta:tool.output.presentationMeta(exec.arguments,small),
    content:tool.output.render(exec.arguments,small),isError:false};
  const masked=await h['tools/post-execute'](exec,raw,async()=>({kind:'accept'}));
  assert.doesNotMatch(masked.content[0].text,/PRIVATE_VALUE/);
  assert.equal(tool.presentResult(exec.arguments,{...raw,content:masked.content})?.card,undefined);
});

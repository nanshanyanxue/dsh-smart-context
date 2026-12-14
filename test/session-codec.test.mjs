// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { decodeSessionFrames } from '../src/session-codec.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

test('read one frame, concatenated frames and a UTF-8 character split between frames',()=>{
  const data=Buffer.from('会话 🌐\n'.repeat(6200));
  assert.deepEqual(decodeSessionFrames(zstdCompressSync(data)),data);
  const pieces=[0,1,2,8,9,42,5300,18000,data.length];
  const input=Buffer.concat(pieces.slice(1).map((end,i)=>zstdCompressSync(data.subarray(pieces[i],end))));
  assert.deepEqual(decodeSessionFrames(input),data);
});

test('reject empty, invalid and interrupted final frames instead of counting a partial session',()=>{
  const frame=zstdCompressSync(Buffer.from('fixture\n'));
  for(const data of [Buffer.alloc(0),Buffer.from('bad'),Buffer.concat([frame,frame.subarray(0,-2)])]){
    assert.throws(()=>decodeSessionFrames(data));
  }
});

test('both offline CLI paths read events following the separately compressed session header',()=>{
  const base=realpathSync(process.env.AI_TMP_ROOT || os.tmpdir());
  const root=mkdtempSync(path.join(base,'ai-tmp_smart-frames_'));
  try {
    const dir=path.join(root,'sessions','workspace','session-cafebabe');
    mkdirSync(dir,{recursive:true});mkdirSync(path.join(root,'telemetry'));
    const id='fixture-multi',session_hash=createHash('sha256').update(id).digest('hex').slice(0,12);
    const step={turn:1,step:1};
    const rows=[{type:'session',id},{type:'turn/start',data:{turn:1}},{type:'step/start',data:step},
      {type:'request/header',data:{header:{config:{model:'m',provider:'test',reasoningEffort:'low'}}}},
      {type:'assistant/message',data:{...step,usage:{inputTokens:20,cacheReadTokens:80,outputTokens:10,totalTokens:110},
        message:{content:[{type:'text',text:'PRIVATE_BODY'}]}}},
      {type:'step/end',data:step},{type:'turn/end',data:{turn:1}}];
    const data=Buffer.concat(rows.map((r,i)=>zstdCompressSync(Buffer.from(JSON.stringify({...r,seq:i,time:i*1000})+'\n'))));
    writeFileSync(path.join(dir,'session.v4.jsonl.zstd'),data);
    const event={schema:2,record_type:'request',plugin_version:'0.2.0',ts:3100,session_hash,req_id:'ordinary',
      purpose:'user',validated_user_usage:true,raw_usage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:80},
      completion_tokens:10,completion_tokens_details:{reasoning_tokens:2},total_tokens:110,credit:3}};
    writeFileSync(path.join(root,'telemetry','smart-context-20260101.jsonl'),JSON.stringify(event)+'\n');
    const run=(name,args)=>{
      const script=fileURLToPath(new URL('../scripts/'+name+'.mjs',import.meta.url));
      const answer=execFileSync(process.execPath,[script,...args],{env:{...process.env,DSH_HOME:root},encoding:'utf8'});
      assert.doesNotMatch(answer,/PRIVATE_BODY/);return JSON.parse(answer);
    };
    const r=run('replay-efficiency',['cafebabe']).samples[0];
    assert.equal(r.steps,1);assert.equal(r.reasoningSamples,1);
    const ledger=run('compare-sessions',['--left','cafebabe','--right','cafebabe','--json']);
    assert.equal(ledger.left.steps,1);assert.equal(ledger.right.wireMatched,1);assert.equal(ledger.right.credit,3);
  } finally {
    assert.equal(path.dirname(realpathSync(root)),base);rmSync(root,{recursive:true});
  }
});

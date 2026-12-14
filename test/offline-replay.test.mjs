// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join,dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { realpathSync,mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { selectSession } from '../scripts/session-input.mjs';
import { traceContext } from '../src/lineage.js';
import { measureEfficiency } from '../src/efficiency-stats.js';

const script=name=>fileURLToPath(new URL('../scripts/'+name+'.mjs',import.meta.url));
const uuid='cafe1234-7bbd-4000-851b-112233445566';
const digest=id=>createHash('sha256').update(id).digest('hex').slice(0,12);
const log='session.v4.jsonl.zstd';

test('UUID and session-UUID lookups use the complete stable hash and reject ambiguity',()=>{
  const legacy=join('a',uuid,log),recent=join('b','session-'+uuid,log);
  assert.equal(selectSession([legacy,recent],digest(uuid)).file,legacy);
  assert.equal(selectSession([legacy,recent],digest('session-'+uuid)).file,recent);
  assert.equal(selectSession([recent],'cafe12347bbd').file,recent);
  for(const key of ['cafe1234','cafe','abc123456','..','12345678']){
    assert.throws(()=>selectSession([legacy,recent],key));
  }
});

test('fixed tools use line groups before scoring a probe and exclude surface replacements',async()=>{
  const parent=realpathSync(process.env.AI_TMP_ROOT || tmpdir()),home=mkdtempSync(join(parent,'ai-tmp_smart-replay_'));
  const before=process.env.DSH_HOME;
  try {
    process.env.DSH_HOME=home;
    const base=join(home,'sessions','p',uuid),folder=join(home,'telemetry');
    mkdirSync(base,{recursive:true});mkdirSync(folder);
    const session_hash=digest(uuid),events=[{type:'session',id:uuid}],telemetry=[];
    const lines=Array.from({length:16},(_,i)=>({number:i+1,text:i===2?'':'  PRIVATE_FIXTURE '+String(i)}));
    const value={path:'sample.txt',lines,totalLines:16,offset:1};
    const text='<path>sample.txt</path>\n<type>file</type>\n<content>\n'+
      lines.map(x=>x.number+': '+x.text).join('\n')+'\n\n(End of file - total 16 lines)\n</content>';
    const shared={session_hash,plugin_version:'0.2.0',model:'m',provider:'p'};
    for(let step=1;step<=3;step++){
      const d={turn:1,step},time=step*1000,callId='r'+step;
      events.push({type:'step/start',time,data:d},
        {type:'request/header',time:time+1,data:{header:{config:{provider:'p',model:'m',reasoningEffort:'low'}}}},
        {type:'assistant/message',time:time+3,data:{...d,usage:{inputTokens:100,outputTokens:500,totalTokens:600},
          message:{content:[{type:'tool-call',name:'read',id:callId,arguments:'{}'}]}}},
        {type:'tool/call',time:time+4,data:{...d,callId,name:'read',arguments:'{}'}});
      const result={type:'tool/result',time:time+6,data:{...d,meta:value,message:{toolCallId:callId,content:[{type:'text',text}]}}};
      events.push(result,{...result,surfaceOp:{op:'replace'}},{type:'step/end',time:time+8,data:d});
      telemetry.push({...shared,record_type:'request',req_id:callId,ts:time+2,validated_user_usage:true,
        raw_usage:{prompt_tokens:100,completion_tokens:500,completion_tokens_details:{reasoning_tokens:410},total_tokens:600}},
        {...shared,record_type:'tool-output',ts:time+5,status:'small',changed:false,returned_chars:text.length});
    }
    writeFileSync(join(base,log),zstdCompressSync(Buffer.from(events.map((e,seq)=>JSON.stringify({...e,seq})).join('\n'))));
    writeFileSync(join(folder,'smart-context-20261214.jsonl'),telemetry.map(e=>JSON.stringify(e)).join('\n'));
    const {replayFixedSeries}=await import('../scripts/replay-efficiency.mjs');
    const legacy=await replayFixedSeries([session_hash]);
    // A 0.2 row carries no attempt-level proof and cannot trigger 0.5 advice.
    assert.equal(legacy[0].hints.reasoning,undefined);
    const seen=[];
    const current=await replayFixedSeries([session_hash],(i,r)=>seen.push([i,r.kind]),{groupReads:true});
    assert.deepEqual(seen,Array.from({length:3},()=>[0,'line_groups']));
    assert.equal(current[0].adviceChars,0);
    await assert.rejects(replayFixedSeries([session_hash,uuid.slice(0,8)]));
    const ledger=spawnSync(process.execPath,[script('compare-sessions'),'--left',session_hash,'--right',uuid.slice(0,8),'--json'],
      {encoding:'utf8',windowsHide:true,timeout:10000});
    assert.equal(ledger.status,0);
    assert.doesNotMatch(ledger.stdout,/PRIVATE_FIXTURE|sample\.txt/);
    const comparison=JSON.parse(ledger.stdout);
    assert.equal(comparison.left.wireMatched,3);
    assert.equal(comparison.right.wireMatched,3);
    const timing=spawnSync(process.execPath,[script('replay-efficiency'),'--wait',session_hash],
      {encoding:'utf8',windowsHide:true,timeout:10000});
    assert.equal(timing.status,0);
    assert.doesNotMatch(timing.stdout,/PRIVATE_FIXTURE|sample\.txt/);
    assert.equal(JSON.parse(timing.stdout).profile.byTool.source.count,3);
    for(const [name,args] of [['replay-reads',[]],['trace-context',['--session',session_hash,'--search']]]){
      const r=spawnSync(process.execPath,[script(name),...args],{input:'PRIVATE_FIXTURE',encoding:'utf8',windowsHide:true,timeout:10000});
      assert.equal(r.status,0);
      assert.doesNotMatch(r.stdout+r.stderr,/PRIVATE_FIXTURE|sample\.txt/);
      assert.equal(JSON.parse(r.stdout).matched,3);
    }
  } finally {
    if(before===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=before;
    assert.equal(dirname(realpathSync(home)),parent);
    rmSync(home,{recursive:true});
  }
});

test('tool wait union does not double count overlap, pair across turns or include unknown names',async()=>{
  const {waitProfile}=await import('../scripts/replay-efficiency.mjs');
  const call=(id,time,name='job_output')=>({type:'tool/call',time,data:{step:1,turn:1,callId:id,name}});
  const end=(id,time,turn=1)=>({type:'tool/result',time,data:{step:1,turn,message:{toolCallId:id}}});
  const good=[call('a',10),call('b',30,'PRIVATE_TOOL'),end('b',90),end('a',12010),{...end('a',12010),surfaceOp:{op:'replace'}}];
  const bad=[call('x',10),end('x',20,2),call('y',40),end('y',35),call('z',50),end('z',60),end('z',65)];
  const p=waitProfile([good,bad,[call('a',10,'pwsh'),end('a',20)]]);
  assert.equal(p.toolTime.count,3);assert.equal(p.calls,6);assert.equal(p.results,7);
  assert.equal(p.toolTime.sumMs,12070);assert.equal(p.toolUnionMs,12010);
  assert.equal(p.byTool.other.count,1);assert.equal(p.byTool.shell.count,1);
  assert.equal(p.jobOutput.count,1);assert.equal(p.jobOutput.over10s,1);
  assert.equal(p.unmatchedCalls,3);assert.equal(p.unmatchedResults,4);
  assert.doesNotMatch(JSON.stringify(p),/PRIVATE_TOOL/);
  assert.equal(waitProfile([bad]).toolUnionMs,null);
});

test('numeric ledger covers grouped reads, pressure and paired character counts including growth',()=>{
  const base={schema:2,session_hash:'abcdef012345',plugin_version:'0.4.0',record_type:'tool-output',changed:true};
  const [r]=measureEfficiency([{...base,ts:0,record_type:'native-measurement',role:'assistant'},
    {...base,ts:1,status:'line_groups',original_chars:140,returned_chars:120},
    {...base,ts:2,pressure_limited:true,status:'compacted',original_chars:40},
    {...base,ts:3,status:'redacted',original_chars:4,returned_chars:30}]);
  assert.equal(r.outputs.line_groups,1);
  assert.deepEqual(r.tools,{observed:3,measured:2,originalChars:144,returnedChars:150,pressureLimited:1,deltaChars:-6});
});

test('mirror matching covers the exact one-second boundary and keeps later requests separate',()=>{
  const parent=realpathSync(process.env.AI_TMP_ROOT || tmpdir()),root=mkdtempSync(join(parent,'ai-tmp_smart-ledger-range_'));
  try {
    const file=join(root,'ledger.jsonl');
    const raw_usage={prompt_tokens:12,completion_tokens:1,total_tokens:13,credit:1};
    const observed=(ts,req_id,smart)=>({ts,req_id,purpose:'user',raw_usage,...(smart?{record_type:'request'}:{})});
    const rows=[observed(1999,'a'),observed(2999,'b',true),observed(5010,'c'),observed(4009,'d',true)];
    writeFileSync(file,rows.map(x=>JSON.stringify(x)).join('\n'));
    const ledger=spawnSync(process.execPath,[script('compare-sessions'),'--left',file,'--right',file,'--json'],
      {encoding:'utf8',windowsHide:true,timeout:10000});
    assert.equal(ledger.status,0);
    const {left}=JSON.parse(ledger.stdout);
    assert.equal(left.crossSourceMatched,1);
    assert.equal(left.allObserved.credit,3);
  } finally {
    assert.equal(dirname(realpathSync(root)),parent);
    rmSync(root,{recursive:true});
  }
});

test('an orphaned replacement is never presented as a verified original',()=>{
  const orphan={seq:1,type:'user/message',surfaceOp:{op:'replace'},data:{message:{content:[{type:'text',text:'orphan'}]}}};
  const events=[orphan,{seq:2,type:'compaction/summary',data:{shadowedSeqs:[1]}},{...orphan,seq:3}];
  assert.equal(traceContext(events,{query:'orphan'}).matched,0);
  assert.throws(()=>traceContext(events,{seq:2}),/unpaired-source/);
});

test('counter never echoes invalid arguments or falls back to the user Python',()=>{
  const r=spawnSync(process.execPath,[script('offline-tokens'),'PRIVATE_FIXTURE','missing','reads'],
    {encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(r.status,1);
  assert.equal(r.stdout,'');
  assert.match(r.stderr,/离线核算未完成/);
  assert.doesNotMatch(r.stderr,/PRIVATE_FIXTURE|Error:|\.mjs:/);
});

test('wait attribution pairs job lifecycle locally and clips the interval to a blocking read',async()=>{
  const {waitProfile}=await import('../scripts/replay-efficiency.mjs');
  const register=(id,time)=>({type:'job/registered',time,data:{jobId:id,label:'PRIVATE_LABEL'}});
  const settle=(id,time)=>({type:'job/settled',time,data:{jobId:id}});
  const call=(id,time,job,wait=true)=>({type:'tool/call',time,data:{turn:1,step:1,name:'job_output',callId:id,
    arguments:JSON.stringify({job_id:job,wait})}});
  const end=(id,time)=>({type:'tool/result',time,data:{turn:1,step:1,message:{toolCallId:id}}});
  const id='PRIVATE_JOB';
  const events=[
    register(id,5),call('first',10,id),end('first',20),call('second',35,id),settle(id,60),end('second',65),
    call('third',70,id),end('third',74),call('poll',75,id,false),end('poll',80),
    {type:'step/start',time:100,data:{turn:1,step:2}},
    {type:'assistant/message',time:150,data:{turn:1,step:2,stream:[{type:'reasoning-chunks',time0:115},{type:'text-chunks',time0:130}]}}
  ];
  const other=[call('no-local-record',40,id),end('no-local-record',80)];
  const p=waitProfile([events,other]);
  assert.deepEqual(p.jobOutput.blockingLifecycle,{matched:3,unlinked:1,alreadySettled:1,settledDuringWait:1,
    settledLater:1,beforeSettlementMs:35,afterSettlementMs:9,unlinkedMs:40});
  assert.equal(p.jobOutput.blocking.sumMs,84);
  assert.equal(p.jobOutput.nonblocking.sumMs,5);
  assert.equal(p.bySession.length,2);
  assert.equal(p.bySession[0].stepToVisible.medianMs,30);
  assert.equal(p.bySession[0].reasoningToVisible.medianMs,15);
  assert.equal(p.bySession[0].blockingLifecycle.unlinkedMs,0);
  assert.equal(p.bySession[1].blockingLifecycle.beforeSettlementMs,null);
  assert.equal(p.bySession[1].blockingLifecycle.unlinkedMs,40);
  assert.equal(p.bySession[1].stepToVisible.medianMs,null);
  assert.doesNotMatch(JSON.stringify(p),/PRIVATE_|no-local-record/);
});

test('duplicate, missing, replaced or backwards job events cannot create measured intervals',async()=>{
  const {waitProfile}=await import('../scripts/replay-efficiency.mjs');
  const job=(type,time)=>({type:'job/'+type,time,data:{jobId:'same'}});
  const reg=job('registered',10),done=job('settled',40);
  const call={type:'tool/call',time:30,data:{turn:1,step:1,name:'job_output',callId:'id',
    arguments:'{"job_id":"same","wait":true}'}};
  const end={type:'tool/result',time:50,data:{turn:1,step:1,message:{toolCallId:'id'}}};
  for(const events of [[reg,reg,call,done,end],[reg,call,done,done,end],[reg,call,end],
    [reg,call,{...done,surfaceOp:{op:'replace'}},end],[done,reg,call,end],
    [job('registered',35),call,done,end],[reg,call,job('settled',20),end],
    [reg,call,end,job('settled',40)],[reg,done,call,end],[reg,call,job('settled',NaN),end],
    [reg,call,done,{...end,data:{...end.data,message:{toolCallId:'id',isError:true}}}]]) {
    const p=waitProfile([events]);
    assert.equal(p.jobOutput.blockingLifecycle.matched,0);
    assert.equal(p.jobOutput.blockingLifecycle.unlinked,1);
    assert.equal(p.jobOutput.blockingLifecycle.unlinkedMs,20);
    assert.equal(p.jobOutput.blockingLifecycle.afterSettlementMs,null);
  }
  const p=waitProfile([[]]);
  assert.equal(p.bySession[0].toolUnionMs,null);
  assert.equal(p.jobOutput.blockingLifecycle.unlinkedMs,null);
});


test('shell registration and settlement stay inside each tool span, including background handoff',async()=>{
  const {waitProfile}=await import('../scripts/replay-efficiency.mjs');
  function pair(id,at,after=false){
    const data={turn:1,step:1,callId:id,name:'pwsh'};
    const call={type:'tool/call',time:at,data};
    const end={type:'tool/result',time:at+100,data:{turn:1,step:1,message:{toolCallId:id}}};
    const job={kind:'pwsh',jobId:'PRIVATE_JOB_'+id,toolCall:{callId:id},label:'PRIVATE_LABEL'};
    const reg={type:'job/registered',time:at+5,data:job};
    const done={type:'job/settled',time:at+(after?130:90),data:job};
    return after?[call,reg,end,done]:[call,reg,done,end];
  }
  const a=pair('a',100),b=pair('b',240,true);
  const p=waitProfile([[...a,...b]]);
  assert.deepEqual(p.shellLifecycle,{matched:2,unlinked:0,alreadySettled:0,settledDuringWait:1,settledLater:1,
    beforeRegistrationMs:10,beforeSettlementMs:180,afterSettlementMs:10,unlinkedMs:0});
  assert.deepEqual(p.bySession[0].shellLifecycle,p.shellLifecycle);
  assert.equal(p.byTool.shell.sumMs,200);
  assert.doesNotMatch(JSON.stringify(p),/PRIVATE_|pwsh/);
  const [call,reg,done,end]=a;
  const late={...reg,time:201};
  for(const session of [
    [call,reg,end], [call,reg,{...done,data:{...done.data,kind:'bash'}},end],
    [call,late,done,end], [call,reg,{...done,data:{...done.data,toolCall:{callId:'other'}}},end],
    [call,reg,{...reg,data:{...reg.data,jobId:'another-job'}},done,end],
    [reg,call,done,end], [call,end,reg,done], [call,reg,done,end,{...call,data:{...call.data,turn:2}}]
  ]){
    const result=waitProfile([session]).shellLifecycle;
    assert.equal(result.unlinked,1);
    assert.equal(result.unlinkedMs,100);
    assert.equal(result.beforeRegistrationMs,null);
  }
});


test('only the last inherited cut excludes copied work, normal resume events preserve it',async()=>{
  const {waitProfile}=await import('../scripts/replay-efficiency.mjs');
  const header={type:'session',id:'child',isSeeded:true};
  const cut={type:'session/end-seed',data:{inherited:true}};
  const resume={type:'session/end-seed',data:{}};
  const group=(step,duration)=>[
    {type:'step/start',time:1,data:{step,turn:1}},
    {type:'assistant/message',time:5,data:{step,turn:1,stream:[{type:'text-chunks',time0:4}]}},
    {type:'tool/call',time:6,data:{step,turn:1,name:'read',callId:'a'}},
    {type:'tool/result',time:6+duration,data:{step,turn:1,message:{toolCallId:'a'}}}
  ];
  const parent=[...group(1,30100),resume];
  const child=[header,...parent,cut,...group(2,40),cut,...group(3,10),resume];
  const result=waitProfile([parent,child]);
  assert.equal(result.calls,2);assert.equal(result.toolTime.sumMs,30110);
  assert.equal(result.stepToDelta.starts,2);
  assert.equal(result.bySession[1].toolUnionMs,10);
  assert.equal(result.bySession[1].stepToVisible.count,1);
  assert.equal(waitProfile([[header,...parent,cut]]).calls,0);
  assert.throws(()=>waitProfile([[header,...parent]]));
  assert.throws(()=>waitProfile([[{...header,isSeeded:false},cut]]));
});

test('fork replay, read accounting and cost comparison skip the parent while lookup retains it',async()=>{
  const parent=realpathSync(process.env.AI_TMP_ROOT || tmpdir()),home=mkdtempSync(join(parent,'ai-tmp_smart-fork_'));
  try {
    const dir=join(home,'sessions','p',uuid);
    mkdirSync(dir,{recursive:true});
    const events=[{type:'session',id:uuid,isSeeded:true,version:4}];
    const lines=Array.from({length:32},(_,i)=>({number:i+1,text:'  PRIVATE_PARENT '+i}));
    const body='<path>sample.txt</path>\n<type>file</type>\n<content>\n'+
      lines.map(l=>l.number+': '+l.text).join('\n')+'\n\n(End of file - total 32 lines)\n</content>';
    const push=(type,data)=>events.push({type,data,time:events.length*1000,seq:events.length-1});
    const d={turn:1,step:1};
    push('step/start',d);
    push('assistant/message',{...d,message:{role:'assistant',content:[{type:'text',text:'PRIVATE_PARENT'}]},
      usage:{inputTokens:75,outputTokens:25,totalTokens:100}});
    push('tool/call',{...d,name:'read',callId:'a'});
    push('tool/result',{...d,meta:{lines,offset:1,path:'sample.txt',totalLines:32},
      message:{toolCallId:'a',content:[{type:'text',text:body}]}});
    push('step/end',d);
    push('session/end-seed',{inherited:true});
    const own={turn:2,step:1};
    push('step/start',own);
    push('assistant/message',{...own,message:{role:'assistant',content:[{type:'text',text:'PRIVATE_CHILD'}]},
      usage:{inputTokens:10,outputTokens:10,totalTokens:20}});
    push('step/end',own);
    writeFileSync(join(dir,log),zstdCompressSync(Buffer.from(events.map(x=>JSON.stringify(x)).join('\n')+'\n')));
    const run=(name,args=[],input='')=>{
      const r=spawnSync(process.execPath,[script(name),...args],{encoding:'utf8',windowsHide:true,
        timeout:10000,input,env:{...process.env,DSH_HOME:home}});
      assert.equal(r.status,0,r.stderr);
      assert.doesNotMatch(r.stdout,/PRIVATE_PARENT|PRIVATE_CHILD|sample\.txt/);
      return JSON.parse(r.stdout);
    };
    const key=digest(uuid);
    assert.equal(run('replay-reads').reads,0);
    const timing=run('replay-efficiency',['--wait',key]).profile;
    assert.equal(timing.calls,0);assert.equal(timing.stepToDelta.starts,1);
    const comparison=run('compare-sessions',['--left',key,'--right',key,'--json']);
    assert.equal(comparison.left.steps,1);
    assert.ok(run('trace-context',['--session',key,'--search'],'PRIVATE_PARENT').matched>0);
  } finally {
    assert.equal(dirname(realpathSync(home)),parent);
    rmSync(home,{recursive:true});
  }
});


// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { join,resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { decodeSessionFrames } from '../src/session-codec.js';
import { createOverview } from '../src/overview.js';
import { traceContext } from '../src/lineage.js';
import { planProfile } from '../scripts/profile-plan.mjs';

const plain=(seq,type='user/message',text='sample text')=>({seq,type,data:{turn:1,step:seq,message:{content:[
  {type:'text',text},{type:'reasoning',text:'invisible-value'}]}}});
const fold=(seq,sources,type='summary')=>[{seq,type:'compaction/'+type,data:{shadowedSeqs:sources,
  shadowedRange:{start:sources[0],end:sources.at(-1)},shadowedTokenCount:99,
  summary:[{type:'text',text:'summary-only'}],rawOutput:[{type:'text',text:'hidden'}]}},
  {...plain(seq+1,'user/message','summary-only'),surfaceOp:{op:'replace'}}];
test('recursively follows actual shadowed nodes, including reversed and non-contiguous spans',()=>{
  const events=[plain(0),plain(1,'assistant/message','private-value'),plain(2,'tool/result'),plain(3),
    ...fold(4,[0,2]),...fold(6,[5,3],'prune')];
  const d=traceContext(events,{seq:6});
  assert.equal(d.generations,2);assert.equal(d.originalNodes,3);
  assert.deepEqual(d.results.map(x=>x.seq),[0,2,3]);
  assert.deepEqual(traceContext(events,{seq:7}),d);
  assert.equal(traceContext(events,{query:'invisible-value'}).matched,0);
  assert.equal(traceContext(events,{query:'summary-only'}).matched,1);
  assert.equal(traceContext(events,{query:'private-value'}).matched,1);
  assert.equal(traceContext(events,{seq:6,query:'private-value'}).matched,0);
  assert.equal(traceContext(events,{seq:6,limit:2}).omitted,1);
  assert.doesNotMatch(JSON.stringify(d),/private|sample|invisible|hidden/);
});
test('no inferred ranges on an interrupted replacement or a broken reference',()=>{
  const events=[plain(1),...fold(2,[0])];
  assert.equal(traceContext(events).unpaired,1);
  assert.equal(traceContext([plain(0),fold(1,[0])[0]]).unpaired,1);
  assert.throws(()=>traceContext(events,{seq:2}));
  assert.throws(()=>traceContext([plain(0),plain(0)]));
  assert.throws(()=>traceContext([],{query:'x'.repeat(129)}));
  const frame=zstdCompressSync(Buffer.from('record'.repeat(1000)));
  assert.throws(()=>decodeSessionFrames(frame,5000));
  assert.throws(()=>decodeSessionFrames(Buffer.concat([frame,frame]),6500));
});
test('bounded native compaction facts and tool timings exclude unknown names and duplicate prune records',()=>{
  const v=createOverview(),k='a0a0a0a0a0a0';
  for(let i=0;i<14;i++)for(let j=0;j<2;j++)v.observe({record_type:'native-compaction',status:'prune',session_hash:k,
    event_seq:i,source_count:i+1,shadowed_tokens_estimated:100,summary_tokens:null});
  for(const [i,name] of ['job_output','bash','grep','web_search','private-tool-name'].entries()){
    v.event(k,{type:'tool/call',time:10,data:{callId:'x',turn:1,step:i,name}});
    v.event(k,{type:'tool/result',time:110+i,data:{turn:1,step:i,message:{toolCallId:'x'}}});
  }
  const s=v.snapshot().selected;
  assert.equal(s.sources.length,12);assert.equal(s.sources[0].seq,13);
  assert.equal(s.compactions.pruned,14);assert.equal(s.byTool.job.p90Ms,100);
  assert.equal(s.byTool.source.medianMs,102);assert.equal(s.byTool.other.count,1);
  assert.doesNotMatch(JSON.stringify(s),/private-tool/);
});
const profile=resolve('fixture/profiles/desktop'),root=resolve('fixture/local-plugins/dsh-smart-context');
const path=root.replaceAll('\\','/');
const pkg={dependencies:{'dsh-smart-context':'link:'+path,'dsh-wire-telemetry':'1','billion-context':'1','dsh-context':'1',
  'dsh-context-addon':'2'},dsh:{profile:{bundles:['base','dsh-context','dsh-wire-telemetry','dsh-smart-context','dsh-context-addon','other']}}};
const entries=Object.entries(pkg.dependencies).map(([n,v])=>'      '+n+':\n        specifier: '+v+'\n        version: '+
  (n==='dsh-smart-context'?'link:../../local-plugins/dsh-smart-context':v)).join('\n');
const lock="lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n"+entries+
  "\n\npackages:\n\n  dsh-context@1:\n    other: true\n\n  billion-context@1: {}\n\nsnapshots:\n\n  dsh-context@1: {}\n";
const input={manifest:JSON.stringify(pkg),lock,profile,root};
test('upgrade from 0.3 keeps the existing link and unrelated bundles, with a repeatable v9 plan',()=>{
  const plan=planProfile({...input,lock:lock.replaceAll('\n','\r\n')});
  assert.deepEqual(planProfile({...input,...plan}),plan);
  assert.deepEqual(JSON.parse(plan.manifest).dsh.profile.bundles,['base','dsh-smart-context','dsh-context-addon','other']);
  assert.deepEqual(Object.keys(JSON.parse(plan.manifest).dependencies),['dsh-smart-context','dsh-context-addon']);
  assert.doesNotMatch(plan.lock,/billion-context|dsh-context@|dsh-wire-telemetry/);
  assert.match(plan.lock,/dsh-context-addon:\r\n/);
  const transitive=planProfile({...input,lock:lock+'  consumer@1:\n    dependencies:\n      dsh-context: 1\n'});
  assert.match(transitive.lock,/dsh-context@1/);
});
test('foreign link, multi-importer, ambiguous dependency and unsupported lock format are refused',()=>{
  for(const sample of [lock.replace('version: link:../../','version: link:../'),lock.replace('  .:','  .:\n  .:'),
    lock.replace('packages:', '  another:\n    dependencies:\npackages:'),lock.replace('9.0','7.0'),
    lock.replace('      dsh-context:', '      dsh-context: 1')])assert.throws(()=>planProfile({...input,lock:sample}));
  assert.throws(()=>planProfile({...input,root:join(root,'foreign')}));
});

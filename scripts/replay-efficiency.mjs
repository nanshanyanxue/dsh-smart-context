// SPDX-License-Identifier: MIT
import { counters,matchesUsage } from '../src/usage.js';
import { pathToFileURL } from 'node:url';
// Offline only. Session content stays in memory. Replay the extra V0.3
// decisions over already-rendered V0.2 results; never execute a recorded call.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sessionFiles, sessionLog, selectSession, ownEvents } from './session-input.mjs';
import { projectRead } from './replay-reads.mjs';
import { createEfficiency } from '../src/efficiency.js';
import { sessionHash } from '../src/runtime.js';
import {stepProfile} from './step-profile.mjs';
import { measureEfficiency, timingStats as stats, toolGroup, createStepTimes, jobRead } from '../src/efficiency-stats.js';

const home = process.env.DSH_HOME ?? path.join(os.homedir(),'.dsh');
const count = s => Array.from(s).length;
const parse = raw => raw.toString().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
const timestamp = t => typeof t === 'number' ? t : Date.parse(t);
const inside = (r,s) => timestamp(r.ts) >= s.start && timestamp(r.ts) <= s.end;
function loadTelemetry(phaseProof=false) {
  const base = path.join(home,'telemetry'), rows = [];
  if (!fs.lstatSync(base).isDirectory()) throw Error('telemetry directory');
  for (const item of fs.readdirSync(base,{withFileTypes:true})) {
    if(!item.isFile() || item.isSymbolicLink()) continue;
    const name=item.name;
    if (!/^smart-context-\d{8}\.jsonl$/.test(name)) continue;
    for (const row of parse(fs.readFileSync(path.join(base,name)))) {
      // Keep only the fields needed for attribution and replay, never a body.
      if (!row.session_hash || !['tool-output','request','native-measurement','efficiency-advice'].includes(row.record_type)) continue;
      const {prefix_proof, ...minimal} = row;
      if (phaseProof && prefix_proof) {
        const {pureAppend,oldPrefixByteIdentical,stableByteIdentical,oldMessagesByteIdentical,previousMessageCount}=prefix_proof;
        minimal.prefix_proof={pureAppend,oldPrefixByteIdentical,stableByteIdentical,oldMessagesByteIdentical,previousMessageCount};
      }
      rows.push(minimal);
    }
  }
  return rows;
}

function jobValue(text, jobs) {
  const value = [];
  for (const line of text.split(/\n(?=[\w-]+ \[[\w-]+\] [\w-]+ — )/)) {
    const found = /^([\w-]+) \[([\w-]+)\] ([\w-]+) — ([\s\S]*)$/.exec(line);
    if (!found) return;
    const [,id,kind,status,label] = found, job = jobs.get(id);
    if (job?.kind !== kind || job.label !== label) return;
    value.push({id,kind,status,label,detail:job.status===status ? job.detail : undefined});
  }
  return value;
}

async function replay(file, records, visit, groupReads) {
  const events = ownEvents(parse(sessionLog(file)));
  const headers = events.filter(r=>r.type === 'session');
  if (headers.length !== 1 || !headers[0].id) throw Error('session');
  const session = {id:headers[0].id}, key = sessionHash(session.id), agent = { session };
  const rows = records.filter(r=>r.session_hash === key && r.plugin_version === '0.2.0');
  if (!rows.length) throw Error('expected V0.2 sample');
  const requests = rows.filter(r=>r.record_type === 'request' && r.validated_user_usage === true);
  const outputs = rows.filter(r=>r.record_type === 'tool-output');
  const flow = createEfficiency(), calls = new Map(), jobs = new Map(), jobIds = new Map(), byType = {}, hints = {};
  const gaps = [], steps = [], tools = [], totals = { toolOutputs:0, toolChars:0, removedChars:0, adviceChars:0, verifiedLowReasoningSteps:0, reasoningSamples:0 };
  let step, config, latest, prior, currentDelta = 0, sumDelta = 0, stepAdvice = 0;
  const ends = new Map(events.filter(r => r.type === 'step/end').map(r => [[r.data.turn,r.data.step].join('/'), timestamp(r.time)]));
  for (const event of events) {
    const {data:d,type} = event;
    if (event.surfaceOp?.op==='replace') continue;
    if (type === 'request/header') config = d.header.config;
    if (type === 'job/registered' || type === 'job/settled') {
      jobs.set(d.jobId,d);
      if (d.toolCall) jobIds.set(d.toolCall.callId,d.jobId);
    }
    if (type === 'tool/call') calls.set(d.callId,d);
    if (type === 'step/start') {
      step = { turn:d.turn, step:d.step, start:timestamp(event.time), end:ends.get([d.turn,d.step].join('/')), messages:[] };
      stepAdvice = 0;
    }
    if (type === 'user/message' && step) step.messages.push({source:{kind:d.source?.kind}});
    if (type === 'assistant/message' && step) {
      const reason = flow.begin({ agent,turn:d.turn,step:d.step,modelSelection:config,messages:step.messages }, () => latest);
      if (reason) {
        const decision = { kind:'enter',messages:step.messages };
        const changed = flow.advise(session,decision,reason);
        if (changed !== decision) {
          hints[reason] = (hints[reason] ?? 0) + 1;
          stepAdvice = count(changed.messages.at(-1).content[0].text);
          totals.adviceChars += stepAdvice;
          if (visit) await visit({before:'',after:changed.messages.at(-1).content[0].text,kind:'advice'});
        }
      }
      const u = d.usage, matches = requests.filter(r=>inside(r,step) && matchesUsage(u,r.raw_usage));
      latest = matches.length === 1 ? matches[0] : undefined;
      step.wire = latest ? timestamp(latest.ts) : undefined;
      if (step.wire !== undefined) {
        if (prior?.turn === d.turn && prior.step + 1 === d.step && prior.tool && prior.tool <= step.wire) gaps.push(step.wire-prior.tool);
        const n = counters(latest.raw_usage).reasoning;
        if (Number.isSafeInteger(n)) { totals.reasoningSamples++; if(n<=1) totals.verifiedLowReasoningSteps++; }
      }
      if (Number.isFinite(step.end)) steps.push(step);
      prior = step;
      currentDelta -= stepAdvice;
      sumDelta += currentDelta;
    }
    if (type.startsWith('compaction/')) currentDelta = 0;
    if (type === 'tool/result' && step) {
      const c = calls.get(d.message.toolCallId), text = d.message.content?.filter(b => b.type === 'text').map(b=>b.text).join('') ?? '';
      const length = count(text), choices = outputs.filter(r=>inside(r,step) && !tools.includes(r) && r.returned_chars === length);
      const row = choices.length === 1 ? choices[0] : undefined;
      if (row) {
        tools.push(row);
        step.tool = Math.max(step.tool ?? 0,timestamp(row.ts));
      }
      totals.toolOutputs++; totals.toolChars += length;
      let args;
      try { args = JSON.parse(c.arguments); } catch { args = {}; }
      const exec = {agent,name:c?.name,arguments:args,callId:c?.callId};
      const job = jobs.get(jobIds.get(c?.callId));
      // The native trace stores rendered results. Infer foreground success
      // only from the matching already-settled job and no background flag.
      const fg = job?.status === 'completed' && job.detail === 'exit code: 0' && !args.run_in_background;
      const result = { content:d.message.content,isError:d.message.isError,
        value:c?.name === 'job_list' ? jobValue(text,jobs) :
          fg ? {kind:'foreground',exitCode:0,signal:null,aborted:false,timedOut:false,stdout:{text}} : undefined };
      // Match the live decision order: an already grouped read is not an unchanged
      // probe for reasoning advice. Never assume a transformation without attribution.
      const masked=row?.changed===true && ['redacted','ambiguous_secret'].includes(row.status) && row.redactions>0;
      const packed=groupReads && c?.name==='read' && (masked || (row?.changed===false && row.status==='small'))
        ? await projectRead({...result,value:d.meta},{recoverMask:masked}) : undefined;
      const projected = flow.project(exec, result, packed ?? {result,changed:row?.changed ?? true,meta:{reason:row?.status}}) ?? packed;
      if (visit) await visit({before:packed?.visible ?? text,after:row && projected ? projected.result.content[0].text : text,
        kind:row && projected ? projected.meta.reason : 'same'});
      if (projected && row) {
        const saving = length - projected.meta.returnedChars;
        const group = byType[projected.meta.reason] ??= {count:0,removedChars:0};
        group.count++; group.removedChars += saving; totals.removedChars += saving;
        currentDelta += saving;
        flow.event(session, {type,data:{...d,message:{ ...d.message,content:projected.result.content }}});
        continue;
      }
    }
    flow.event(session,event);
    if (type === 'step/end') step = undefined;
    if (type === 'turn/end') prior = undefined;
  }
  if (!steps.length) throw Error('no complete historical steps');
  return {sessionHash:key,steps:steps.length,matchedTools:tools.length, ...totals, byType,hints,
    netTextChars:totals.removedChars-totals.adviceChars, repeatedTextCharsOnUnchangedHistory:sumDelta,
    postToolToWire:stats(gaps)};
}

// A settlement timestamp only bounds the waiting interval. It cannot tell
// how much work was CPU, network, queueing or an intentional wait.
function taskBreakdown(shell=false) {
  const totals={matched:0,unlinked:0,alreadySettled:0,settledDuringWait:0,settledLater:0,
    ...(shell?{beforeRegistrationMs:0}:{}),beforeSettlementMs:0,afterSettlementMs:0,unlinkedMs:0};
  return {
    add({start,end},part) {
      if(!part) {totals.unlinked++;totals.unlinkedMs+=end-start;return;}
      totals.matched++;
      totals[part.status]++;
      const ready=shell?part.registered:start;
      if(shell)totals.beforeRegistrationMs+=ready-start;
      totals.beforeSettlementMs+=part.split-ready;
      totals.afterSettlementMs+=end-part.split;
    },
    summary:()=>({...totals,
      ...(shell&&!totals.matched?{beforeRegistrationMs:null}:{}),
      beforeSettlementMs:totals.matched?totals.beforeSettlementMs:null,
      afterSettlementMs:totals.matched?totals.afterSettlementMs:null,
      unlinkedMs:totals.matched+totals.unlinked?totals.unlinkedMs:null})
  };
}
function settlementPart(slot,job) {
  if(slot.failed || !job || job.invalid || !job.created || !job.settled)return;
  const {created,settled}=job;
  if(!Number.isSafeInteger(created.time) || !Number.isSafeInteger(settled.time) ||
     created.time<0 || created.order>=settled.order || created.time>settled.time ||
     created.kind!==settled.kind || created.call!==settled.call || created.started!==settled.started)return;
  const shell=slot.group==='shell';
  if(shell) {
    if(created.kind!==slot.name || created.call!==slot.id ||
       created.order<=slot.called || created.order>=slot.finished ||
       created.time<slot.start || created.time>slot.end)return;
  } else if(created.order>=slot.called || created.time>slot.start)return;
  if(settled.order<slot.called)
    return settled.time<=slot.start ? {status:'alreadySettled',split:slot.start} : undefined;
  if(settled.order>slot.finished)
    return settled.time>=slot.end ? {status:'settledLater',split:slot.end,registered:created.time} : undefined;
  if(slot.start<=settled.time && settled.time<=slot.end)
    return {status:'settledDuringWait',split:settled.time,registered:created.time};
}

// Tool call to committed result. A concurrent group may finish together.
// Job IDs are local to this pass over one session and never leave it.
export function waitProfile(sessions) {
  const groups={job:[],shell:[],source:[],web:[],other:[]},jobs=[],durations=[],bySession=[];
  const timing=createStepTimes(),blocking=[],nonblocking=[],lifecycle=taskBreakdown(),shellLife=taskBreakdown(true);
  let calls=0,results=0,unionMs=0;
  for(const log of sessions) {
    const events=ownEvents(log);
    const deltas=timing.collect(events);
    const keys=new Map(),tasks=new Map(),spans=[],waits=[],shell=[],local=taskBreakdown();
    const origins=new Map(),seen=new Set(),reused=new Set(),commands=taskBreakdown(true);
    let order=0;
    for(const e of events) {
      order++;
      if(e.surfaceOp?.op==='replace')continue;
      const d=e.data;
      if(e.type==='job/registered'||e.type==='job/settled'){
        const id=d?.jobId;
        if(typeof id!=='string' || !id || id.length>8192)continue;
        const job=tasks.get(id)??{},field=e.type==='job/registered'?'created':'settled';
        if(job[field])job.invalid=true;
        const call=d.toolCall?.callId;
        job[field]={order,time:timestamp(e.time),kind:d.kind,call,started:d.startedAt};
        if(field==='created' && typeof call==='string' && call)
          origins.set(call,origins.has(call)?null:job);
        tasks.set(id,job);
        continue;
      }
      if(e.type!=='tool/call'&&e.type!=='tool/result')continue;
      const call=e.type==='tool/call', id=call?d?.callId:d?.message?.toolCallId;
      if(call)calls++;else results++;
      if(typeof id!=='string'||!id || !Number.isSafeInteger(d.turn)||!Number.isSafeInteger(d.step))continue;
      const key=JSON.stringify([d.turn,d.step,id]);
      const slot=keys.get(key)??{};
      if(call){
        if(slot.called || slot.finished)slot.ambiguous=true;
        if(seen.has(id))reused.add(id);
        seen.add(id);
        slot.called=order;
        slot.group=toolGroup(d.name);
        if(slot.group==='shell'){slot.name=d.name;slot.id=id;}
        slot.output=d.name==='job_output';
        if(slot.output)slot.read=jobRead(d);
        slot.start=timestamp(e.time);
      } else {
        if(slot.finished || !slot.called)slot.ambiguous=true;
        slot.finished=order;
        slot.failed=d.message?.isError===true;
        slot.end=timestamp(e.time);
      }
      keys.set(key,slot);
    }
    for (const slot of keys.values()) {
      const {start,end,group,output,read,ambiguous}=slot;
      if(ambiguous||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start)continue;
      const dt=end-start;
      durations.push(dt);
      groups[group].push(dt);
      if(group==='shell'){
        shell.push(dt);
        const part=reused.has(slot.id)?undefined:settlementPart(slot,origins.get(slot.id));
        shellLife.add(slot,part);commands.add(slot,part);
      }
      if(output){
        jobs.push(dt);
        if(read?.wait===true){
          blocking.push(dt);waits.push(dt);
          const part=settlementPart(slot,tasks.get(read.id));
          lifecycle.add(slot,part);local.add(slot,part);
        } else if(read?.wait===false) nonblocking.push(dt);
      }
      spans.push([start,end]);
    }
    let until=-Infinity,covered=0;
    for(const [start,end] of spans.sort((a,b)=>a[0]-b[0])) {
      covered+=Math.max(0,end-Math.max(until,start));
      until=Math.max(until,end);
    }
    unionMs+=covered;
    bySession.push({selection:bySession.length+1,matchedTools:spans.length,toolUnionMs:spans.length?covered:null,
      ...deltas,shell:stats(shell),shellLifecycle:commands.summary(),blocking:stats(waits),blockingLifecycle:local.summary()});
  }
  return {sessionCount:bySession.length,calls,results,unmatchedCalls:calls-durations.length,unmatchedResults:results-durations.length,
    toolTime:stats(durations),toolUnionMs:durations.length?unionMs:null,
    byTool:Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,stats(v)])),
    stepToDelta:timing.summary(),shellLifecycle:shellLife.summary(),
    jobOutput:{...stats(jobs),over10s:jobs.filter(n=>n>10000).length,
      blocking:stats(blocking),nonblocking:stats(nonblocking),unknown:jobs.length-blocking.length-nonblocking.length,
      blockingLifecycle:lifecycle.summary()},bySession};
}
function selectedFiles(ids) {
  if(!Array.isArray(ids)||!ids.length)throw Error('empty selection');
  const names=sessionFiles(home);
  const selected=ids.map(id=>selectSession(names,id));
  if(new Set(selected.map(x=>x.file)).size!==selected.length)throw Error('duplicate');
  return selected;
}
function* sessionEvents(ids) {
  for(const {file,id} of selectedFiles(ids)) {
    const events=parse(sessionLog(file));
    if(events[0]?.type!=='session'||events[0].id!==id||events.slice(1).some(x=>x.type==='session'))throw Error('header');
    yield events;
  }
}

// Optional in-process consumer for controlled offline token measurement.
// Never print input messages, feed tool text to a shell or evaluate a command.
export async function replayFixedSeries(ids,visit,{groupReads=false}={}) {
  const files=selectedFiles(ids).map(x=>x.file);
  const records=loadTelemetry(),samples=[];
  for(const [index,file] of files.entries()) {
    samples.push(await replay(file,records,visit ? row=>visit(index,row) : undefined,groupReads));
  }
  return samples;
}
if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)) try {
  const ids = process.argv.slice(2);
  if (ids[0]==='--phases') {
    const records=loadTelemetry(true);
    const samples=Array.from(sessionEvents(ids.slice(1)),events=>stepProfile(events,records,sessionHash(events[0].id)));
    console.log(JSON.stringify({scope:'Native + Smart usage matches. Milliseconds, not model-only timing. Adjacent same-file offset pairs are candidates, not confirmed dependencies or savings.',samples},null,2));
  } else if (ids[0]==='--wait') {
    const profile=waitProfile(sessionEvents(ids.slice(1)));
    console.log(JSON.stringify({scope:'Tool call to result submission in ms. Inherited fork prefixes excluded. Union removes overlap within each session only. jobOutput is a subset of job. bySession follows selection order. Shell and blocking read intervals use unique session-local job events. Shell beforeSettlementMs excludes beforeRegistrationMs. stepToDelta starts at step/start including preparation and earlier retries. Run timestamps can include empty deltas. No inference or savings estimate.',profile},null,2));
  } else if (ids[0]==='--measure') {
    const hashes=ids.slice(1);
    if (hashes.some(x=>!/^[a-f0-9]{12}$/.test(x))) throw Error('hash');
    const samples=measureEfficiency(loadTelemetry(),hashes);
    if (hashes.some(h=>!samples.some(s=>s.sessionHash===h))) throw Error('not found');
    console.log(JSON.stringify({scope:'Smart schema 2 only. Exact usage and adjacent steps. Times include network and host waits. No cost or causality estimate.',samples},null,2));
  } else {
    const samples=await replayFixedSeries(ids);
    console.log(JSON.stringify({scope:'V0.2 observed steps, unchanged tool sequence; character counts exclude message framing. No inference, billing or quality claim.',samples},null,2));
  }
} catch {
  console.error('REPLAY_FAILED: use --measure [12-hex session hashes], --phases session(s), --wait session(s), or V0.2 session hashes / unique prefixes of 8+ hex characters. Check the local files.');
  process.exitCode=1;
}

// SPDX-License-Identifier: MIT
// Aggregate the plugin's own numeric events only. Do not join the independent
// Wire mirror, attribute a shared retry, or turn elapsed intervals into savings.
import { counters,matchesUsage,consistentUsage } from './usage.js';
const number = n => Number.isSafeInteger(n) && n >= 0;
const time = x => typeof x === 'number' ? x : Date.parse(x);
const sum = xs => xs.reduce((n,x)=>n+x,0);
export function timingStats(list) {
  const a = list.slice().sort((x,y)=>x-y), n = a.length;
  return n ? {count:n,sumMs:sum(a),medianMs:(a[Math.floor((n-1)/2)]+a[Math.floor(n/2)])/2,
    p90Ms:a[Math.ceil(n*0.9)-1]} : {count:0,sumMs:null,medianMs:null,p90Ms:null};
}

// Use the committed run types and timestamps only. A reasoning run is
// distinct from the first text/tool delta. Do not inspect texts or arguments.
export function streamTimes(data,start,end=Infinity) {
  if (data?.interrupted || !Array.isArray(data?.stream) || !number(start)) return null;
  const times={reasoning:null,text:null,tool:null,visible:null};
  let prior=start;
  for (const r of data.stream) {
    const kind=r?.type==='reasoning-chunks'?'reasoning':r?.type==='text-chunks'?'text':
      r?.type==='tool-call-chunks'?'tool':null;
    if (!kind) continue;
    if (!number(r.time0) || r.time0<prior || r.time0>end) return null;
    prior=r.time0;
    const elapsed=r.time0-start;
    times[kind]??=elapsed;
    if(kind!=='reasoning')times.visible??=elapsed;
  }
  return times.reasoning===null && times.visible===null ? null : times;
}

// Older logs have no transient frame start. Keep step-to-delta separate
// from live attempt timing, and flag steps that include earlier retries.
export function createStepTimes() {
  const samples={reasoning:[],text:[],tool:[],visible:[],reasoningToVisible:[],stepToMessage:[]};
  let starts=0,attempts=0,retried=0,unmatched=0;
  function collect(events) {
    const steps=new Map(),v=samples.visible.length,r=samples.reasoningToVisible.length;
    for(const e of events) {
      if(e.surfaceOp?.op==='replace' || !['step/start','assistant/attempt','assistant/message'].includes(e.type)) continue;
      const {turn,step}=e.data ?? {};
      if(!number(turn)||!number(step))continue;
      const key=turn+'/'+step;
      const item=steps.get(key) ?? {attempts:0};
      if(e.type==='step/start') {
        starts++;
        if(item.start!==undefined || item.message)item.invalid=true;
        item.start=time(e.time);
      } else if(e.type==='assistant/attempt') {
        item.attempts++;attempts++;
      } else {
        if(item.message || !number(item.start))item.invalid=true;
        item.message=e.data;
        item.end=time(e.time);
      }
      steps.set(key,item);
    }
    for(const {invalid,start,end,message,attempts:n} of steps.values()){
      if (invalid || !message || !number(end) || end<start || message.interrupted) {unmatched++;continue;}
      const stream=streamTimes(message,start,end);
      if(!stream){unmatched++;continue;}
      if(n)retried++;
      samples.stepToMessage.push(end-start);
      for(const key of ['reasoning','text','tool','visible'])if (number(stream[key]))samples[key].push(stream[key]);
      if(number(stream.reasoning) && number(stream.visible) && stream.reasoning<=stream.visible)
        samples.reasoningToVisible.push(stream.visible-stream.reasoning);
    }
    return {stepToVisible:timingStats(samples.visible.slice(v)),
      reasoningToVisible:timingStats(samples.reasoningToVisible.slice(r))};
  }
  return {collect,summary:()=>({starts,attempts,retried,unmatched,
    ...Object.fromEntries(Object.entries(samples).map(([k,list])=>[k,timingStats(list)]))})};
}

export function jobRead(call) {
  if(call?.name!=='job_output' || typeof call.arguments!=='string' || call.arguments.length>8192) return;
  try {
    const args=JSON.parse(call.arguments);
    if(typeof args?.job_id==='string' && args.job_id && (args.wait===undefined || typeof args.wait==='boolean'))
      return {id:args.job_id,wait:args.wait===true};
  } catch {}
}

export const jobWait=call=>jobRead(call)?.wait;

export const toolGroup=name=>{
  if (name==='job_output'||name==='job_list')return 'job';
  if (name==='pwsh'||name==='bash')return 'shell';
  if (['read','grep','glob','file_search'].includes(name))return 'source';
  if (name==='web_fetch'||name==='web_search')return 'web';
  return 'other';
};

function exact(event,request) {
  const u = event.usage, r = request?.raw_usage;
  if (request && Object.hasOwn(request,'attempt_bound') &&
      (!request.attempt_bound || request.session_source!=='als' || request.attempt!==1 ||
       request.turn!==event.turn || request.step!==event.step || event.interrupted ||
       !consistentUsage(u,r))) return false;
  return Boolean(request?.validated_user_usage === true && request.req_id && u && r &&
    matchesUsage(u,r));
}

function measureGroup(events,onMatch) {
  const rows = events.slice().sort((a,b)=>time(a.ts)-time(b.ts));
  const requestTimes=[],toolTimes=[],gapTimes=[],reasoning=[],completion=[],prepare=[],forward=[];
  const usageTotals={prompts:0,promptTokens:0,withCache:0,cacheRead:0,uncached:0,outputs:0,outputTokens:0};
  const stream={reasoning:[],text:[],tool:[],visible:[]};
  const hints={reasoning:0,source:0},outputs={same_transition:0,completed_job_labels:0,focused_matches:0,line_groups:0};
  const tools={observed:0,measured:0,originalChars:0,returnedChars:0,pressureLimited:0};
  let nativeSteps=0, previous, pending=[], lastTool, dropped=0, focusedLines=0;
  const seen = new Set();
  for (const row of rows) {
    const at=time(row.ts);
    if (number(row.sink_dropped)) dropped+=row.sink_dropped;
    if (row.record_type==='request' && row.purpose==='user') {
      if (!row.req_id || !seen.has(row.req_id)) pending.push(row);
      if (row.req_id) seen.add(row.req_id);
    } else if (row.record_type==='tool-output') {
      lastTool=at;
      tools.observed++;
      if (number(row.original_chars) && number(row.returned_chars)) {
        tools.measured++;
        tools.originalChars+=row.original_chars;
        tools.returnedChars+=row.returned_chars;
      }
      if (row.pressure_limited===true) tools.pressureLimited++;
      if (row.changed && Object.hasOwn(outputs,row.status)) outputs[row.status]++;
      if (row.status==='focused_matches' && number(row.focused_lines)) focusedLines+=row.focused_lines;
    } else if (row.record_type==='efficiency-advice' && Object.hasOwn(hints,row.reason)) {
      hints[row.reason]++;
    } else if (row.record_type==='native-measurement' && row.role==='assistant') {
      nativeSteps++;
      if (!row.interrupted) for (const key of Object.keys(stream))
        if(number(row.stream_ms?.[key]))stream[key].push(row.stream_ms[key]);
      // An ambiguous, failed or retried interval is not evidence for a single
      // model call. A gap also needs the previous adjacent step in this turn.
      if (pending.length===1 && exact(row,pending[0])) {
        const request=pending[0], wireAt=time(request.ts), usage=request.raw_usage;
        requestTimes.push(at-wireAt);
        const {reasoning:n,completion:output,prompt,cached}=counters(usage);
        if(number(prompt)){
          usageTotals.prompts++;usageTotals.promptTokens+=prompt;
          if(number(cached)){
            usageTotals.withCache++;usageTotals.cacheRead+=cached;usageTotals.uncached+=prompt-cached;
          }
        }
        if(number(output)){usageTotals.outputs++;usageTotals.outputTokens+=output;}
        const prep=request.stream_to_request_ms,hop=request.loopback_to_request_ms;
        if(request.attempt_bound && Number.isFinite(prep) && prep>=0){
          prepare.push(prep);
          if(Number.isFinite(hop) && hop>=0 && hop<=prep)forward.push(hop);
        }
        onMatch?.(row,request);
        if (number(n) && n<=output) {
          reasoning.push(n); completion.push(output);
        }
        if (previous && number(row.turn) && number(row.step) && previous.turn===row.turn &&
            number(previous.step) && previous.step+1===row.step &&
            lastTool>=time(previous.ts) && lastTool<=wireAt) {
          toolTimes.push(lastTool-time(previous.ts)); gapTimes.push(wireAt-lastTool);
        }
      }
      pending=[];previous=row;lastTool=undefined;
    }
  }
  const total = sum(completion);
  if(!usageTotals.prompts)usageTotals.promptTokens=null;
  if(!usageTotals.withCache)usageTotals.cacheRead=usageTotals.uncached=null;
  if(!usageTotals.outputs)usageTotals.outputTokens=null;
  return {sessionHash:rows[0].session_hash,pluginVersion:rows[0].plugin_version,nativeSteps,
    matchedSteps:requestTimes.length,unmatchedSteps:nativeSteps-requestTimes.length,
    pendingRequests:pending.length,reportedDroppedEvents:dropped,
    reasoningSamples:reasoning.length,zeroOrOneReasoningSteps:reasoning.filter(n=>n<=1).length,
    observedReasoningTokens:reasoning.length?sum(reasoning):null,pairedCompletionTokens:reasoning.length?total:null,
    observedReasoningShare:total>0?sum(reasoning)/total:null,
    attemptToDelta:Object.fromEntries(Object.entries(stream).map(([k,list])=>[k,timingStats(list)])),
    usageTotals,streamToRequest:timingStats(prepare),workBuddyToRequest:timingStats(forward),
    wireToAssistant:timingStats(requestTimes),assistantToLastTool:timingStats(toolTimes),
    lastToolToNextWire:timingStats(gapTimes),hints,outputs,focusedLines,
    tools:{...tools,deltaChars:tools.measured?tools.originalChars-tools.returnedChars:null}};
}

export function measureEfficiency(records,hashes=[],onMatch) {
  const groups=new Map();
  for (const row of records) {
    if (!/^[a-f0-9]{12}$/.test(row?.session_hash) || !/^\d+\.\d+\.\d+$/.test(row.plugin_version) ||
        row.schema!==2 || !Number.isFinite(time(row.ts)) ||
        (hashes.length && !hashes.includes(row.session_hash))) continue;
    const id=row.session_hash+'/'+row.plugin_version;
    const bucket=groups.get(id)??{last:-Infinity,rows:[]};
    bucket.rows.push(row);bucket.last=Math.max(bucket.last,time(row.ts));groups.set(id,bucket);
  }
  return [...groups.values()].sort((a,b)=>b.last-a.last)
    .filter(x=>x.rows.some(r=>r.record_type==='native-measurement' && r.role==='assistant'))
    .slice(0,hashes.length?undefined:10).map(x=>measureGroup(x.rows,onMatch));
}

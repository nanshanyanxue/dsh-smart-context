// SPDX-License-Identifier: MIT
// A bounded, numeric-only live view. No session log scans or network calls.
// Host counters determine context pressure. Verified wire rows alone determine
// billed request observations; a native measurement is not a second request.
import { createHash } from 'node:crypto';
import { textLength } from './spill.js';
import { counters } from './usage.js';
import { timingStats, toolGroup,jobWait } from './efficiency-stats.js';

const good = x => Number.isSafeInteger(x) && x >= 0;
const elapsed = n => Number.isFinite(n) && n >= 0;
const stamp = x => typeof x === 'number' ? x : Date.parse(x);
const remember = (store,key,value,limit) => {
  store.delete(key); store.set(key,value);
  while (store.size > limit) store.delete(store.keys().next().value);
};
const push = (list,n) => { if (elapsed(n)) { list.push(n); if (list.length > 128) list.shift(); } };
const categories = ['repeat','append','history','tools','system','model','envelope','separators'];
const dispatches=['eligible','native_search','other_policy','nested','disabled','compacting','tool_error','shell_status','stale','fallback'];
const statuses=['small','ineligible','redact_only','redacted','ambiguous_secret','aborted','sensitive_dump',
  'cross_block_sensitive','compacted','spill_failed','redaction_failed','line_groups','same_transition',
  'completed_job_labels','focused_matches','superseded','host_output'];
const costs = () => ({observed:0,known:0,requests:0});
function newState(key) {
  return { key, at:0, capacity:null, used:null, nativeSteps:0, requests:0, unknown:0, failed:0,
    confirmed:0, inferred:0, unmeasured:0, measuredInputs:0, prompt:0, cached:0, cacheSamples:0, cachePrompt:0,
    completion:0, pairedCompletion:0, reasoning:0, reasoningSamples:0, shortReasoning:0,
    tools:0, projected:0, before:0, after:0, spilled:0, reduced:0, touched:0,
    redactions:0, hints:0, batchHints:0, pressureLimited:0, capped:0,
    breakdown:{user:costs(),compaction:costs(),title:costs(),other:costs()},
    shape:Object.fromEntries(categories.map(k=>[k,0])),comparisons:0,gaps:0,attempts:0,
    cacheChange:null,inputShape:null,cacheChanges:[],decisions:[],superseded:0,
    readDigests:new Map(),repeatedReads:0,repeatedReadChars:0,readMatches:[],
    dispatch:Object.fromEntries(dispatches.map(k=>[k,0])),
    stream:{reasoning:[],text:[],tool:[],visible:[]},jobWaits:{blocking:[],nonblocking:[]},
    compactions:{ starts:0, summaries:0, failures:0, pruned:0, running:false },
    sources:[], byTool:{job:[],shell:[],source:[],web:[],other:[]}, samples:[], ttft:[], wireTime:[], toolTime:[], gapTime:[],
    beforeSend:[],forward:[],
    seen:new Map(), compactIds:new Map(), pending:new Map(), lastTool:null, step:null, live:null };
}
function wire(s,r) {
  if (typeof r.req_id !== 'string' || !r.req_id) return;
  const id = r.req_id+'/'+(r.attempt ?? 1);
  if (s.seen.has(id)) return;
  remember(s.seen,id,true,2048);
  s.requests++;
  const purpose = Object.hasOwn(s.breakdown,r.purpose) ? r.purpose : 'other';
  const bucket = s.breakdown[purpose];
  bucket.requests++;
  if (purpose==='user' && r.comparison_gap) s.gaps++;
  if (r.http_status >= 400 || r.observation === 'error') s.failed++;
  if (r.usage_final_wire_verified !== true || r.final_wire_verified !== true || !r.raw_usage) {
    s.unknown++; return;
  }
  const u = counters(r.raw_usage);
  if (!u.valid) { s.unknown++; return; }
  if (Number.isFinite(u.credit)) { bucket.known++; bucket.observed+=u.credit; }
  if (purpose !== 'user' || !r.validated_user_usage) return;
  if (r.session_source==='als') s.confirmed++;
  else s.inferred++;
  if (good(u.prompt)) {
    s.measuredInputs++;
    s.prompt += u.prompt;
    if (good(u.cached)) { s.cacheSamples++; s.cached+=u.cached; s.cachePrompt+=u.prompt; }
  }
  if (good(u.completion)) {
    s.completion+=u.completion;
    if (good(u.reasoning) && u.reasoning <= u.completion) {
      s.reasoning+=u.reasoning; s.reasoningSamples++;
      if (u.reasoning <= 1) s.shortReasoning++;
      s.pairedCompletion+=u.completion;
    }
  }
  if (r.attempt_bound===true) {
    s.attempts++;
    if (r.session_source==='als' && elapsed(r.stream_to_request_ms)) {
      push(s.beforeSend,r.stream_to_request_ms);
      if (r.loopback_to_request_ms<=r.stream_to_request_ms) push(s.forward,r.loopback_to_request_ms);
    }
  }
  const proof=r.prefix_proof;
  const changes=categories.filter(k=>Array.isArray(proof?.changes) ? proof.changes.includes(k) : proof?.change===k);
  if (changes.length) {
    s.comparisons++;
    for(const k of changes)s.shape[k]++;
  }
  if (r.input_shape && r.session_source==='als' && r.comparison_gap!=='superseded') {
    s.inputShape=Object.fromEntries(['system_bytes','tool_bytes','tool_count','duplicate_tools','body_bytes','image_messages','image_message_bytes']
      .map(k=>[k,good(r.input_shape[k])?r.input_shape[k]:null]));
  }
  const d=r.cache_delta;
  if (changes.length && d && [d.prompt,d.cached,d.uncached].every(Number.isSafeInteger)) {
    s.cacheChange={prompt:d.prompt,cached:d.cached,uncached:d.uncached,changes};
    s.cacheChanges.unshift(s.cacheChange);
    if (s.cacheChanges.length>6)s.cacheChanges.pop();
  }
  push(s.ttft,r.ttft_ms); push(s.wireTime,r.total_ms);
  // Exclude cross-turn waits and negative/out-of-order timestamps.
  const start = stamp(r.ts);
  if (s.lastTool && s.step && s.lastTool.turn === s.step.turn &&
    s.lastTool.step+1 === s.step.step && start >= s.step.at && start >= s.lastTool.at) {
    push(s.gapTime,start-s.lastTool.at);
    s.lastTool=null;
  }
}
function compact(s,r) {
  const c = s.compactions;
  const key = r.compaction_id && r.status!=='prune' ? r.compaction_id+'/'+r.status :
    good(r.event_seq) ? 'seq/'+r.event_seq : null;
  if (key) {
    if (s.compactIds.has(key)) return;
    remember(s.compactIds,key,true,512);
  }
  if (r.status === 'start') { c.starts++; c.running=true; }
  if (r.status === 'prune') c.pruned++;
  if (r.status === 'summary') c.summaries++;
  if ((r.status==='summary'||r.status==='prune') && good(r.event_seq)) {
    s.sources.unshift({seq:r.event_seq,kind:r.status,count:good(r.source_count)?r.source_count:null,
      estimate:good(r.shadowed_tokens_estimated)?r.shadowed_tokens_estimated:null,
      usage:good(r.summary_tokens)?r.summary_tokens:null});
    if(s.sources.length>12)s.sources.pop();
  }
  if (r.status === 'end') { if (r.failed) c.failures++; c.running=false; }
  // A changed surface invalidates the last native usage. Never force another
  // summary or reapply the old high-pressure budget on a stale measurement.
  s.used=null; s.lastTool=null; s.live=null; s.pending.clear(); s.readDigests.clear();
}

// Activity is a snapshot, never a cumulative timing or a ledger event.
function activity({live,pending,step}) {
  const now=Date.now();
  if (live && now>=live.start) {
    const {phase,start,turn,step,at}=live;
    return {phase,turn,step,elapsedMs:now-start,lastDeltaMs:at && at<=now ? now-at : null};
  }
  if (!good(step?.turn) || !good(step?.step)) return null;
  let oldest, count=0, blocking=0;
  for (const call of pending.values()) {
    if (!call.name || call.turn!==step.turn || call.step!==step.step || !good(call.at) || call.at>now) continue;
    count++;
    if (call.wait===true) blocking++;
    if (!oldest || call.at<oldest.at) oldest=call;
  }
  return oldest ? {phase:'waiting',turn:step.turn,step:step.step,group:oldest.group,
    elapsedMs:now-oldest.at,count,blocking} : null;
}
function summarize(s) {
  const {seen,compactIds,pending,live,readDigests,lastTool,step,ttft,wireTime,toolTime,gapTime,byTool,stream,jobWaits,beforeSend,forward,...rest} = s;
  return structuredClone({ ...rest,activity:activity(s),
    occupancy:s.capacity && good(s.used) ? s.used/s.capacity : null,
    cacheRatio:s.cachePrompt > 0 ? s.cached/s.cachePrompt : null,
    reasoningRatio:s.pairedCompletion > 0 ? s.reasoning/s.pairedCompletion : null,
    ttft:timingStats(ttft), wireTime:timingStats(wireTime),beforeSend:timingStats(beforeSend),forward:timingStats(forward),
    jobWaits:Object.fromEntries(Object.entries(jobWaits).map(([k,list])=>[k,timingStats(list)])),
    stream:Object.fromEntries(Object.entries(stream).map(([k,list])=>[k,timingStats(list)])),
    byTool:Object.fromEntries(Object.entries(byTool).map(([k,list])=>[k,timingStats(list)])),
    toolTime:timingStats(toolTime), gapTime:timingStats(gapTime) });
}
export function createOverview({maxSessions=32} = {}) {
  if (!good(maxSessions) || !maxSessions || maxSessions > 256) throw TypeError('invalid session limit');
  const states = new Map();
  let unassigned=0, missed=0, closed=false;
  function touch(key,at) {
    if (closed || typeof key!=='string' || !/^[\da-f]{12}$/.test(key)) return;
    const state = states.get(key) ?? newState(key);
    state.at=Math.max(state.at,Number.isFinite(at) ? at : Date.now());
    remember(states,key,state,maxSessions);
    return state;
  }
  function observe(r) {
    if (closed) return;
    if (good(r.dropped_observations)) missed+=r.dropped_observations;
    const s = touch(r.session_hash,stamp(r.ts));
    if (!s) { if (r.record_type === 'request') unassigned++; return; }
    if (r.record_type === 'request') wire(s,r);
    if (r.record_type === 'native-measurement') {
      s.nativeSteps++;
      const u = r.usage;
      s.used = !r.interrupted && !s.compactions.running && good(u?.totalTokens) ? u.totalTokens : null;
      if (!r.interrupted && r.stream_ms) {
        for(const key of Object.keys(s.stream))push(s.stream[key],r.stream_ms[key]);
      }
      if (good(s.used) && s.capacity) {
        s.samples.push(s.used/s.capacity);
        if (s.samples.length > 24) s.samples.shift();
      }
    }
    if (r.record_type === 'native-compaction') compact(s,r);
    if (r.record_type === 'efficiency-advice') {
      s.hints++;
      if (r.reason === 'source') s.batchHints++;
    }
    if (r.record_type === 'tool-output') {
      s.tools++;
      if (dispatches.includes(r.dispatch)) {
        s.dispatch[r.dispatch]++;
        if (r.status==='superseded') s.superseded++;
        s.decisions.unshift({owner:r.dispatch,
          group:Object.hasOwn(s.byTool,r.tool_group) ? r.tool_group : 'other',
          ...(good(r.turn) && good(r.step) ? {turn:r.turn,step:r.step} : {}),
          status:statuses.includes(r.status)?r.status:'unchanged',
          changed:r.changed===true,delta:good(r.original_chars) && good(r.returned_chars) ? r.original_chars-r.returned_chars : null});
        if(s.decisions.length>8)s.decisions.pop();
      }
      if (r.changed) s.projected++;
      if (r.persisted) s.spilled++;
      if (good(r.original_chars) && good(r.returned_chars)) {
        s.before+=r.original_chars; s.after+=r.returned_chars;
        if (r.status === 'line_groups' || r.status === 'repeat_read') s.reduced++;
      }
      if (r.pressure_limited) s.pressureLimited++;
      if (good(r.redactions)) s.redactions+=r.redactions;
      if (r.status === 'compacted') s.capped++;
      if (r.status === 'sensitive_dump' || r.status === 'cross_block_sensitive') s.touched++;
    }
  }
  function event(key,e,capacity) {
    const d=e.data ?? {}, at=stamp(e.time);
    const s=touch(key,at);
    if (!s) return;
    if (e.surfaceOp?.op==='replace' || e.type==='turn/start' || e.type==='turn/end' ||
        e.type==='request/header' || (e.type==='user/message' && (d.source ?? d.message?.source)?.kind==='user')) s.readDigests.clear();
    if (e.type==='request/header' && (d.startsSeries || ['initial','resume','change','series'].includes(d.reason))) {
      s.capacity=null; s.used=null; s.samples=[]; s.lastTool=null; s.live=null; s.pending.clear();
    } else if (e.type === 'request/context') {
      s.capacity=good(d.contextWindow) && d.contextWindow > 0 ? d.contextWindow : null;
      s.used=null; s.samples=[];
    } else if (e.type === 'assistant/message') {
      s.used=null;
      if (!good(d.usage?.totalTokens)) s.unmeasured++;
      if (good(capacity) && capacity > 0) s.capacity=capacity;
    } else if (e.type === 'turn/end' || e.type === 'turn/start') {
      s.pending.clear(); s.step=null; s.lastTool=null; s.live=null;
    } else if (e.type === 'step/start') {
      s.pending.clear();s.live=null;
      s.step={turn:d.turn,step:d.step,at};
    } else if (e.type==='step/end') {
      s.pending.clear();s.step=null;s.live=null;
    } else if (e.type === 'tool/call' && typeof d.callId === 'string' && d.callId.length <= 256) {
      // Keep private correlation keys inside the bounded pending map only.
      const name=typeof d.name==='string' && d.name.length<=128 && !s.pending.has(d.callId) ? d.name : null;
      remember(s.pending,d.callId,{turn:d.turn,step:d.step,at,group:toolGroup(d.name),name,read:d.name==='read',wait:jobWait(d)},128);
    } else if (e.type === 'tool/result' && e.surfaceOp?.op !== 'replace') {
      const id=d.message?.toolCallId, call=s.pending.get(id);
      s.pending.delete(id);
      if (call && call.turn===d.turn && call.step===d.step && at >= call.at) {
        push(s.toolTime,at-call.at); push(s.byTool[call.group],at-call.at);
        if(call.wait!==undefined)push(s.jobWaits[call.wait?'blocking':'nonblocking'],at-call.at);
        s.lastTool={turn:d.turn,step:d.step,at};
        // Count identical delivered text, never infer that a file itself
        // was unchanged or replace it with a reference to prunable history.
        const block=call.read && d.message?.content?.length===1 && d.message.content[0];
        const text=block?.type==='text' && block.text;
        if (good(d.step) && good(d.turn) && !d.message?.isError && typeof text==='string' &&
            text.length>=512 && text.length<=48000 && text.startsWith('<path>') && text.endsWith('</content>')) {
          const digest=createHash('sha256').update(text,'utf16le').digest('hex');
          const previous=s.readDigests.get(digest);
          if (previous && previous.turn===d.turn && previous.step<d.step) {
            s.repeatedReads++;s.repeatedReadChars+=textLength(text);
            s.readMatches.unshift({turn:d.turn,from:previous.step,to:d.step});
            if(s.readMatches.length>6)s.readMatches.pop();
          }
          remember(s.readDigests,digest,{turn:d.turn,step:d.step},64);
        }
      }
    }
  }
  return {
    event,observe,
    startAttempt(key,{turn,step,start}) {
      const s=touch(key,start);
      if (!s || !good(turn) || !good(step) || !good(start)) return;
      return s.live={turn,step,start,phase:'request',at:null};
    },
    finishAttempt(key,live) {
      const s=states.get(key);
      if (s && s.live===live) s.live=null;
    },
    // Display metadata only. Eviction must never affect dispatch decisions.
    position(key,exec) {
      const s=states.get(key), call=s?.pending.get(exec.callId);
      if (!call?.name || !exec.callId || call.name!==exec.name || exec.parent!==undefined ||
          (exec.rootCallId && exec.rootCallId!==exec.callId) || !good(call.turn) || !good(call.step) ||
          call.turn!==s.step?.turn || call.step!==s.step?.step) return;
      return {turn:call.turn,step:call.step};
    },
    pressure(key) {
      const s=states.get(key);
      return s?.capacity && good(s.used) && !s.compactions.running ? s.used/s.capacity : null;
    },
    release(key) {
      const s=states.get(key);
      if (s) { s.pending.clear(); s.readDigests.clear(); s.live=s.lastTool=s.step=s.used=null; s.compactions.running=false; }
    },
    snapshot(key) {
      const records = [...states.values()].sort((a,b)=>b.at-a.at);
      const selected = key === undefined ? records[0] : states.get(key);
      return { sessions:records.map(x=>({key:x.key,at:x.at,steps:x.nativeSteps})),
        selected:selected ? summarize(selected) : null,unassigned,missed };
    },
    dispose() { closed=true; states.clear(); unassigned=missed=0; },
  };
}

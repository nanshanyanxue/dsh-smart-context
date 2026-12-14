// SPDX-License-Identifier: MIT
// Per-session scheduling lives with the session, independent of the view LRU.
// Native compaction and full-search recovery always keep their own contracts.
import { createHash } from 'node:crypto';
import { createEfficiency, preserveShellStatus } from './efficiency.js';
import { toolGroup } from './efficiency-stats.js';
import { createSpiller, isDump, textLength } from './spill.js';
import { focusGrep } from './grep-focus.js';
import { effectivePolicy, modules } from './settings.js';

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
// A card can be truncated by its independent metadata budget. Check the
// formatter's over-cap signal against the canonical result, not that flag.
export function nativeSearch(exec,result) {
  if (result.isError || !['grep','glob'].includes(exec.name)) return false;
  const text=result.content?.[0]?.text;
  if (typeof text !== 'string') return false;
  const grep=exec.name==='grep';
  const items=grep ? result.value?.matches : result.value?.paths;
  const match=grep ? /^Found (\d+) of (\d+) matches\r?\n/.exec(text) :
    /\n\n\(Showing (\d+) of (\d+) paths\b/.exec(text);
  return Boolean(match && Number(match[1])<Number(match[2]) &&
    (!Array.isArray(items) || Number(match[2])===items.length));
}
function route(exec,result,decision,state,prefs) {
  if (exec.parent !== undefined || (exec.rootCallId && exec.rootCallId!==exec.callId)) return 'nested';
  if (nativeSearch(exec,result)) return 'native_search';
  if (Object.hasOwn(decision,'content') || decision.additionalContexts?.length || result.additionalContexts?.length) return 'other_policy';
  if (!prefs.enabled) return 'disabled';
  if (state.compacting) return 'compacting';
  if (result.isError) return 'tool_error';
  if (preserveShellStatus(exec.name,result)) return 'shell_status';
  return 'eligible';
}

// Hold only a digest while other listeners finish. The execution is the same
// WeakMap key in post-execute and the host's frozen tools/result notification.
function fingerprint(content) {
  if (!Array.isArray(content)) return null;
  const hash=createHash('sha256');
  for (const block of content) {
    if (block?.type==='text' && typeof block.text==='string') hash.update('T'+block.text.length+':').update(block.text,'utf16le');
    else hash.update('O');
  }
  return hash.digest('hex');
}
function omitText(result) {
  const text='[工具输出安全检查失败，已保留工具执行状态，未返回正文。]';
  return {changed:true,result:{...result,content:[{type:'text',text}]},
    meta:{returnedChars:text.length,reason:'redaction_failed'}};
}
export function createDispatch({options={},spiller,output={},latestWire,resetWire,write,keyFor,position}) {
  const flow=createEfficiency(options);
  let sessions=new WeakMap(), pending=new WeakMap(), closed=false;
  let fallback;
  function get(session) {
    const prefs=effectivePolicy(options);
    const signature=modules.map(k=>Number(prefs[k])).join('');
    let state=sessions.get(session);
    if (!state) {
      state={capacity:null,used:null,compacting:false,epoch:0};
      sessions.set(session,state);
    }
    if (state.signature!==signature) {
      if (state.signature!==undefined) flow.forget(session);
      state.signature=signature; state.prefs=prefs; state.epoch++;
    }
    return state;
  }
  function current(session,state,epoch) {
    return !closed && sessions.has(session) && get(session)===state && state.epoch===epoch;
  }
  function forget(session) {
    if (!session) return;
    sessions.delete(session); flow.forget(session);
    resetWire?.(session.id,'release');
  }
  function event(session,e,capacity) {
    const state=get(session), d=e.data ?? {};
    const boundary=e.type==='request/header' && (d.startsSeries || ['initial','resume','change','series'].includes(d.reason));
    const compact=e.type?.startsWith('compaction/');
    const replacement=e.surfaceOp?.op==='replace' && ['assistant/message','tool/result'].includes(e.type);
    if (compact || boundary || replacement) {
      state.epoch++; state.used=null;
      if (boundary) state.capacity=null;
      if (e.type==='compaction/start') state.compacting=true;
      if (e.type==='compaction/end') state.compacting=false;
      if (boundary) flow.rebase(session);
      else flow.forget(session);
      resetWire?.(session.id,compact?'compaction':boundary?'series':'replacement');
      return;
    }
    if (e.type==='turn/start' || e.type==='turn/end' || e.type==='step/start') {
      state.used=null; state.epoch++;
    } else if (e.type==='request/context') {
      state.capacity=count(d.contextWindow); state.used=null;
    } else if (e.type==='assistant/message') {
      if (count(capacity)>0) state.capacity=capacity;
      state.used=!d.interrupted && !state.compacting ? count(d.usage?.totalTokens) : null;
    }
    flow.event(session,e);
  }
  function preStep(payload,next) {
    const session=payload.agent?.session;
    if (!session || closed || payload.signal?.aborted) return next();
    const state=get(session), epoch=++state.epoch;
    state.used=null;
    const reason=state.prefs.enabled && !state.compacting ? flow.begin(payload,latestWire) : undefined;
    // Call downstream once. Preserve synchronous results and propagate its errors.
    const downstream=next();
    if (!state.prefs.enabled || !Number.isSafeInteger(payload.step)) return downstream;
    const finish=decision=>{
      if (payload.signal?.aborted || session!==payload.agent.session || !current(session,state,epoch)) return decision;
      if (decision?.startsRequestSeries) {
        flow.rebase(session);
        return decision;
      }
      const updated=flow.advise(session,decision,flow.recheck(session,reason,latestWire) ? reason : undefined);
      if (updated!==decision) write({record_type:'efficiency-advice',session_hash:keyFor(session),
        turn:count(payload.turn),step:count(payload.step),reason});
      return updated;
    };
    return downstream?.then ? Promise.resolve(downstream).then(finish) : finish(downstream);
  }
  async function post(exec,result,next) {
    const session=exec.agent?.session;
    if (!session || closed) return next();
    const state=get(session), {epoch,prefs}=state;
    const key=keyFor(session), location=position?.(key,exec);
    const decision=await next();
    if (decision?.kind!=='accept' || Object.hasOwn(decision,'value')) return decision;
    const isCurrent=()=>session===exec.agent?.session && current(session,state,epoch) && !exec.signal?.aborted;
    let owner=isCurrent()?route(exec,result,decision,state,prefs):'stale';
    const eligible=owner==='eligible';
    const input={sessionId:session.id,toolName:exec.name,toolArguments:exec.arguments,callId:exec.callId,
      result:{...result,content:decision.content ?? result.content},signal:exec.signal,
      isCurrent,
      pressure:eligible && prefs.adaptive && state.capacity && state.used!==null ? state.used/state.capacity : null,
      groupLines:eligible && prefs.lineGroups && exec.name==='read',
      redactOnly:!eligible || !prefs.trim};
    let processed;
    try {
      processed=await spiller.process(input);
      if (owner!=='stale' && !isCurrent()) throw Error('stale');
      if (eligible) {
        // Native reads have already tried their full, masked representation
        // before spilling. Never reprocess an excerpt or a masked search.
        if (!processed.changed && processed.meta?.reason==='redact_only' && processed.meta.withinBudget) {
          processed={...processed,meta:{...processed.meta,reason:'small'}};
        }
        if (!processed.changed && prefs.focusSearch && exec.name==='grep') {
          processed=focusGrep(exec,result,processed,isDump) ?? processed;
        }
        processed=flow.project(exec,result,processed) ?? processed;
      }
    } catch {
      // Keep failures in optional processing out of the host's execution
      // result. Retry only the independent non-persisting privacy pass.
      owner=input.isCurrent()?'fallback':'stale';
      if (owner==='fallback') flow.forget(session);
      try {
        fallback ??=createSpiller({allowedTools:output.allowedTools});
        processed=await fallback.process({...input,redactOnly:true,groupLines:false,pressure:null});
      } catch { processed=omitText(input.result); }
    }
    const meta=processed.meta ?? {}, changed=processed.changed===true;
    const row={record_type:'tool-output',session_hash:key,dispatch:owner,tool_group:toolGroup(exec.name),...location,
      ...(meta.pressureLimited ? {pressure_limited:true} : {}),changed,
      source_category:meta.category ?? null, original_chars:count(meta.originalChars),
      returned_chars:count(meta.returnedChars), persisted:meta.persisted===true,
      ...(meta.focusedLines ? {focused_lines:count(meta.focusedLines)} : {}),
      redactions:count(meta.redactions),status:meta.reason ?? 'unchanged'};
    const content=changed ? processed.result.content : input.result.content;
    if (!closed) pending.set(exec,{row,error:!!result.isError,expected:changed?fingerprint(content):null});
    return changed ? {...decision,content} : decision;
  }
  function settle(exec,result) {
    const entry=pending.get(exec);
    if (!entry || closed) return;
    pending.delete(exec);
    const {row,expected,error}=entry;
    if (error!==!!result.isError || (row.changed && (!expected || expected!==fingerprint(result.content)))) {
      row.status='superseded'; row.changed=false; row.returned_chars=null;
      delete row.pressure_limited; delete row.focused_lines;
    } else if (!row.changed) {
      // Native search and the outer spill guard may replace unchanged text.
      // Its length is useful, but the host's delta does not belong to Smart.
      const actual=Array.isArray(result.content) ? result.content.reduce((n,b)=>
        n+(b?.type==='text' && typeof b.text==='string' ? textLength(b.text) : 0),0) : null;
      if (actual!==row.returned_chars) {
        row.original_chars=null;row.returned_chars=actual;row.status='host_output';
      }
    }
    write({...row,finalized:true});
  }
  return {event,forget,preStep,post,settle,
    dispose(){closed=true; sessions=new WeakMap(); pending=new WeakMap(); flow.dispose();}};
}

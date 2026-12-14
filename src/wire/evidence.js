// SPDX-License-Identifier: MIT
// Fast aggregate counters are independent of attempt-level proof. Never
// retain a request, tool name, message body, stream chunk or response here.
import { hash } from 'node:crypto';
import { createPrefixHistory,compactEvidence } from '../prefix-proof.js';

const index=n=>Number.isSafeInteger(n) && n>=0;
const image=block=>block?.type==='image_url' || block?.type==='image' || block?.type==='input_image';
const hasImage=block=>image(block) || (block?.type==='tool_result' &&
  Array.isArray(block.content) && block.content.some(image));
export function inputShape({body,bytes,fields,messages,tools}) {
  const size=key=>{const f=fields.find(x=>x.key===key);return f ? f.end-f.start : 0;};
  const tool_count=Array.isArray(body.tools)?body.tools.length:body.tools===undefined?0:null;
  const tool_bytes=size('tools');
  let system_bytes=size('system'), duplicate_tools=null, image_messages=0, image_message_bytes=0;
  for(let i=0;i<messages.length;i++){
    const {role,content}=body.messages[i] ?? {};
    if(role==='system'||role==='developer')system_bytes+=messages[i].end-messages[i].start;
    // This is the size of the enclosing message (including any text).
    // Do not inspect media URLs, encoded content, or attachment data.
    if(Array.isArray(content) && content.some(hasImage)) {
      image_messages++;
      image_message_bytes+=messages[i].end-messages[i].start;
    }
  }
  // Count exact duplicate definitions only. No inference by tool names.
  if(tool_count===tools.length && tool_bytes<=1048576) {
    const unique=new Set(tools.map(({start,end})=>hash('sha256',bytes.subarray(start,end),'hex')));
    duplicate_tools=tool_count-unique.size;
  }
  return {system_bytes,tool_bytes,tool_count,duplicate_tools,body_bytes:bytes.length,image_messages,image_message_bytes};
}
function delta(previous,current) {
  const a=previous?.prompt, b=previous?.cached;
  const x=current.wire_input_tokens, y=current.wire_cache_read_tokens;
  if (![a,b,x,y].every(index)) return;
  return {prompt:x-a,cached:y-b,uncached:(x-y)-(a-b)};
}
const sameStep=(a,b)=>a && b && a.turn===b.turn && a.step===b.step;

export function createEvidence(limits) {
  const proof=createPrefixHistory({maxEntries:limits.maxEntries,maxBytes:limits.maxHistoryBytes});
  const sessions=new Map();
  const live=stream=>stream?.state && sessions.get(stream.session)===stream.state && stream.state.active===stream;
  function cut(s,reason) {
    proof.reset(s.id);
    s.previous=s.strict=s.route=undefined;
    s.gap=reason;
  }
  function invalidate(id,reason='series') {
    if (!id) return;
    const s=sessions.get(id) ?? (reason==='release'?null:touch(id));
    if (!s) return;
    cut(s,reason);
    s.active=s.frame=s.generation=undefined;
    if (reason==='release') sessions.delete(id);
  }
  function touch(id) {
    const s=sessions.get(id) ?? {id};
    sessions.delete(id);sessions.set(id,s);
    if(sessions.size>limits.maxEntries) invalidate(sessions.keys().next().value,'release');
    return s;
  }
  // The stream may be constructed before the attempt starts. Keep only a
  // generation token so a delayed first pull cannot bind after a release.
  function generation(id) {
    return id ? (touch(id).generation??=Symbol()) : undefined;
  }
  function frame(id,f) {
    if (!id || !f || !['start','end'].includes(f.type) || typeof f.attemptId!=='string') return;
    if (f.type==='start') {
      if (!index(f.turn)||!index(f.step)) return;
      const s=touch(id);
      // New content and retry detection have different lifetimes. Compaction
      // can create a new request series inside the retry loop of one step.
      const retry=f.retry===true || !!sameStep(s.lastStart,f);
      const overlap=!!s.frame && !s.frame.ended;
      s.lastStart={turn:f.turn,step:f.step};
      if (overlap || retry) cut(s,overlap?'overlap':'retry');
      s.strict=undefined;
      s.frame={id:f.attemptId,turn:f.turn,step:f.step,retry,overlap};
    } else {
      const s=sessions.get(id);
      if (s?.frame?.id!==f.attemptId || s.frame.ended) return;
      const a=s.frame;
      a.ended=true;
      a.ok=f.outcome?.kind==='committed' && f.outcome.eventType==='assistant/message';
      if (!a.ok) {
        cut(s,'failed');
        if (s.active?.frame===a) s.active.blocked='failed';
      }
    }
  }
  function begin(stream) {
    if (!stream.session || stream.purpose!=='user') return;
    if (stream.generation && stream.generation!==sessions.get(stream.session)?.generation) {
      stream.released=true; return;
    }
    const s=touch(stream.session);
    const overlap=s.active && (!s.active.ended || s.active.requests!==s.active.responses);
    const a=s.frame?.ended ? null : s.frame;
    const reason=overlap || a?.overlap ? 'overlap' : a?.retry || a?.bound ? 'retry' : undefined;
    if (reason) cut(s,reason);
    if (a) a.bound=true;
    s.strict=undefined;
    Object.assign(stream,{state:s,frame:a,requests:0,responses:0,blocked:reason});
    s.active=stream;
  }
  function interrupt(stream,reason) {
    if (!live(stream)) return;
    stream.blocked=reason;
    cut(stream.state,reason);
  }
  function end(stream,ok) {
    if(!live(stream)) return;
    stream.ended=true;
    if(!ok || !stream.requests) interrupt(stream,stream.blocked ?? (ok?'unobserved':'failed'));
  }
  function sent(stream) {
    if (!live(stream)) return;
    if (++stream.requests>1) interrupt(stream,'retry');
  }
  function stage(c,envelope,info) {
    const stream=c.local;
    if(!live(stream) || c.record.session_source!=='als' || stream.blocked) return;
    const s=stream.state;
    const route=JSON.stringify([c.record.provider,info.route_family,info.endpoint ?? info.url_path,
      c.record.protocol,c.record.model,c.purpose,c.record.session_source]);
    if(s.route && s.route!==route) cut(s,'route');
    s.route=route;
    try {
      c.proof=compactEvidence(proof.recordEnvelope(envelope,s.id,c.req_id));
      if (!c.proof.supported) interrupt(stream,'unsupported');
    } catch { interrupt(stream,'proof_error'); }
  }
  function complete(c,row) {
    row.attempt_bound=false;
    const stream=c.local;
    if(!live(stream)) {
      if(row.purpose==='user')row.comparison_gap=row.session_source==='als'?'superseded':'unattributed';
      return;
    }
    const s=stream.state;
    stream.responses++;
    if (row.validated_user_usage && row.session_source==='als') s.latest=row;
    if (!row.validated_user_usage || row.session_source!=='als' || !c.proof ||
      row.attempt!==1 || row.dropped_observations>0 || stream.blocked || stream.requests!==1) {
      const reason=stream.blocked ?? (row.dropped_observations?'dropped':row.attempt!==1?'retry':'failed');
      interrupt(stream,reason); row.comparison_gap=reason;
      return;
    }
    if(!proof.commit(s.id,c.req_id)) {
      interrupt(stream,'proof_budget');row.comparison_gap='proof_budget';return;
    }
    row.prefix_proof=c.proof;
    if(s.gap)row.comparison_gap=s.gap;
    if(c.proof.pureAppend!==null)row.cache_delta=delta(s.previous,row);
    s.gap=undefined;
    s.previous={prompt:row.wire_input_tokens,cached:row.wire_cache_read_tokens};
    const f=stream.frame;
    if (!f || f!==s.frame || f.retry || f.overlap || (f.ended && !f.ok) || !row.provider) return;
    row.turn=f.turn;row.step=f.step;
    row.attempt_bound=true;
    s.strict=row;
  }
  function evidenceForSession(id) {
    const s=sessions.get(id);
    return s?.strict && s.frame?.ok && s.active?.ended && s.frame===s.active.frame && !s.active.blocked
      ? {...s.strict,dispatch_verified:true} : null;
  }
  function dropped(stream) {
    if(live(stream)) interrupt(stream,'dropped');
    else for(const s of sessions.values()) {
      if (s.active && !s.active.ended) interrupt(s.active,'dropped');
      else cut(s,'dropped');
    }
  }
  return {generation,begin,end,sent,stage,complete,frame,invalidate,interrupt,dropped,evidenceForSession,
    lastForSession:id=>sessions.get(id)?.latest ?? null,
    dispose(){sessions.clear();proof.reset();}};
}

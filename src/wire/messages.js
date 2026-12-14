// SPDX-License-Identifier: MIT
// DSH's official Messages adapter receives cumulative counts across
// message_start and message_delta. Content and provider identifiers are
// never retained. A stop without a settled turn is not an observation.
const fields=['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens',
  'reasoning_tokens','completion_thinking_tokens','credit','credits'];
const text=x=>typeof x==='string' && x.length>0;
export function messagesUsage() {
  let started=false, settled=false, complete=false, failed=null;
  const counts={}, open=new Set();
  function merge(usage) {
    if (usage===undefined) return;
    if (!usage || typeof usage!=='object' || Array.isArray(usage)) { failed='invalid_usage';return; }
    for (const key of fields) {
      if (!Object.hasOwn(usage,key)) continue;
      const value=usage[key];
      if (!(key==='credit'||key==='credits'?Number.isFinite(value):Number.isSafeInteger(value)) ||
        (!['credit','credits'].includes(key) && (value<0 || counts[key]>value))) { failed='invalid_usage';return; }
      counts[key]=value;
    }
  }
  function push(event) {
    if (failed||complete) return false;
    const type=event.type, index=event.index;
    if (type==='ping') return false;
    if (type==='error' || event.error!=null) {failed='provider_error';return false;}
    if (type==='message_start') {
      if (started) failed='duplicate_start';
      started=true;merge(event.message?.usage);return false;
    }
    if (!['content_block_start','content_block_delta','content_block_stop','message_delta','message_stop'].includes(type)) return false;
    if (!started) { failed='missing_start';return false; }
    if (type==='message_delta') {
      merge(event.usage);
      if (['end_turn','tool_use','max_tokens','stop_sequence','refusal'].includes(event.delta?.stop_reason)) settled=true;
      return false;
    }
    if (type==='message_stop') {
      if (!settled || open.size) failed='incomplete_messages';
      else complete=true;
      return false;
    }
    if (!Number.isSafeInteger(index) || index<0) {failed='invalid_block';return false;}
    if (type==='content_block_start') {
      if (open.has(index)||settled||open.size>=512) {failed='invalid_block';return false;}
      open.add(index);
      const v=event.content_block;
      return text(v?.text)||text(v?.thinking)||v?.type==='tool_use' && text(v.name);
    }
    if (!open.has(index)) {failed='invalid_block';return false;}
    if (type==='content_block_stop') {open.delete(index);return false;}
    return text(event.delta?.text)||text(event.delta?.thinking)||text(event.delta?.partial_json);
  }
  return { push, get failed(){return failed;},get complete(){return complete;},
    usage:()=>complete && !failed && Object.keys(counts).length ? {...counts} : null };
}

// SPDX-License-Identifier: MIT
import { counters } from '../usage.js';
import { messagesUsage } from './messages.js';
const DEFAULTS={maxUsageBytes:65536,maxFrameBytes:1048576}; const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export function matchRequest(input, init) {
  try {
    const request = typeof Request !== 'undefined' && input instanceof Request;
    const url = new URL(request ? input.url : String(input));
    const method = String(init?.method ?? (request ? input.method : 'GET')).toUpperCase();
    if (method !== 'POST' || url.protocol !== 'https:' || url.username || url.password ||
      (url.port && url.port !== '443')) return null;
    if (url.hostname==='api.deepseek.com' && url.pathname==='/anthropic/v1/messages')
      return { endpoint:url.hostname+url.pathname,url_path:url.pathname,route_family:'deepseek',protocol:'messages' };
    const ok = (['copilot.tencent.com', 'www.workbuddy.ai'].includes(url.hostname) && url.pathname === '/v2/chat/completions') ||
      (url.hostname === 'api.deepseek.com' && ['/chat/completions', '/v1/chat/completions'].includes(url.pathname));
    return ok ? { endpoint:url.hostname+url.pathname,url_path: url.pathname, route_family: url.hostname === 'api.deepseek.com' ? 'deepseek' : 'workbuddy' } : null;
  } catch { return null; }
}


export function sanitizeUsage(usage, maxBytes = DEFAULTS.maxUsageBytes) {
  if (!object(usage)) return { raw_usage: null, usage_redacted: true };
  let bad = false;
  const visit = (value, depth = 0) => {
    if (depth > 16) { bad = true; return; }
    // A usage counter has no reason to carry arbitrary text. Fail closed for
    // strings, including provider extensions, rather than risking a secret.
    if (typeof value === 'string') bad = true;
    if (typeof value === 'number' && !Number.isFinite(value)) bad = true;
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    for (const [k, v] of Object.entries(value)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(k) || /(?:credential|authorization|password|secret|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|^auth$|^key$|^token$|^headers?$|^choices$|^messages?$|^content$|^text$|^body$)/i.test(k)) bad = true;
      visit(v, depth + 1);
    }
  };
  visit(usage);
  const encoded = JSON.stringify(usage);
  if (Buffer.byteLength(encoded) > maxBytes) bad = true;
  return bad ? { raw_usage: null, usage_redacted: true } : { raw_usage: JSON.parse(encoded), usage_redacted: false };
}

export function cacheStats(usage) {
  if (!object(usage)) return { wire_input_tokens: null, wire_cache_read_tokens: null, wire_cache_hit_rate: null };
  const {prompt,cached}=counters(usage);
  return { wire_input_tokens: prompt, wire_cache_read_tokens: cached,
    wire_cache_hit_rate: prompt !== null && prompt > 0 && cached !== null ? cached / prompt : null };
}

function hasDelta(chunk) {
  return Array.isArray(chunk.choices) && chunk.choices.some(choice => {
    const delta = choice?.delta;
    if (!object(delta)) return false;
    if (['content', 'reasoning_content', 'reasoning'].some(k => typeof delta[k] === 'string' && delta[k].length > 0)) return true;
    return Array.isArray(delta.tool_calls) && delta.tool_calls.some(call =>
      typeof call?.function?.name === 'string' && call.function.name.length > 0 ||
      typeof call?.function?.arguments === 'string' && call.function.arguments.length > 0);
  });
}

// Incremental read-only SSE parser; timestamps are captured at DC chunk arrival.
export function createSSEObserver(limits = {}, start = 0, protocol='chat') {
  const messages=protocol==='messages' ? messagesUsage() : null;
  const budget = { ...DEFAULTS, ...limits }, decoder = new TextDecoder();
  let format = null, jsonBytes = 0;
  let text = '', frame = [], frameBytes = 0, usage = null, ttft = null, done = false, failed = null;
  const dispatch = at => {
    const data = frame.join('\n'); frame = []; frameBytes = 0;
    if (!data || done) return;
    if (data.trim() === '[DONE]' && !messages) { done = true; return; }
    let value; try { value = JSON.parse(data); } catch { failed='malformed_event'; return; }
    if (!object(value)) { failed='malformed_event';return; }
    if (messages) {
      if (messages.push(value) && ttft===null) ttft=Math.max(0,at-start);
      failed=messages.failed;
      done=messages.complete;
      if (done) usage={value:messages.usage()};
      return;
    }
    if (value.usage !== null && value.usage !== undefined) {
      const safe = sanitizeUsage(value.usage, budget.maxUsageBytes);
      usage = safe.usage_redacted ? { redacted: true } : { value: safe.raw_usage };
    }
    if (ttft === null && hasDelta(value)) ttft = Math.max(0, at - start);
    if (value.error != null) failed = 'provider_error';
  };
  const line = (value, at) => {
    if (value.endsWith('\r')) value = value.slice(0, -1);
    if (!value) dispatch(at);
    else if (value.startsWith('data:')) {
      const data = value.slice(5).replace(/^ /, ''); frameBytes += Buffer.byteLength(data);
      if (frameBytes > budget.maxFrameBytes || frame.length>=4096) { failed = 'frame_budget'; text = ''; frame = []; return; }
      frame.push(data);
    }
  };
  return {
    push(chunk, at) {
      if (done || failed) return;
      text += decoder.decode(chunk, { stream: true });
      if (!format && text.trimStart()) format = text.trimStart()[0] === '{' ? 'json' : 'sse';
      if (!format || format === 'json') {
        jsonBytes += chunk.byteLength;
        if (jsonBytes > budget.maxFrameBytes) { failed = 'frame_budget'; text = ''; }
        return;
      }
      let index;
      while (!done && !failed && (index = text.indexOf('\n')) >= 0) { line(text.slice(0, index), at); text = text.slice(index + 1); }
      if (Buffer.byteLength(text) > budget.maxFrameBytes) { failed = 'frame_budget'; text = ''; frame = []; }
    },
    finish(at) {
      if (!failed && !done) {
        text += decoder.decode();
        if (format === 'json') {
          // A non-streaming response has no observable first delta. Preserve
          // numeric usage only and leave TTFT unknown.
          try {
            const value = JSON.parse(text);
            if (value?.error != null) failed = 'provider_error';
            else if (value?.usage != null) {
              const safe = sanitizeUsage(value.usage,budget.maxUsageBytes);
              usage = safe.usage_redacted ? {redacted:true} : {value:safe.raw_usage};
            }
          } catch { failed = 'malformed_json'; }
        } else { if (text) line(text, at); dispatch(at); }
      }
      if (!failed && !done && format==='sse') failed=messages?'incomplete_messages':'incomplete_sse';
      if (failed) usage=null;
      text = ''; frame = [];
      return { raw_usage: usage?.value ?? null, usage_redacted: usage?.redacted ?? false,
        ttft_ms: ttft, saw_done: done, ...(failed ? { observation: failed === 'frame_budget' ? 'budget' : 'error', observation_reason: failed } : {}) };
    },
  };
}



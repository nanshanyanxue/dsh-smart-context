import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';
import { readEnvelope } from './envelope.js';

// Read-only diagnostics subscribers. No dispatcher, socket or stream is wrapped.
export function createFinalWireObserver(options = {}) {
  const limits = { maxInflight: 256, maxRequestBytes: 8 * 1024 * 1024,
    maxHistoryBytes: 32 * 1024 * 1024, maxResponseBytes: 32 * 1024 * 1024,
    maxReads: 16384, maxObserveMs: 30 * 60000, ...options.limits };
  const clock = options.clock ?? (() => performance.now());
  const active = new Map(), subscriptions = [];
  let installed = false, disposed = false, retained = 0, dropped = 0;
  const notify = (fn, data) => { try {
    const result = fn?.(data);
    if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
    return result;
  } catch { return undefined; } };
  const fail = (state, reason) => {
    state.invalid ??= reason;
    retained -= state.size; state.parts = []; state.size = 0;
  };
  const complete = (state, observation = 'complete', observation_reason = 'eof') => {
    if (!active.delete(state.request)) return;
    clearTimeout(state.timer);
    let bytes = null;
    if (!state.invalid && state.sends === 1 && state.sent && state.chunks > 0 && state.size > 0 &&
      (state.contentLength === null || state.contentLength === state.size)) {
      try { bytes = Buffer.concat(state.parts, state.size); const { body } = readEnvelope(bytes);
        if (!body || typeof body !== 'object' || Array.isArray(body)) { bytes = null; state.invalid = 'unsupported_json'; }
      } catch { bytes = null; state.invalid = 'invalid_utf8_json'; }
    }
    const verified = state.bodyVerified && !state.invalid || bytes !== null;
    const reason = verified ? 'complete_body_chunks' : state.invalid ?? (!state.sent ? 'missing_body_sent' : !state.sends ? 'missing_send_headers' : !state.chunks ? 'missing_body_chunks' : 'length_mismatch');
    notify(options.onComplete, { context: state.context, info: state.info, start: state.start,
      bytes, verified, verification_reason: reason, attempt: state.attempt ?? 1,
      http_status: state.status ?? null, response_bytes: state.responseBytes,
      response_encoding: state.encoding, observation, observation_reason,
      dropped_observations: state.dropped });
    retained -= state.size; state.parts = []; state.size = 0;
  };
  const headersValue = (headers, name) => {
    if (!Array.isArray(headers)) return null;
    for (let i = 0; i + 1 < headers.length; i += 2) if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
    return null;
  };
  const callbacks = {
    'undici:request:create': ({ request }) => {
      if (disposed || active.has(request)) return;
      const info = options.matchRequest?.(String(request.origin) + request.path, { method: request.method });
      if (!info) return;
      if (active.size >= limits.maxInflight) { dropped++; notify(options.onDrop,{info}); return; }
      const start = clock();
      const state = { request, info, start, context: notify(options.onRequest, { request, info, start }),
        parts: [], size: 0, sends: 0, chunks: 0, sent: false, contentLength: null,
        responseBytes: 0, responseReads: 0, encoding: 'identity', dropped };
      dropped = 0;
      state.timer = setTimeout(() => { try { fail(state, 'time_budget'); complete(state, 'budget', 'time_budget'); } catch {} }, limits.maxObserveMs);
      state.timer.unref?.(); active.set(request, state);
    },
    'undici:client:sendHeaders': ({ request, headers }) => {
      const state = active.get(request); if (!state) return;
      if(state.sends) {
        const attempt=(state.attempt??1)+1;
        fail(state,'repeated_send_headers');complete(state,'error','physical_attempt_replaced');
        callbacks['undici:request:create']({request});
        const next=active.get(request);if(!next) return;next.attempt=attempt;
        callbacks['undici:client:sendHeaders']({request,headers});return;
      }
      state.sends++;
      if (state.sends !== 1 || state.chunks || state.sent) { fail(state, 'repeated_send_headers'); return; }
      // Undici's final synthesized header block is never retained or logged.
      if (typeof headers !== 'string') { fail(state, 'unsupported_send_headers'); return; }
      const matches = [...headers.matchAll(/(?:^|\r?\n)content-length\s*:\s*([^\r\n]*)/ig)];
      if (matches.length > 1) { fail(state, 'ambiguous_content_length'); return; }
      if (matches.length) {
        const value = matches[0][1].trim();
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) { fail(state, 'invalid_content_length'); return; }
        state.contentLength = Number(value);
        if (state.contentLength > limits.maxRequestBytes) fail(state, 'request_byte_budget');
      }
    },
    'undici:request:bodyChunkSent': ({ request, chunk }) => {
      const state = active.get(request); if (!state || state.invalid) return;
      if (state.sends !== 1 || state.sent) { fail(state, 'invalid_chunk_order'); return; }
      if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) { fail(state, 'unsupported_chunk'); return; }
      state.chunks++;
      if (state.chunks > limits.maxReads || state.size + chunk.byteLength > limits.maxRequestBytes ||
        (retained + chunk.byteLength) * 2 > limits.maxHistoryBytes) { fail(state, 'request_byte_budget'); return; }
      const copy = Buffer.from(chunk); state.parts.push(copy); state.size += copy.length; retained += copy.length;
    },
    'undici:request:bodySent': ({ request }) => {
      const state = active.get(request); if (!state) return;
      if (state.sent || state.sends !== 1) fail(state, 'invalid_body_sent_order');
      state.sent = true;
      if (state.contentLength !== null && state.contentLength !== state.size) fail(state, 'length_mismatch');
      if (options.onBodyComplete && !state.invalid && state.chunks > 0) {
        try {
          const bytes = Buffer.concat(state.parts,state.size), parsed = readEnvelope(bytes);
          if (!parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) { fail(state,'unsupported_json'); return; }
          state.bodyVerified = true;
          notify(options.onBodyComplete,{context:state.context,info:state.info,start:state.start,bytes,envelope:parsed,verified:true,verification_reason:'complete_body_chunks',attempt:state.attempt??1});
          retained -= state.size; state.parts=[]; state.size=0;
        } catch { fail(state,'invalid_utf8_json'); }
      }
    },
    'undici:request:headers': ({ request, response }) => {
      const state = active.get(request); if (!state) return;
      state.status = Number.isInteger(response?.statusCode) ? response.statusCode : null;
      const encoding = headersValue(response?.headers, 'content-encoding');
      if (encoding) state.encoding = ['identity','gzip','br','deflate'].includes(encoding.toLowerCase()) ? encoding.toLowerCase() : 'unsupported';
    },
    'undici:request:bodyChunkReceived': ({ request, chunk }) => {
      const state = active.get(request); if (!state) return;
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) { complete(state, 'error', 'unsupported_response_chunk'); return; }
      state.responseBytes += chunk.byteLength; state.responseReads++;
      if (state.responseBytes > limits.maxResponseBytes || state.responseReads > limits.maxReads) { complete(state, 'budget', 'response_byte_budget'); return; }
      notify(options.onResponseChunk, { context: state.context, chunk, at: clock(), encoding: state.encoding });
    },
    'undici:request:trailers': ({ request }) => { const state = active.get(request); if (state) complete(state, state.encoding === 'unsupported' ? 'unsupported' : 'complete', state.encoding === 'unsupported' ? 'content_encoding' : 'eof'); },
    'undici:request:error': ({ request }) => { const state = active.get(request); if (state) { fail(state, 'transport_error'); complete(state, 'error', 'transport_error'); } },
  };
  return {
    install() {
      if (installed || disposed) return this;
      for (const [name, callback] of Object.entries(callbacks)) {
        const safe = message => { try { callback(message); } catch {
          const state = active.get(message?.request); if (state) { try { fail(state, 'observer_error'); complete(state, 'error', 'observer_error'); } catch {} }
        } };
        const dc = channel(name); dc.subscribe(safe); subscriptions.push([dc, safe]);
      }
      installed = true; return this;
    },
    dispose() {
      if (disposed) return; disposed = true;
      for (const [dc, callback] of subscriptions) dc.unsubscribe(callback);
      subscriptions.length = 0;
      for (const state of active.values()) { clearTimeout(state.timer); state.parts = []; }
      active.clear(); retained = 0;
    },
    get activeCount() { return active.size; },
    get retainedBytes() { return retained; },
  };
}

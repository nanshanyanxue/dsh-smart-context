// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { validateConfig } from './policy.js';
import { createSpiller } from './spill.js';
import { sanitizeUsage } from './wire/sse.js';
import { version } from './version.js';
import { compactionFacts } from './lineage.js';
import { createOverview } from './overview.js';
import { createDispatch } from './dispatch.js';
import { streamTimes } from './efficiency-stats.js';
export const sessionHash = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const optionalService = (context, name) => typeof context?.get === 'function' ? context.get(name) : context?.[name];
function agentService(ctx, agent, name) {
  const context = agent.ctx ?? ctx;
  const presets = optionalService(context, 'agentPresets') ?? optionalService(ctx, 'agentPresets');
  return presets?.serviceFor(agent, name) ?? optionalService(context, name);
}
export function createJsonlSink(directory) {
  let chain = Promise.resolve(), queued = 0, failures = 0, dropped = 0;
  return {
    write(record) {
      if (queued >= 128) { dropped++; return; }
      const row = { ...record, ...(dropped ? { sink_dropped: dropped } : {}) }; dropped = 0; queued++;
      chain = chain.then(async () => {
        await mkdir(directory, { recursive: true });
        const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()).replaceAll('-', '');
        await appendFile(path.join(directory, `smart-context-${day}.jsonl`), JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 });
      }).catch(() => { failures++; }).finally(() => { queued--; });
    },
    drain: () => chain,
    get failures() { return failures; },
  };
}

/** Observe native services without changing their methods, config, or triggers. */
export function createRuntime(ctx, options = {}) {
  const config = validateConfig(options.policy ?? {});
  const directory = options.directory ?? path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'telemetry');
  const sink = options.sink ?? createJsonlSink(directory);
  const spiller = options.spiller ?? createSpiller({ directory: options.spillDirectory ?? path.join(process.env.AI_TMP_ROOT || os.tmpdir(), 'dsh-smart-context'), ...(Object.hasOwn(options.policy ?? {}, 'threshold') ? { thresholdChars: config.threshold } : {}), ...(options.output ?? {}) });
  const overview = createOverview();
  const sessionKeys = new WeakMap(), attempts=new WeakMap();
  function keyFor(session) {
    if (!sessionKeys.has(session)) sessionKeys.set(session,sessionHash(session.id));
    return sessionKeys.get(session);
  }
  const engines = new Map(), agentEngines = new WeakMap(), unhooks = [];
  let disposed = false;
  const write = row => {
    if (disposed) return;
    const entry = { ...row, schema: 2, plugin_version: version,
      policyMode: config.policyMode, ts: row.ts ?? new Date().toISOString() };
    try { overview.observe(entry); } catch {}
    try { sink.write(entry); } catch {}
  };
  const dispatch=createDispatch({options:options.efficiency,spiller,output:options.output,
    latestWire:options.latestWire,resetWire:options.resetWire,write,keyFor,position:overview.position});
  function observe(record) {
    if (disposed) return;
    const safe = {};
    for (const key of ['ts','req_id','attempt','dropped_observations','pid','model','provider','route_family','protocol','session_hash','purpose','role',
      'final_wire_verified','usage_final_wire_verified','http_status','observation','observation_reason',
      'ttft_ms','total_ms','stream_to_request_ms','loopback_to_request_ms','saw_done','usage_redacted','verification_reason','prefix_basis','validated_user_usage',
      'attempt_bound','comparison_gap','turn','step','input_shape','cache_delta',
      'messages_count','body_bytes','session_source','wire_input_tokens','wire_cache_read_tokens','wire_cache_hit_rate','prefix_proof']) {
      if (record[key] !== undefined) safe[key] = record[key];
    }
    Object.assign(safe, record.raw_usage ? sanitizeUsage(record.raw_usage) : { raw_usage: null, usage_redacted:record.usage_redacted===true });
    write({ record_type: 'request', ...safe });
  }
  function detach(agent) {
    if (agent?.session) {
      attempts.delete(agent.session); dispatch.forget(agent.session); overview.release(keyFor(agent.session));
    }
    const engine = agentEngines.get(agent), agents = engines.get(engine);
    if (!agents) return;
    agents.delete(agent); agentEngines.delete(agent);
    if (!agents.size) engines.delete(engine);
  }
  function attach(agent) {
    if (disposed || !agent?.session) return;
    const engine = agentService(ctx, agent, 'compaction');
    if (agentEngines.has(agent) && agentEngines.get(agent) !== engine) detach(agent);
    if (!engine || typeof engine.compactIfNeeded !== 'function') return;
    if (!engines.has(engine)) engines.set(engine, new Set());
    engines.get(engine).add(agent); agentEngines.set(agent, engine);
  }
  function register(name, fn) {
    const off = ctx.on(name, fn, { global: true });
    if (typeof off === 'function') unhooks.push(off);
  }
  // Native TokenUsage uses camelCase; persist only known numeric counters.
  const usageSummary = usage => {
    if (!usage || typeof usage !== 'object') return null;
    const safe = {};
    for (const key of ['inputTokens','outputTokens','totalTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens']) {
      if (number(usage[key]) !== null) safe[key] = usage[key];
    }
    return Object.keys(safe).length ? safe : null;
  };
  return {
    observe,
    install() {
      register('agent/created', ({ agent }) => { attach(agent); });
      register('agent/disposed', ({ agent }) => { detach(agent); });
      register('agent/assistant-stream', ({agent,frame}) => {
        if (disposed || !agent?.session || !frame) return;
        const session=agent.session;
        const previous=attempts.get(session);
        if (frame.type==='chunk') {
          // Read only the event kind and timestamp. No per-chunk snapshots,
          // log writes, argument parsing or content access on the hot path.
          const live=previous?.live;
          if (!live || previous.id!==frame.attemptId || !Number.isSafeInteger(frame.time) ||
              frame.time<(live.at??live.start)) return;
          switch(frame.chunk?.type) {
            case 'reasoning-delta': live.phase='reasoning';break;
            case 'text-delta': live.phase='text';break;
            case 'tool-call-delta': live.phase='tool';break;
            default:return;
          }
          live.at=frame.time;
        } else if (frame.type==='start') {
          // Retry history belongs to the active session. LRU eviction of a
          // prefix or dashboard row cannot make a retried step a clean run.
          const retry=previous?.turn===frame.turn && previous?.step===frame.step;
          const attempt={start:Date.now(),turn:frame.turn,step:frame.step,id:frame.attemptId};
          attempt.live=overview.startAttempt(keyFor(session),attempt);
          attempts.set(session,attempt);
          options.onAttempt?.(session.id,retry ? {...frame,retry:true} : frame);
        } else if (frame.type==='end') {
          options.onAttempt?.(session.id,frame);
          if (previous && previous.id===frame.attemptId) {
            overview.finishAttempt(keyFor(session),previous.live);
            attempts.set(session,{turn:previous.turn,step:previous.step});
          }
        }
      });
      register('session/disposed', session => {
        attempts.delete(session);
        dispatch.forget(session);
        overview.release(keyFor(session));
        sessionKeys.delete(session);
      });
      register('session/event', (session, event) => {
        let capacity;
        if (event.type==='assistant/message') {
          try { capacity=session.requestContext?.()?.contextWindow; } catch {}
        }
        dispatch.event(session,event,capacity);
        if (['request/header','request/context','assistant/message','user/message','tool/call','tool/result','turn/start','turn/end','step/start','step/end'].includes(event.type)) {
          try { overview.event(keyFor(session),event,capacity); } catch {}
        }
        const status = { 'compaction/start': 'start', 'compaction/summary': 'summary',
          'compaction/end': 'end', 'compaction/prune': 'prune' }[event.type];
        if (status) {
          write({ record_type: 'native-compaction', session_hash: keyFor(session),
            compaction_id: typeof event.data?.compactionId === 'string' ? sessionHash(event.data.compactionId) : null,
            status, failed: event.type === 'compaction/end' && event.data?.error !== undefined,
            event_seq:number(event.seq), ...compactionFacts(event.data),
            summary_usage: event.type === 'compaction/summary' ? usageSummary(event.data?.usage) : null });
        } else if (event.type === 'assistant/message' && event.data?.usage && event.surfaceOp?.op!=='replace') {
          const attempt=attempts.get(session);
          const timing=attempt && attempt.turn===event.data.turn && attempt.step===event.data.step
            ? streamTimes(event.data,attempt.start,Number.isSafeInteger(event.time)?event.time:Date.now()) : null;
          write({ record_type: 'native-measurement', session_hash: keyFor(session),
            ...(event.data.interrupted ? {interrupted:true} : {}), ...(timing?{stream_ms:timing}:{}),
            role: 'assistant', purpose: 'conversation', measurement_source: 'assistant/message',
            turn: number(event.data.turn), step: number(event.data.step), usage: usageSummary(event.data.usage) });
        }
      });
      if (typeof ctx.inject === 'function') {
        const fiber = ctx.inject(['agents'], agentCtx => {
          for (const agent of agentCtx.agents.list()) attach(agent);
        });
        unhooks.push(() => fiber.dispose());
      } else {
        for (const agent of optionalService(ctx, 'agents')?.list?.() ?? []) attach(agent);
      }
      register('agent/pre-step', (payload, next) => {
        attach(payload.agent);
        return dispatch.preStep(payload,next);
      });
      register('tools/post-execute',dispatch.post);
      register('tools/result',dispatch.settle);
      return this;
    },
    dispose() {
      if (disposed) return; disposed = true;
      for (const off of unhooks.splice(0)) { try { off(); } catch {} }
      engines.clear(); dispatch.dispose(); overview.dispose();
    },
    drain: () => sink.drain?.(),
    overview: id => ({ ...overview.snapshot(id), logErrors:sink.failures ?? 0 }),
    // Compatibility count: observed ready backends, never intercepted engines.
    get attachedEngines() { return engines.size; },
    get policy() { return { ...config, deprecatedOptions: [...config.deprecatedOptions],
      deprecatedNonDefaultOptions: [...config.deprecatedNonDefaultOptions] }; },
  };
}

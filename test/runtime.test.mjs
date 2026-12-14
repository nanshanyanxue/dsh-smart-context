import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime, sessionHash } from '../src/runtime.js';
import { version } from '../index.js';

function fixture({ auto = true, options = {} } = {}) {
  const rows = [], listeners = new Map(), calls = [];
  const session = { id: 'fixture-session' };
  const engine = {
    config: Object.freeze({ auto, summaryMaxTokens: 9000 }),
    compactIfNeeded(agent, trigger, signal) {
      calls.push({ agent, trigger, signal, receiver: this });
      signal?.throwIfAborted();
      if (this.error) return Promise.reject(this.error);
      return Promise.resolve(this.result ?? null);
    },
    compactRegion() { throw new Error('plugin must not select ranges'); },
    compactManual(agent, signal) { return this.compactIfNeeded(agent, 'manual', signal); },
  };
  const services = { compaction: engine,
    tokenMeter: { measure() { throw new Error('must not measure'); } },
    llm: { resolveModelInfo() { throw new Error('must not resolve'); } } };
  const ctx = { get: name => services[name], on(name, fn) {
    const entries = listeners.get(name) ?? []; entries.push(fn); listeners.set(name, entries);
    return () => { const index = entries.indexOf(fn); if (index >= 0) entries.splice(index, 1); };
  } };
  const agent = { session, ctx };
  services.agents = { list: () => [agent] };
  const original = engine.compactIfNeeded, manual = engine.compactManual;
  const runtime = createRuntime(ctx, { sink: { write: row => rows.push(row) }, ...options }).install();
  const emit = (name, ...args) => Promise.all((listeners.get(name) ?? []).map(fn => fn(...args)));
  return { runtime, engine, original, manual, ctx, agent, rows, calls, services, listeners, emit };
}

test('native pressure, overflow and manual preserve identity, arguments, result and errors', async () => {
  const f = fixture(); const config = f.engine.config;
  try {
    assert.equal(f.engine.compactIfNeeded, f.original); assert.equal(f.engine.compactManual, f.manual);
    assert.equal(f.runtime.attachedEngines, 1); assert.equal(f.calls.length, 0);
    const signal = new AbortController().signal, result = { native: true }; f.engine.result = result;
    for (const trigger of ['pressure', 'context-overflow']) {
      assert.equal(await f.engine.compactIfNeeded(f.agent, trigger, signal), result);
      assert.deepEqual(f.calls.at(-1), { agent: f.agent, trigger, signal, receiver: f.engine });
    }
    assert.equal(await f.engine.compactManual(f.agent, signal), result);
    const error = new Error('PRIVATE_ERROR'); f.engine.error = error;
    await assert.rejects(f.engine.compactIfNeeded(f.agent, 'pressure', signal), value => value === error);
    delete f.engine.error;
    const controller = new AbortController(); const reason = new Error('PRIVATE_ABORT'); controller.abort(reason);
    assert.throws(() => f.engine.compactIfNeeded(f.agent, 'context-overflow', controller.signal), value => value === reason);
    assert.equal(f.engine.config, config); assert.deepEqual(f.rows, []);
  } finally { f.runtime.dispose(); }
  assert.equal(f.engine.compactIfNeeded, f.original);
});

test('auto false and deprecated policy never force compression; next and later listeners run', async () => {
  const f = fixture({ auto: false, options: { policy: { hot: .1, hard: .2 } } });
  try {
    let later = 0;
    f.ctx.on('agent/created', () => { later++; });
    await f.emit('agent/created', { agent: f.agent }); assert.equal(later, 1);
    const hook = f.listeners.get('agent/pre-step')[0];
    const signal = new AbortController().signal;
    assert.equal(await hook({ agent: f.agent, signal }, () => 'continued'), 'continued');
    assert.equal(f.calls.length, 0); assert.equal(f.engine.compactIfNeeded, f.original);
    assert.equal(f.runtime.policy.policyMode, 'native-only');
    assert.deepEqual(f.runtime.policy.deprecatedNonDefaultOptions, ['hot', 'hard']);
  } finally { f.runtime.dispose(); }
});

test('missing optional services and late replacement remain observable without wrappers', async () => {
  const f = fixture();
  try {
    delete f.services.compaction;
    await f.emit('agent/created', { agent: f.agent }); assert.equal(f.runtime.attachedEngines, 0);
    f.services.compaction = f.engine;
    await f.emit('agent/created', { agent: f.agent }); assert.equal(f.runtime.attachedEngines, 1);
    await f.emit('agent/disposed', { agent: f.agent }); assert.equal(f.runtime.attachedEngines, 0);
    assert.equal(f.engine.compactIfNeeded, f.original);
  } finally { f.runtime.dispose(); }
});

test('native event and request ledger schema excludes content, args, errors and fabricated benefit', async () => {
  const f = fixture();
  try {
    const data = { compactionId: 'PRIVATE_ID', error: 'PRIVATE_ERROR', summary: 'PRIVATE_SUMMARY',
      rawOutput: 'PRIVATE_RAW', shadowedTokenCount: 100,
      usage: { inputTokens: 300, outputTokens: 40, private: 'PRIVATE_USAGE', cacheReadTokens: 50 } };
    for (const type of ['compaction/start','compaction/summary','compaction/end','compaction/prune'])
      await f.emit('session/event', f.agent.session, { type, data });
    await f.emit('session/event', f.agent.session, { type: 'assistant/message', data: { ...data, turn: 1, step: 2 } });
    f.runtime.observe({ session_hash: sessionHash(f.agent.session.id), role: 'main', purpose: 'user', body: 'PRIVATE_BODY',
      raw_usage: { prompt_tokens: 100, completion_tokens: 20 }, final_wire_verified: true });
    f.runtime.observe({ role: 'compactor', purpose: 'compaction', raw_usage: { prompt_tokens: 100, extra: 'PRIVATE_USAGE' } });
    assert.ok(f.rows.every(row => row.schema === 2 && row.plugin_version === version && row.policyMode === 'native-only'));
    assert.ok(!JSON.stringify(f.rows).includes('PRIVATE_'));
    const summary = f.rows.find(row => row.status === 'summary');
    assert.deepEqual(summary.summary_usage, { inputTokens: 300, outputTokens: 40, cacheReadTokens: 50 });
    assert.equal(summary.compaction_id, sessionHash('PRIVATE_ID'));
    assert.equal(f.rows.at(-1).usage_redacted, true);
    assert.equal(f.rows.at(-2).role, 'main'); assert.equal(f.rows.at(-2).purpose, 'user');
    assert.ok(!f.rows.some(row => row.record_type === 'compaction-benefit' || row.netBenefit));
  } finally { f.runtime.dispose(); }
});

test('post execute preserves next contracts and passes structured arguments and call ID', async () => {
  let input; const f = fixture({ options: { spiller: { async process(value) { input = value;
    return { changed: true, result: { ...value.result, content: [{ type: 'text', text: 'safe-summary' }] },
      meta: { category: 'search', originalChars: 49000, returnedChars: 12, persisted: true,
        redactions: 1, reason: 'spilled', path: 'PRIVATE_PATH' } };
  } } } });
  try {
    const hook = f.listeners.get('tools/post-execute')[0];
    const exec = { name: 'pwsh', arguments: { path: 'PRIVATE_ARGS' }, callId: 'PRIVATE_CALL_ID', agent: f.agent, signal: new AbortController().signal };
    const result = Object.freeze({ content: Object.freeze([{ type: 'text', text: 'original' }]), isError: true });
    const blocked = { kind: 'block', feedback: [] }; assert.equal(await hook(exec, result, async () => blocked), blocked);
    const value = { kind: 'accept', value: { structured: true } }; assert.equal(await hook(exec, result, async () => value), value);
    assert.equal(input, undefined);
    const contexts = [{ role: 'user', content: [] }];
    const accepted = await hook(exec, result, async () => ({ kind: 'accept', additionalContexts: contexts }));
    assert.equal(accepted.content[0].text, 'safe-summary'); assert.equal(accepted.additionalContexts, contexts);
    assert.equal(input.toolArguments, exec.arguments); assert.equal(input.callId, exec.callId);
    assert.equal(result.content[0].text, 'original'); assert.equal(result.isError, true);
    assert.equal(input.redactOnly,true);
    assert.equal(f.rows.length,0);
    f.listeners.get('tools/result')[0](exec,{...result,...accepted});
    assert.equal(f.rows[0].persisted, true); assert.equal(f.rows[0].source_category, 'search');
    assert.equal(f.rows[0].record_type, 'tool-output'); assert.equal(f.rows[0].changed, true);
    assert.ok(!JSON.stringify(f.rows).includes('PRIVATE_'));
  } finally { f.runtime.dispose(); }
});

test('raw prefix proof includes separators, colon spacing and exact append seam', async () => {
  const { createPrefixProof } = await import('../src/prefix-proof.js');
  const first = createPrefixProof('{"model":"m","messages":[{"x":1},{"x":2}],"tools":[]}');
  const appended = createPrefixProof('{"model":"m","messages":[{"x":1},{"x":2},{"x":3}],"tools":[]}', first);
  assert.equal(appended.pureAppend, true); assert.equal(appended.oldPrefixByteIdentical, true);
  const spaced = createPrefixProof('{"model":"m","messages":[{"x":1}, {"x":2},{"x":3}],"tools":[]}', first);
  assert.equal(spaced.oldMessagesByteIdentical, true); assert.equal(spaced.pureAppend, false);
});

test('localhost wire simulation observes requests without initiating native engine calls', async () => {
  const http = await import('node:http'); const { apply } = await import('../index.js');
  const f = fixture(); f.runtime.dispose(); f.listeners.clear(); const rows = [];
  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume(); req.on('end', () => { requests++;
      res.end('data: '+JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } } })+'\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/chat`;
  try {
    apply(f.ctx, { sink: { write: row => rows.push(row) },
      telemetry: { matchRequest: (input, init) => input === url && init.method === 'POST' ? { route_family: 'workbuddy' } : null } });
    const active = globalThis[Symbol.for('dsh-smart-context.active')];
    for (const purpose of ['user', 'compaction']) {
      const listener = f.listeners.get('llm/stream')[0];
      for await (const _ of listener({ sessionId: f.agent.session.id, model: 'm', provider: 'workbuddy', purpose }, async function*() {
        await (await fetch(url, { method: 'POST', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'PRIVATE_BODY' }] }) })).text(); yield 1;
      })) {}
      await active.telemetry.drain();
    }
    assert.equal(requests, 2); assert.equal(f.calls.length, 0); assert.equal(f.engine.compactIfNeeded, f.original);
    assert.equal(rows.length, 2); assert.ok(rows.every(row => row.final_wire_verified && row.usage_final_wire_verified));
    assert.ok(!JSON.stringify(rows).includes('PRIVATE_BODY')); assert.ok(!rows.some(row => row.netBenefit));
  } finally {
    globalThis[Symbol.for('dsh-smart-context.active')]?.cleanup();
    await new Promise(resolve => server.close(resolve));
  }
});

// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { apply } from '../index.js';
import { createRuntime } from '../src/runtime.js';

const anchor = process.env.DSH_RUNTIME_PACKAGE ?? '';
test('real Cordis accepts optional service injection and disposes cleanly', { skip: !existsSync(anchor) }, async () => {
  const { Context } = createRequire(anchor)('@deepseek-ai/cordis');
  const ctx = new Context();
  const fiber = await ctx.plugin({ name: 'smart-context-host-check', apply });
  try {
    assert.equal(globalThis[Symbol.for('dsh-smart-context.active')]?.version, '0.6.0');
  } finally { await fiber.dispose(); }
  assert.equal(globalThis[Symbol.for('dsh-smart-context.active')], undefined);
});

// Keep the real registry's scope ancestry and serviceFor implementation. Only
// its unrelated loader/session persistence initialization is omitted here.
async function scopedHost() {
  const require = createRequire(anchor);
  const { Context } = require('@deepseek-ai/cordis');
  const { AgentPresetRegistry } = require('@deepseek-ai/dsh-agent-preset-registry');
  const { createScope } = require('@deepseek-ai/dsh-scope');
  const root = new Context(), presetKey = {}, agentKey = {};
  const preset = createScope(root.isolate('compaction').isolate('tokenMeter').isolate('llm'), presetKey);
  const agentScope = createScope(root, agentKey, { parent: presetKey });
  await preset.ctx.fiber; await agentScope.ctx.fiber;
  const presets = Object.create(AgentPresetRegistry.prototype);
  Object.assign(presets, { owner: root, generations: new Map([[presetKey, { mount: { fiber: preset.ctx.fiber } }]]) });
  const registry = await root.plugin({ apply(ctx) { ctx.provide('agentPresets', presets); } });
  const rows = [], agent = { ctx: agentScope.ctx, session: { id: 'cordis-fixture', requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture' } }) } };
  let runtime;
  const plugin = await root.plugin({ apply(ctx) {
    runtime = createRuntime(ctx, { sink: { write(row) { rows.push(row); } } }).install();
  } });
  return { root, preset, agent, runtime, rows, async close() {
    runtime.dispose(); await plugin.dispose(); await registry.dispose();
    await agentScope.dispose(); await preset.dispose();
  } };
}

test('real Cordis creation with no optional services never reads guarded properties', { skip: !existsSync(anchor) }, async () => {
  const f = await scopedHost();
  try {
    assert.throws(() => f.agent.ctx.compaction, /without inject/);
    await f.root.serial('agent/created', { agent: f.agent });
    const result = await f.root.waterfall('agent/pre-step', { agent: f.agent, signal: new AbortController().signal }, () => 'continued');
    assert.equal(result, 'continued'); assert.equal(f.runtime.attachedEngines, 0);
  } finally { await f.close(); }
});

test('real Cordis preset lookup observes late engine without forcing pressure or changing methods', { skip: !existsSync(anchor) }, async () => {
  const f = await scopedHost();
  const engine = { config: { auto: false }, calls: 0, async compactIfNeeded() { this.calls++; return null; } };
  const original = engine.compactIfNeeded;
  try {
    await f.root.serial('agent/created', { agent: f.agent });
    assert.equal(f.runtime.attachedEngines, 0);
    await f.preset.ctx.plugin({ apply(ctx) {
      ctx.provide('compaction', engine);
      ctx.provide('tokenMeter', { measure: () => ({ totalTokens: 1000 }) });
      ctx.provide('llm', { resolveModelInfo: async () => ({ context: { contextWindow: 1000000 } }) });
    } });
    assert.equal(f.agent.ctx.get('compaction'), undefined);
    let initialized = false;
    const off = f.root.on('agent/created', () => { initialized = true; }, { global: true });
    try {
      assert.equal(await f.root.serial('agent/created', { agent: f.agent }), undefined);
      assert.equal(initialized, true, 'later initialization listeners must run after engine attachment');
    } finally { off(); }
    await f.root.waterfall('agent/pre-step', { agent: f.agent, signal: new AbortController().signal }, () => 'continued');
    assert.equal(f.runtime.attachedEngines, 1); assert.equal(engine.compactIfNeeded, original);
    assert.equal(engine.calls, 0); assert.equal(f.rows.length, 0);
    await f.root.serial('agent/disposed', { agent: f.agent });
    assert.equal(engine.compactIfNeeded, original); assert.equal(f.runtime.attachedEngines, 0);
  } finally { await f.close(); }
});

for (const missing of ['tokenMeter', 'llm']) test(`real Cordis missing ${missing} safely delegates native pressure`, { skip: !existsSync(anchor) }, async () => {
  const f = await scopedHost();
  const engine = { config: { auto: false }, calls: 0, async compactIfNeeded() { this.calls++; return null; } };
  const original = engine.compactIfNeeded;
  try {
    await f.preset.ctx.plugin({ apply(ctx) {
      ctx.provide('compaction', engine);
      if (missing !== 'tokenMeter') ctx.provide('tokenMeter', { measure: () => { throw new Error('must not measure'); } });
      if (missing !== 'llm') ctx.provide('llm', { resolveModelInfo: () => { throw new Error('must not resolve'); } });
    } });
    await f.root.serial('agent/created', { agent: f.agent });
    assert.equal(f.runtime.attachedEngines, 1);
    await engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
    assert.equal(engine.calls, 1);
    f.runtime.dispose(); assert.equal(engine.compactIfNeeded, original);
  } finally { await f.close(); }
});

test('real Cordis shared preset engine survives one agent and follows provider replacement', { skip: !existsSync(anchor) }, async () => {
  const f = await scopedHost();
  const second = { ctx: f.agent.ctx, session: { ...f.agent.session, id: 'cordis-second' } };
  const makeEngine = () => ({ config: { auto: false }, async compactIfNeeded() { return null; } });
  const first = makeEngine(), replacement = makeEngine();
  const firstMethod = first.compactIfNeeded, replacementMethod = replacement.compactIfNeeded;
  try {
    const provider = await f.preset.ctx.plugin({ apply(ctx) { ctx.provide('compaction', first); } });
    await f.root.serial('agent/created', { agent: f.agent });
    await f.root.serial('agent/created', { agent: second });
    assert.equal(f.runtime.attachedEngines, 1);
    await f.root.serial('agent/disposed', { agent: second });
    assert.equal(first.compactIfNeeded, firstMethod);
    await provider.dispose();
    await f.preset.ctx.plugin({ apply(ctx) { ctx.provide('compaction', replacement); } });
    await f.root.waterfall('agent/pre-step', { agent: f.agent, signal: new AbortController().signal }, () => 'continued');
    assert.equal(first.compactIfNeeded, firstMethod);
    assert.equal(replacement.compactIfNeeded, replacementMethod);
    assert.equal(f.runtime.attachedEngines, 1);
    f.runtime.dispose(); assert.equal(replacement.compactIfNeeded, replacementMethod);
  } finally { await f.close(); }
});

// Exercise the installed native algorithms with an empty isolated session and
// a model-free pruner. No provider, persistence, or user session is involved.
test('installed native backend retains pre-pruner, overflow, idle manual and cancellation semantics', { skip: !existsSync(anchor) }, async () => {
  const { BasicCompactionEngine } = createRequire(anchor)('@deepseek-ai/dsh-compaction-basic');
  const order = [], hooks = new Map(); let total = 900000;
  const engine = Object.create(BasicCompactionEngine.prototype);
  const meter = { measure() { order.push('measure'); return { totalTokens: total, nodes: [] }; } };
  const pruner = { pruneSession() { order.push('prune'); total = 10; } };
  const context = {
    tokenMeter: meter,
    llm: { async resolveModelInfo() { order.push('native-model-info'); return { context: { contextWindow: 1000000 } }; } },
    get(name) { return { compaction: engine, toolResultPruner: pruner }[name]; },
    on(name, fn) { hooks.set(name, fn); return () => hooks.delete(name); },
  };
  Object.defineProperties(engine, {
    ctx: { value: context },
    config: { value: Object.freeze({ auto: false, thresholdRatio: .8, headroomTokens: 65536,
      retainRatio: .16, maxTokens: 65536, compactionRetries: 1, maxOverflowRetries: 1, modelPolicies: [] }) },
  });
  const session = { id: 'native-algorithm-fixture', seq: 0, surface: { nodes: [] },
    requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture' } }) };
  const agent = { ctx: context, session, runMaintenance(task) { order.push('maintenance'); return task(new AbortController().signal); } };
  const runtime = createRuntime(context, { sink: { write() {} } }).install();
  const pressure = engine.compactIfNeeded, manual = engine.compactNow, region = engine.compactRegion;
  try {
    await hooks.get('agent/created')({ agent });
    assert.equal(runtime.attachedEngines, 1); assert.deepEqual(order, []);
    const signal = new AbortController().signal;
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal), null);
    assert.deepEqual(order, ['measure', 'native-model-info', 'prune', 'measure']);
    order.length = 0;
    assert.equal(await engine.compactIfNeeded(agent, 'context-overflow', signal), null);
    assert.deepEqual(order, ['prune', 'measure']);
    order.length = 0;
    assert.equal(await engine.compactNow(agent, signal), null);
    assert.deepEqual(order, ['maintenance', 'measure']);
    const controller = new AbortController(); const error = new Error('cancelled fixture'); controller.abort(error);
    assert.throws(() => engine.compactNow(agent, controller.signal), value => value === error);
    assert.equal(engine.compactIfNeeded, pressure); assert.equal(engine.compactNow, manual); assert.equal(engine.compactRegion, region);
    order.length = 0;
    assert.equal(await hooks.get('agent/pre-step')({ agent, signal }, () => 'next'), 'next');
    assert.deepEqual(order, []);
  } finally { runtime.dispose(); }
  assert.equal(engine.compactIfNeeded, pressure); assert.equal(engine.config.maxTokens, 65536);
});

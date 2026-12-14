// SPDX-License-Identifier: MIT
import { createStatus } from './src/http.js';
import { createRuntime } from './src/runtime.js';
import { createTelemetry } from './src/telemetry.js';

export const name = 'smart-context';
import { version } from './src/version.js';
export { version };
export function apply(ctx, config = {}) {
  if (config.enabled === false) return;
  const key = Symbol.for('dsh-smart-context.active');
  if (globalThis[key]) throw new Error('smart-context already active');
  const runtime = createRuntime(ctx, { ...config,
    latestWire: id => telemetry.evidenceForSession(id),
    resetWire: (id,reason) => telemetry.invalidate(id,reason),
    onAttempt: (id,frame) => telemetry.frame(id,frame) });
  const telemetry = createTelemetry({ ...config.telemetry, onRecord: row => runtime.observe(row) });
  let disposed = false, off;
  const cleanup = () => {
    if (disposed) return; disposed = true;
    try { if (typeof off === 'function') off(); } catch {}
    telemetry.dispose(); runtime.dispose();
    if (globalThis[key]?.runtime === runtime) delete globalThis[key];
  };
  try {
    runtime.install(); telemetry.install();
    off = ctx.on('llm/stream', (options, next) => telemetry.wrapStream(options, next), { global: true });
    ctx.effect?.(() => cleanup, 'smart-context.runtime');
    ctx.on('dispose', cleanup);
    globalThis[key] = { runtime, telemetry, version, cleanup };
    ctx.inject?.(['webServer'], webCtx => {
      for (const route of createStatus(runtime,config,()=>!disposed)) {
        webCtx.effect(() => webCtx.webServer.register(route), 'smart-context:'+route.path);
      }
    });
  } catch (error) { cleanup(); throw error; }
}

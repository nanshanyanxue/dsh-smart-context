// SPDX-License-Identifier: MIT
import { createReport } from './checks.js';

export const validId = value => typeof value === 'string' && /^[\w.:-]{1,192}$/.test(value);
export function createController(ctx, sessions, { leaseMs=120000, now=Date.now }={}) {
  let current = null, revision = 0, closed = false;
  const live = id => validId(id) ? sessions.get(id) : undefined;
  function stop() {
    const state = current;
    if (!state) return;
    current = null;
    clearTimeout(state.timer);
    revision++;
    // Invalidate even callbacks that the host has already queued for delivery.
    state.report = state.session = null;
    for (const off of state.off.splice(0)) {
      try { void Promise.resolve(off()).catch(() => {}); } catch {}
    }
  }
  function expire() {
    if (current && (current.until<=now() || live(current.session.id)!==current.session)) stop();
  }
  function renew(state) {
    state.until=now()+leaseMs;
    if (state.timer) state.timer.refresh();
    else {
      state.timer=setTimeout(()=>{ if(current===state) stop(); },leaseMs);
      state.timer.unref?.();
    }
  }
  function status(id, heartbeat=false) {
    expire();
    const mine = !!current && current.session === live(id);
    const visible = current && (mine || id === undefined);
    if (visible && heartbeat) renew(current);
    return { revision, active: !!current, mine, available: !closed && !!live(id),
      since: visible ? current.since : null, report: visible ? current.report.snapshot() : null };
  }
  function change(op, id, expected) {
    const before = status(id);
    if (closed) return { error:'disposed' };
    if (expected !== revision) return { error:'stale' };
    if (op === 'off') {
      if (current && id !== undefined && !before.mine) return { error:'different-session' };
      stop();
    } else if (op === 'on') {
      if (!before.available) return { error:'not-live' };
      if (current && !before.mine) return { error:'different-session' };
      if (!current) {
        const next = { session: live(id), since: now(), report:createReport(), off:[] };
        try {
          for (const [type, callback] of [
            ['session/event', (session, event) => {
              if (next !== current || session !== next.session) return;
              expire();
              if (next === current) next.report.record(event);
            }],
            ['session/disposed', session => {
              if (next === current && session === next.session) stop();
            }],
          ]) {
            const off = ctx.on(type, callback, { global:true });
            if (typeof off !== 'function') throw Error('missing disposer');
            next.off.push(off);
          }
        } catch {
          for (const off of next.off) { try { void Promise.resolve(off()).catch(() => {}); } catch {} }
          return { error:'registration-failed' };
        }
        current = next;
        renew(next);
        revision++;
      }
    } else return { error:'invalid' };
    return status(id);
  }
  return { status, change, instance:live, dispose() { closed = true; stop(); } };
}

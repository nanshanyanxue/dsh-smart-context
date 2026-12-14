// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { createController } from '../src/controller.js';
import { apply } from '../index.js';

const anchor = process.env.DSH_RUNTIME_PACKAGE ?? '';
test('real Cordis and DSH sessions publish only live changes and release the current scope', { skip:!existsSync(anchor) }, async () => {
  const require = createRequire(anchor);
  const { Context } = require('@deepseek-ai/cordis');
  const { SessionStore } = require('@deepseek-ai/dsh-session');
  const root = new Context();
  const store = await root.plugin(SessionStore);
  let a,b,c;
  const plugin = await root.plugin({ inject:['sessions'], apply(ctx) {
    c = createController(ctx, ctx.sessions);
    ctx.effect(() => () => c.dispose());
  } });
  const sessionOwner = await root.plugin({ inject:['sessions'], apply(ctx) {
    a = ctx.sessions.create();
    b = ctx.sessions.create();
  } });
  try {
    assert.ok(a?.id);
    const record = session => session.append('tool/call',{turn:1,step:2,name:'write',arguments:'{}',callId:'id'});
    record(a);
    assert.equal(c.change('on',a.id,0).mine,true);
    record(a); record(b);
    assert.equal(c.status().report.events,1);
    assert.equal(c.status().report.counts.scope,1);
    assert.equal(c.change('off',a.id,1).active,false);
    record(a);
    assert.equal(c.change('on',a.id,2).report.events,0);
    await sessionOwner.dispose();
    assert.equal(c.status().active,false);
  } finally {
    await sessionOwner.dispose(); await plugin.dispose(); await store.dispose();
  }
});
test('Cordis late service registration, plugin unload and reload', { skip:!existsSync(anchor) }, async () => {
  const { Context } = createRequire(anchor)('@deepseek-ai/cordis');
  const root = new Context();
  const routes = new Map();
  const host = await root.plugin({ apply(ctx) {
    ctx.provide('sessions',new Map());
    ctx.provide('webServer',{register(row) {
      routes.set(row.path,row.handler);
      return () => routes.delete(row.path);
    }});
  } });
  try {
    for(let i=0;i<3;i++){
      const plugin = await root.plugin({ name:'purge-audit', apply });
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(routes.size,1);
      await plugin.dispose(); assert.equal(routes.size,0);
    }
  } finally { await host.dispose(); }
});

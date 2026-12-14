// SPDX-License-Identifier: MIT
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { validId } from './controller.js';
import { selfTest } from './checks.js';

export const path = '/plugins/dsh-purge-audit/control';
export function trusted(req) {
  const { host, origin, 'sec-fetch-site':site } = req.headers;
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return false;
  if (typeof host !== 'string' || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host)) return false;
  if (site && site !== 'same-origin') return false;
  if (origin !== undefined || req.method !== 'GET') {
    const scheme = req.socket.encrypted ? 'https' : 'http';
    if (origin !== scheme + '://' + host) return false;
  }
  return req.headers['x-dsh-audit'] === 'local';
}
function authorized(input, secret) {
  return typeof input === 'string' && /^[a-f0-9]{64}$/.test(input)
    && timingSafeEqual(Buffer.from(input,'hex'), secret);
}
export function controlRoute(controller) {
  // A recycled textual session ID must not authorize a new object. Keys
  // are never persisted and old instances live only as weak references.
  const panelKey = randomBytes(32), keys = new WeakMap();
  function keyFor(id) {
    if (id === undefined) return panelKey;
    const owner=controller.instance(id);
    if (!owner) return null;
    if (!keys.has(owner)) keys.set(owner, randomBytes(32));
    return keys.get(owner);
  }
  const read = id => ({ ...controller.status(id,true), key:keyFor(id)?.toString('hex') ?? '' });
  return async (req, res) => {
    const reply = (code, data) => {
      res.statusCode = code;
      res.setHeader('content-type','application/json; charset=utf-8');
      res.setHeader('cache-control','no-store');
      res.setHeader('x-content-type-options','nosniff');
      res.setHeader('cross-origin-resource-policy','same-origin');
      res.end(JSON.stringify(data));
    };
    const reject = (code, error) => reply(code, { error });
    if (!trusted(req)) return reject(403,'untrusted');
    const id = req.headers['x-dsh-session'];
    const panel = req.headers['x-dsh-view'] === 'panel';
    if (panel ? id !== undefined : req.headers['x-dsh-view'] !== 'session' || !validId(id)) return reject(400,'invalid-session');
    if (req.method === 'GET') return reply(200, read(id));
    if (req.method !== 'POST') return reject(405,'method');
    const secret=keyFor(id);
    if (!secret || !authorized(req.headers['x-dsh-key'], secret)) return reject(403,'expired');
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) return reject(415,'content-type');
    if (Number(req.headers['content-length']) > 512) return reject(413,'size');
    let body;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 512) return reject(413,'size');
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { return reject(400,'invalid'); }
    if (!body || !['on','off','check'].includes(body.op) || !Number.isSafeInteger(body.revision)
      || Object.keys(body).some(key => !['op','revision'].includes(key))) return reject(400,'invalid');
    if (keyFor(id)!==secret) return reject(409,'stale');
    if (panel && body.op === 'on' || !panel && body.op === 'check') return reject(403,'wrong-view');
    if (body.op === 'check') return reply(200, { ...read(id), checks:selfTest() });
    const result = controller.change(body.op, id, body.revision);
    if (result.error) return reject(result.error === 'registration-failed' ? 503 : 409,result.error);
    return reply(200, read(id));
  };
}

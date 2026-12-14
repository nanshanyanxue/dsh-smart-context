// SPDX-License-Identifier: MIT
import { version } from './version.js';
import { preferences,effectivePolicy } from './settings.js';
export const prefix='/plugins/dsh-smart-context';
export function createStatus(runtime,config,active) {
  function status() {
    const policy=runtime.policy;
    const options = config.efficiency ?? {};
    return { name:'dsh-smart-context',version,enabled:active(),
      nativeEnginesAttached:runtime.attachedEngines,backendMode:'host-native',
      nativeControllerUntouched:true,engineMethodsUntouched:true,deprecatedKeys:policy.deprecatedOptions,
      policyMode:policy.policyMode,transport:'undici-diagnostics-channel',
      efficiency:effectivePolicy(options),preferences:preferences(options),redactionIndependent:true,
      wireObservationOnly:true,compactionBackend:'native',telemetryBodyPersisted:false,
      independentWirePresent:Boolean(globalThis[Symbol.for('dsh-wire-telemetry.active')]),policy };
  }
  function handler(detail) {
    return (req,res) => {
      const send = (code,data) => {
        res.statusCode=code;
        res.setHeader('content-type','application/json; charset=utf-8');
        res.setHeader('cache-control','no-store');
        res.setHeader('x-content-type-options','nosniff');
        res.setHeader('cross-origin-resource-policy','same-origin');
        res.end(JSON.stringify(data));
      };
      const {host,origin,'sec-fetch-site':site}=req.headers;
      const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
      const scheme=req.socket?.encrypted ? 'https://' : 'http://';
      if (!local || req.method !== 'GET' || typeof host !== 'string' ||
          !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host) ||
          (site && !['none','same-origin'].includes(site)) || (origin && origin !== scheme+host) ||
          (detail && req.headers['x-smart-context'] !== 'local')) return send(403,{error:'request-not-trusted'});
      const key=req.headers['x-smart-session'];
      if (key !== undefined && (typeof key !== 'string' || !/^[a-f0-9]{12}$/.test(key))) return send(400,{error:'invalid-key'});
      send(200,detail ? { ...status(), ...runtime.overview(key) } : status());
    };
  }
  return [{kind:'exact',path:prefix+'/status',handler:handler(false)},
    {kind:'exact',path:prefix+'/overview',handler:handler(true)}];
}

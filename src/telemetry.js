// SPDX-License-Identifier: MIT
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createGunzip,createInflate,createBrotliDecompress} from 'node:zlib';
import {createFinalWireObserver} from './wire/final-wire.js';
import {createWorkBuddyLink} from './wire/workbuddy.js';
import {createSSEObserver,cacheStats,matchRequest} from './wire/sse.js';
import {createEvidence,inputShape} from './wire/evidence.js';
import { counters } from './usage.js';
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,12);
const clean=s=>typeof s==='string'&&/^[\w./:+-]{1,160}$/.test(s)&& !/^(sk-|gh[pousr]_|github_pat_|eyJ|bearer)/i.test(s)?s:null;
export function createTelemetry(options={}) {
 const limits={maxInflight:256,maxResponseBytes:33554432,maxEntries:64,...options.limits};
 const als=new AsyncLocalStorage(),inflight=new Map(),pending=new Set(),decoders=new Set();
 const evidence=createEvidence(limits);
 let disposed=false,queued=0,overflow=0;
 const link=createWorkBuddyLink({current:()=>als.getStore(),limit:limits.maxInflight,
   live:s=>!disposed && !s.released && !s.ended && inflight.get(s.key)===s,interrupt:evidence.interrupt});
 const owner=hop=>hop===undefined?als.getStore():hop?.stream;
 const track=p=>{pending.add(p);p.finally(()=>pending.delete(p)).catch(()=>{});};
 const wire=createFinalWireObserver({limits,matchRequest:options.matchRequest??matchRequest,
 onDrop:()=>evidence.dropped(owner(link.active())),
 onRequest:({start,info})=>{
  const hop=link.active(), local=owner(hop);
  evidence.sent(local);
  return {start,ts:new Date().toISOString(),req_id:randomUUID(),local,hop,
    // A released stream may still be sending. It blocks ambiguous attribution
    // until it exits, but can never itself be selected as the sole candidate.
    snapshot:local||hop===null?[]:[...inflight.values()],overflow:overflow>0,parser:createSSEObserver(limits,start,info.protocol)};
 },
 onBodyComplete:({context:c,bytes,envelope,info,verified})=>{
  if(!verified||!bytes)return;
  const body=envelope.body,model=clean(body.model);
  const routeMatches=x=>{
    const provider=x?.provider??'';
    if(info.route_family==='deepseek')return /^deepseek/.test(provider);
    if(info.route_family!=='workbuddy')return false;
    if(info.endpoint?.startsWith('copilot.tencent.com/'))return provider==='workbuddy';
    if(info.endpoint?.startsWith('www.workbuddy.ai/'))return provider==='workbuddy-ai';
    return /^workbuddy/.test(provider);
  };
  const candidates=c.snapshot.filter(x=>x.model===model && routeMatches(x));
  const local=model && c.local?.model===model && !c.local.released && c.local.session &&
    (!c.hop || (info.route_family==='workbuddy' && routeMatches(c.local) && !c.local.ended)) ? c.local:null;
  if(c.hop && !local)evidence.interrupt(c.local,'unattributed');
  const only=candidates.length===1 ? candidates[0] : null;
  const inferred=model && !c.local && !c.overflow && !overflow && only && !only.released &&
    inflight.get(only.key)===only ? only : null;
  const identity=local??inferred;
  c.session=identity?.session; c.purpose=identity?.purpose??'unknown';
  c.record={model,route_family:info.route_family,protocol:info.protocol??'chat',provider:clean(identity?.provider),
    session_hash:c.session?hash(c.session):null,purpose:c.purpose,body_bytes:bytes.length,
    messages_count:Array.isArray(body.messages)?body.messages.length:null,
    session_source:local?'als':identity?'single-inflight':'unattributed'};
  if(!local) for(const candidate of candidates)evidence.interrupt(candidate,'unattributed');
  if(local && !routeMatches(local))evidence.interrupt(local,'provider');
  if(local && c.purpose==='user') {
    if(c.start>=local.started)c.record.stream_to_request_ms=c.start-local.started;
    if(c.hop && c.start>=c.hop.at && c.hop.at>=local.started)c.record.loopback_to_request_ms=c.start-c.hop.at;
    c.record.input_shape=inputShape(envelope);
    evidence.stage(c,envelope,info);
  }
 },
 onResponseChunk:({context:c,chunk,at,encoding})=>{
  if(c.failure)return;
  if(encoding==='identity'){c.parser.push(chunk,at);return;}
  if(!['gzip','br','deflate'].includes(encoding)){c.failure='unsupported_encoding';return;}
  if(!c.decoder){const d=c.decoder=encoding==='gzip'?createGunzip():encoding==='br'?createBrotliDecompress():createInflate();decoders.add(d);c.bytes=0;
   c.done=new Promise(resolve=>{const finish=()=>{decoders.delete(d);resolve();};d.once('close',finish);d.once('end',finish);d.on('error',()=>{c.failure='decompression_error';finish();});});
   d.on('data',data=>{try{c.bytes+=data.length;if(c.bytes>limits.maxResponseBytes){c.failure='decompression_budget';d.destroy();return;}c.parser.push(data,performance.now());}catch{c.failure='observer_error';d.destroy();}});
  }
  if(queued+chunk.length>limits.maxResponseBytes){c.failure='decompression_queue_budget';c.decoder.destroy();return;}
  const copy=Buffer.from(chunk);queued+=copy.length;c.decoder.write(copy,()=>{queued=Math.max(0,queued-copy.length);});
 },
 onComplete:v=>track((async()=>{const c=v.context;if(c.decoder){c.decoder.end();await c.done;}if(disposed)return;
  const stats=c.parser.finish(performance.now());if(c.failure||v.observation!=='complete'){stats.raw_usage=null;stats.usage_redacted=true;}
  const supported=['identity','gzip','br','deflate'].includes(v.response_encoding);
  const observation=c.failure?(c.failure.includes('budget')?'budget':'error'):v.observation!=='complete'?v.observation:stats.observation??'complete';
  const valid=v.verified&&v.http_status>=200&&v.http_status<300&&observation==='complete'&&supported&&!stats.usage_redacted&&counters(stats.raw_usage).valid;
  const record={ts:c.ts,req_id:c.req_id,pid:process.pid,...c.record,attempt:v.attempt,
    dropped_observations:v.dropped_observations,final_wire_verified:v.verified,http_status:v.http_status,
    ...stats,observation,observation_reason:c.failure??(v.observation!=='complete'?v.observation_reason:stats.observation_reason??v.observation_reason),
    usage_final_wire_verified:valid,
    usage_source:supported?(v.response_encoding==='identity'?'undici-response-chunks':'undici-response-chunks-decompressed'):null,
    verification_reason:v.verification_reason,prefix_basis:'raw-http-body',
    validated_user_usage:valid&&c.purpose==='user'&&Boolean(c.session),
    ...cacheStats(valid?stats.raw_usage:null),total_ms:Math.max(0,performance.now()-v.start)};
  evidence.complete(c,record);
  try{await options.onRecord?.(record);}catch{}
 })())});
 function wrapStream(o,next){
  const identity={session:typeof(o.sessionId??o.sessionID)==='string'?(o.sessionId??o.sessionID):null,
    model:clean(o.model),provider:clean(o.provider),
    purpose:o.purpose==='compaction'?'compaction':['session-title','title'].includes(o.purpose)?'title':
      o.purpose===undefined||['user','conversation'].includes(o.purpose)?'user':'other'};
  if (!disposed && identity.purpose==='user') identity.generation=evidence.generation(identity.session);
  return {[Symbol.asyncIterator](){
    const id=Symbol(),context={...identity,key:id};
    let iterator,active=false,ended=false,over=false;
    const finish=ok=>{
      if(ended)return;
      ended=true;inflight.delete(id);
      if(over){overflow--;over=false;}
      evidence.end(context,ok);
    };
    // DSH publishes the native attempt start between constructing the
    // iterable and pulling its first item. Bind at first pull.
    const invoke=(method,args)=>als.run(context,async()=>{
      try {
        if(!active&&!ended&&!disposed){
          active=true;context.started=performance.now();evidence.begin(context);
          if(inflight.size<limits.maxInflight)inflight.set(id,context);
          else{over=true;overflow++;evidence.interrupt(context,'overflow');}
        }
        if(!iterator)iterator=next()[Symbol.asyncIterator]();
        const fn=iterator[method];
        if(!fn){finish(false);if(method==='throw')throw args[0];return {done:true,value:args[0]};}
        const result=await fn.apply(iterator,args);
        if(result.done||method!=='next')finish(method==='next');
        return result;
      }catch(e){finish(false);throw e;}
    });
    return {next:(...a)=>invoke('next',a),return:(...a)=>invoke('return',a),
      throw:(...a)=>invoke('throw',a),[Symbol.asyncIterator](){return this;}};
  }};
 }
 return {
  install(){if(!disposed){link.install();wire.install();}return this;},
  dispose(){disposed=true;link.dispose();wire.dispose();for(const d of decoders)d.destroy();decoders.clear();inflight.clear();evidence.dispose();},
  wrapStream,lastForSession:evidence.lastForSession,evidenceForSession:evidence.evidenceForSession,
  frame:(id,f)=>{if(!disposed)evidence.frame(id,f);},
  invalidate:(id,reason)=>{
    if(disposed)return;
    for(const context of inflight.values()) if(context.session===id) context.released=true;
    evidence.invalidate(id,reason);
  },
  async drain(){while(pending.size)await Promise.allSettled([...pending]);}
 };
}

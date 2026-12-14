// SPDX-License-Identifier: MIT
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {channel} from 'node:diagnostics_channel';
import {AsyncLocalStorage} from 'node:async_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {createWorkBuddyLink} from '../src/wire/workbuddy.js';
import {createTelemetry} from '../src/telemetry.js';
import {inputShape} from '../src/wire/evidence.js';
import {readEnvelope} from '../src/wire/envelope.js';
import {createOverview} from '../src/overview.js';
import {measureEfficiency} from '../src/efficiency-stats.js';

const emit=(type,data)=>channel('undici:'+type).publish(data);
const chat=channel('dsh-workbuddy-connect:loopback-chat-v1');
const socket=(n,extra={})=>({localPort:n,remotePort:49152,localAddress:'127.0.0.1',
  remoteAddress:'127.0.0.1',bytesWritten:0,...extra});
const identify=(s,fn)=>chat.runStores({serverPort:s.remotePort,clientPort:s.localPort},fn);
function connect(n,extra) {
  const s=socket(n,extra);
  emit('client:connected',{socket:s});
  return s;
}
function created(extra) {
  const request={origin:'http://127.0.0.1:49152',method:'POST',path:'/v1/chat/completions',...extra};
  emit('request:create',{request});return request;
}
function send(s,request=created()){
  emit('client:sendHeaders',{request,socket:s});
  s.bytesWritten+=128;
  return request;
}
const id=n=>({provider:'workbuddy',key:n});
function fixture(t,settings={}) {
  let caller;
  const retries=[];
  const link=createWorkBuddyLink({current:()=>caller,live:r=>!r.ended,interrupt:(stream,reason)=>retries.push([stream.key,reason]),...settings});
  link.install();t.after(()=>link.dispose());
  return {link,retries,set(x){caller=x;},claim:s=>identify(s,()=>link.active()?.stream?.key)};
}

test('claim before awaiting other services, no ambient or cross-session identity on reversed completion',async t=>{
  const f=fixture(t),a=connect(1),b=connect(2);
  f.set(id(1));const first=created();
  f.set(id(2));const second=created();
  f.set(id(3)); // re-used sender resource has the wrong ambient caller
  send(a,first);send(b,second);
  const bind=s=>identify(s,()=>AsyncLocalStorage.bind(()=>f.link.active()?.stream.key));
  const fn1=bind(a),fn2=bind(b);
  assert.equal(f.link.active(),undefined);
  await Promise.resolve();
  assert.deepEqual([fn2(),fn1()],[2,1]);assert.equal(f.claim(a),undefined);
  send(a);emit('request:trailers',{request:first});assert.equal(f.claim(a),3);
  assert.equal(f.link.active(),undefined);
});
test('same-socket pipeline including unknown callers cannot overwrite the earlier ticket',t=>{
  const f=fixture(t);
  for(const first of [undefined,id(1)]){
    const a=connect(3);
    f.set(first);const initial=send(a);
    f.set(id(2));send(a);
    emit('request:error',{request:initial});
    assert.equal(f.claim(a),undefined);assert.equal(f.claim(a),undefined);
    send(a);assert.equal(f.claim(a),undefined);
  }
});
test('install and reload do not claim old sockets or requests already queued outside observation',t=>{
  const missing=created(),old=connect(4);
  const f=fixture(t);
  f.set(id(1));
  send(old);assert.equal(f.claim(old),undefined);
  const preexisting=connect(5,{bytesWritten:64});
  send(preexisting);assert.equal(f.claim(preexisting),undefined);
  const crossed=connect(6);send(crossed,missing);send(crossed);
  assert.equal(f.claim(crossed),undefined);
  const fresh=connect(7);send(fresh);
  f.link.dispose();f.link.dispose();
  const g=fixture(t);g.set(id(2));send(fresh);
  assert.equal(g.claim(fresh),undefined);
  const newer=connect(8);send(newer);
  assert.equal(g.claim(newer),2);
});
test('a blocked event loop cannot extend the claim window',t=>{
  const f=fixture(t,{timeout:1});f.set(id(8));
  const s=connect(8);send(s);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
  assert.equal(f.claim(s),undefined);
});
test('failed, expired, reused, wrong-path, detached and remote claims cannot become local evidence',async t=>{
  const f=fixture(t,{limit:1,timeout:10});
  const caller=id(9);f.set(caller);
  for(const extra of [{remoteAddress:'::1'},{localAddress:'10.0.0.1'},{destroyed:true},{localPort:-2},{remotePort:42}]) {
    const s=connect(9,extra);send(s);assert.equal(f.claim(s),undefined);
  }
  for(const extra of [{path:'/v1/models'},{origin:'https://127.0.0.1:49152'},{method:'GET'}]){
    const s=connect(10);send(s,created(extra));assert.equal(f.claim(s),undefined);
  }
  const a=connect(11),b=connect(12);send(a);send(b);
  assert.equal(f.claim(b),undefined);
  await delay(30);assert.equal(f.claim(a),undefined);
  const c=connect(13);const failed=send(c);
  emit('request:error',{request:failed});assert.equal(f.claim(c),undefined);
  assert.ok(f.retries.some(([k,reason])=>k===9 && reason==='retry'));
  f.retries.length=0; f.set(id(9));
  const d=connect(14);const retry=send(d);send(d,retry);
  assert.deepEqual(f.retries,[[9,'retry']]);assert.equal(f.claim(d),undefined);
  const e=connect(15);f.set(caller);send(e);caller.ended=true;
  assert.equal(f.claim(e),undefined);
  const g=connect(16);f.set({provider:'deepseek',key:7});send(g);
  assert.equal(f.claim(g),undefined);
});

test('confirmed hop requires the active model and region, never borrow the remaining session',async t=>{
  const rows=[],telem=createTelemetry({onRecord:r=>rows.push(r)}).install();t.after(()=>telem.dispose());
  let step=0;
  async function sample({provider='workbuddy',model='fixture',mismatch=false,retire=false,unknown=false,retry=false}){
    const sessionId='PRIVATE_SESSION',s=connect(20);
    const stream=telem.wrapStream({provider,sessionId,model},async function*(){
      if(retry) {
        const req=send(connect(19));
        emit('request:error',{request:req});
      }
      send(s); yield 0;
    })[Symbol.asyncIterator]();
    const frame={attemptId:'s'+(++step),turn:1,step};
    telem.frame(sessionId,{type:'start',...frame});
    await stream.next();
    if(retire)telem.invalidate(sessionId,'release');
    identify(unknown?socket(21):s,()=>{
      const request=created({origin:'https://copilot.tencent.com',path:'/v2/chat/completions'});
      const chunk=Buffer.from(JSON.stringify({model:mismatch?'different':model,messages:[]}));
      emit('client:sendHeaders',{request,headers:'content-length: '+chunk.length+'\r\n'});
      emit('request:bodyChunkSent',{request,chunk});emit('request:bodySent',{request});
      emit('request:headers',{request,response:{statusCode:200,headers:[]}});
      emit('request:bodyChunkReceived',{request,chunk:Buffer.from('{"usage":{"prompt_tokens":8,"completion_tokens":2}}')});
      emit('request:trailers',{request});
    });
    await stream.next();await telem.drain();
    telem.frame(sessionId,{type:'end',...frame,outcome:{kind:'committed',eventType:'assistant/message'}});
    return rows.at(-1);
  }
  for(const o of [{provider:'workbuddy-ai'},{retire:true},{unknown:true},{mismatch:true}]){
    const r=await sample(o);
    assert.equal(r.session_hash,null);assert.equal(r.session_source,'unattributed');
    assert.equal(r.attempt_bound,false);assert.equal(r.prefix_proof,undefined);
  }
  const retry=await sample({retry:true});
  assert.equal(retry.session_source,'als');assert.equal(retry.attempt_bound,false);
  assert.equal(retry.comparison_gap,'retry');assert.equal(telem.evidenceForSession('PRIVATE_SESSION'),null);
  const valid=await sample({});
  assert.equal(valid.session_source,'als');assert.equal(valid.attempt_bound,true);
});
test('numeric preparation and enclosing image bytes survive measurement, hidden content does not',()=>{
  const img={role:'user',content:[{type:'image_url',image_url:{url:'PRIVATE_IMAGE'}},{type:'text',text:'PRIVATE_CAPTION'}]};
  const nested={role:'user',content:[{type:'tool_result',content:[{type:'image',source:{data:'PRIVATE_DATA'}}]}]};
  const input=JSON.stringify({model:'test',messages:[{role:'developer',content:'hello'},img,nested]});
  const shape=inputShape(readEnvelope(input));
  assert.equal(shape.image_messages,2);
  assert.equal(shape.image_message_bytes,Buffer.byteLength(JSON.stringify(img)+JSON.stringify(nested)));
  assert.equal(shape.body_bytes,Buffer.byteLength(input));
  const shared={session_hash:'0123456789ab',schema:2,plugin_version:'0.6.0',turn:1,step:1};
  const request={...shared,ts:100,record_type:'request',req_id:'x',input_shape:shape,purpose:'user',session_source:'als',
    stream_to_request_ms:13.5,loopback_to_request_ms:7.1,attempt_bound:true,attempt:1,validated_user_usage:true,
    usage_final_wire_verified:true,final_wire_verified:true,raw_usage:{prompt_tokens:20,prompt_cache_hit_tokens:5,completion_tokens:8}};
  const assistant={...shared,ts:120,record_type:'native-measurement',role:'assistant',
    usage:{inputTokens:15,cacheReadTokens:5,outputTokens:8,totalTokens:28}};
  const o=createOverview();o.observe(request);o.observe(assistant);
  const s=o.snapshot().selected;assert.deepEqual(s.inputShape,shape);
  assert.equal(s.beforeSend.medianMs,13.5);assert.equal(s.forward.medianMs,7.1);
  const [r]=measureEfficiency([request,assistant]);
  assert.equal(r.streamToRequest.count,1);assert.equal(r.workBuddyToRequest.count,1);
  assert.equal(r.usageTotals.uncached,15);
  o.observe({...request,req_id:'y',session_source:'single-inflight',attempt_bound:false});
  assert.equal(o.snapshot().selected.forward.count,1);
  assert.doesNotMatch(JSON.stringify([s,r]),/PRIVATE_/);
});

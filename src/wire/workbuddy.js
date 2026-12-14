// SPDX-License-Identifier: MIT
// A WorkBuddy HTTP hop breaks the caller's AsyncLocalStorage chain. Link only
// the two live ends of one loopback request. Never inspect a header, body,
// credential or model argument, and never pass an ID over the connection.
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';

const validPort = n => Number.isInteger(n) && n > 0 && n <= 65535;
const key = (server,client) => validPort(server) && validPort(client) ? server*65536 + client : null;
const local = socket => socket && !socket.destroyed &&
  socket.localAddress==='127.0.0.1' && socket.remoteAddress==='127.0.0.1';
const workbuddy = stream => stream?.provider==='workbuddy' || stream?.provider==='workbuddy-ai';

export function createWorkBuddyLink({ current, live, interrupt, limit=256, timeout=30000 }) {
  const scope=new AsyncLocalStorage(), chat=channel('dsh-workbuddy-connect:loopback-chat-v1');
  const pending=new Map(), attempted=new WeakSet(), subscriptions=[];
  let requests=new WeakMap(), known=new WeakSet(), installed=false, closed=false;
  function connected({socket}) {
    // Pre-existing keep-alive sockets can have a previous owner's inbound
    // request still queued at hot reload. Trust only a witnessed connection.
    if (local(socket) && !socket.bytesWritten) known.add(socket);
  }
  function discard(ticket,quarantine=false) {
    if (!ticket || pending.get(ticket.pair)!==ticket) return;
    pending.delete(ticket.pair);
    clearTimeout(ticket.timer);
    const socket=ticket.socket.deref();
    if (quarantine && socket) known.delete(socket);
  }
  function create({request}) {
    if (request?.method!=='POST' || (request.path!=='/v1/chat/completions' && request.path!=='/v1/chat/completions/')) return;
    const match=/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(request.origin);
    if (!match || !validPort(+match[1])) return;
    // sendHeaders can run in another caller's async context on a reused socket.
    const candidate=current();
    const stream=workbuddy(candidate) && live(candidate) ? candidate : null;
    // A failed local attempt may never have reached the upstream observer.
    // A replacement Request in the same stream is still a retry.
    if (stream) {
      if (attempted.has(stream)) interrupt(stream,'retry');
      attempted.add(stream);
    }
    requests.set(request,{port:+match[1],stream});
  }
  function send({request,socket}) {
    const ticket=requests.get(request);
    if (!ticket) {
      if (known.has(socket) && request?.method==='POST' && /^\/v1\/chat\/completions\/?$/.test(request.path)) {
        known.delete(socket);
        discard(pending.get(key(socket.remotePort,socket.localPort)),true);
      }
      return;
    }
    if (ticket.sent) {
      discard(ticket,true);
      if (ticket.stream && live(ticket.stream)) interrupt(ticket.stream,'retry');
      if (local(socket)) known.delete(socket);
      return;
    }
    ticket.sent=true;
    if (!local(socket) || socket.remotePort!==ticket.port || !known.has(socket)) return;
    const pair=key(ticket.port,socket.localPort);
    if (pair===null) return;
    const previous=pending.get(pair);
    if (previous) {
      // Neither claimant is provable. Do not reuse this connection after a
      // collision, even if a late trailer or a cancellation arrives first.
      discard(previous,true); known.delete(socket); return;
    }
    if (pending.size>=limit) { known.delete(socket);return; }
    ticket.pair=pair;
    ticket.socket=new WeakRef(socket);
    ticket.expires=performance.now()+timeout;
    ticket.timer=setTimeout(()=>discard(ticket,true),timeout);
    ticket.timer.unref?.();
    pending.set(pair,ticket);
  }
  function finish({request}) {
    const ticket=requests.get(request);
    requests.delete(request);
    discard(ticket,true);
  }
  function claim(data) {
    try {
      const pair=key(data?.serverPort,data?.clientPort);
      const ticket=pending.get(pair);
      if (!ticket || closed) return null;
      if (performance.now()>=ticket.expires) {discard(ticket,true);return null;}
      discard(ticket);
      const socket=ticket.socket.deref();
      if (!local(socket) || !known.has(socket) || key(socket.remotePort,socket.localPort)!==pair ||
          !ticket.stream || !live(ticket.stream)) return null;
      return {stream:ticket.stream,at:performance.now()};
    } catch { return null; }
  }
  return {
    install() {
      if (closed || installed) return;
      installed=true;
      for (const [name,handler] of [['undici:client:connected',connected],['undici:request:create',create],['undici:client:sendHeaders',send],
          ['undici:request:error',finish],['undici:request:trailers',finish]]) {
        const event=channel(name);
        const observe=data=>{try{handler(data);}catch{/* diagnostic failures cannot abort a model request */}};
        event.subscribe(observe); subscriptions.push([event,observe]);
      }
      chat.bindStore(scope,claim);
    },
    active() {
      const token=scope.getStore();
      if (token===undefined) return;
      // null marks a known shim with no live proof. Do not infer another
      // in-flight session just because it is the only one using this model.
      return !closed && token && live(token.stream) ? token : null;
    },
    dispose() {
      if (closed) return;
      closed=true;
      if (installed) chat.unbindStore(scope);
      for (const [event,fn] of subscriptions) event.unsubscribe(fn);
      for (const ticket of pending.values()) discard(ticket);
      requests=new WeakMap();known=new WeakSet();scope.disable();
    },
  };
}

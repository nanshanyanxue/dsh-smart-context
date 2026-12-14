// SPDX-License-Identifier: MIT
// Capture the request owner synchronously after loopback admission.
// Restore it only around the single call that forwards the chat.
import { channel } from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';

const chat=channel('dsh-workbuddy-connect:loopback-chat-v1');
export function bindLoopbackChat(socket,forward) {
  if (chat.hasSubscribers && socket?.localAddress==='127.0.0.1' && socket.remoteAddress==='127.0.0.1') {
    try {
      const pair={serverPort:socket.localPort,clientPort:socket.remotePort};
      return chat.runStores(pair,()=>AsyncLocalStorage.bind(forward));
    } catch { /* Optional instrumentation must never retry the operation. */ }
  }
  return forward;
}

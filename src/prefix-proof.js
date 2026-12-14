// SPDX-License-Identifier: MIT
import { hash as oneShot } from 'node:crypto';
import { readEnvelope } from './wire/envelope.js';
const hash = bytes => oneShot('sha256',bytes,'hex');
const digest = (bytes, start, end) => ({bytes:end-start, sha256:hash(bytes.subarray(start,end))});
const reason = (previous, current) => {
  if (!current.supported) return 'unsupported';
  if (current.pureAppend === null) return 'first';
  if (current.requestSha256===previous.requestSha256) return 'repeat';
  if (current.pureAppend) return 'append';
  if (!current.stableByteIdentical) {
    for (const key of ['tools','system','model']) {
      const get = row => row.stable?.find(x => x.key === key)?.sha256;
      if (get(previous) !== get(current)) return key;
    }
    return 'envelope';
  }
  const changed=current.firstChangedMessage;
  if (changed!==null && (previous.messageSpans[changed]?.system || current.messageSpans[changed]?.system)) return 'system';
  return current.oldMessagesByteIdentical ? 'separators' : 'history';
};
function build({ bytes:b, fields, messages, body }, previous) {
  const list = fields.find(x => x.key === 'messages');
  const supported = Boolean(list && b[list.start] === 91);
  const stable = fields.filter(x => x.key !== 'messages').map(x => ({
    key:['tools','system','model'].includes(x.key) ? x.key : 'other',
    keyHash:hash(x.key), sha256:hash(b.subarray(x.start,x.end)),
  }));
  const beforeMessages = supported ? digest(b,0,list.start) : null;
  const afterMessages = supported ? digest(b,list.end,b.length) : null;
  const arrayPrefix = supported ? { start:list.start, end:list.end-1, ...digest(b,list.start,list.end-1) } : null;
  const stableHash = hash(JSON.stringify({beforeMessages,afterMessages}));
  const comparable = Boolean(previous?.version === 2 && supported && previous.supported);
  const prefixEqual = comparable && arrayPrefix.bytes >= previous.arrayPrefix.bytes &&
    (arrayPrefix.bytes===previous.arrayPrefix.bytes ? arrayPrefix.sha256 :
      hash(b.subarray(list.start,list.start+previous.arrayPrefix.bytes))) === previous.arrayPrefix.sha256;
  const old = previous?.messageSpans ?? [];
  let matched = 0, firstChanged = null;
  const edits=new Set();
  const messageSpans = messages.map(({start,end},i) => {
    // An exact old array prefix certifies those spans; still check boundaries
    // for the edge case of extending an unquoted numeric tail, e.g. 1 -> 10.
    const prev = old[i];
    const reuse = prefixEqual && prev && prev.start-previous.arrayPrefix.start === start-list.start && prev.bytes === end-start;
    const sha256 = reuse ? prev.sha256 : hash(b.subarray(start,end));
    if (prev && sha256 === prev.sha256 && end-start === prev.bytes) matched++;
    const system=['system','developer'].includes(body.messages[i]?.role);
    if (prev && sha256!==prev.sha256) {
      if (firstChanged===null) firstChanged=i;
      edits.add(system || prev.system ? 'system' : 'history');
    }
    return {start,end,bytes:end-start,sha256,system};
  });
  if (firstChanged === null && old.length > messageSpans.length) firstChanged = messageSpans.length;
  const oldEqual = comparable ? matched === old.length && messageSpans.length >= old.length : null;
  const proof = { version:2,supported,requestSha256:hash(b),messageCount:messageSpans.length,messageSpans,
    stable,stableHash,beforeMessages,afterMessages,arrayPrefix,
    previousMessageCount:previous ? old.length : null, matchedOldMessages:previous ? matched : null,
    oldMessagesByteIdentical:oldEqual, oldPrefixByteIdentical:comparable ? prefixEqual : null,
    stableByteIdentical:comparable ? stableHash === previous.stableHash : null,
    pureAppend:comparable ? messageSpans.length>old.length && oldEqual && prefixEqual && stableHash === previous.stableHash : null,
    firstChangedMessage:comparable ? firstChanged : null };
  proof.change = reason(previous,proof);
  if (comparable) {
    if (old.length>messageSpans.length) {
      for (let i=messageSpans.length;i<old.length;i++) edits.add(old[i].system?'system':'history');
    }
    if (oldEqual && !prefixEqual) edits.add('separators');
    if (!proof.stableByteIdentical) {
      const other = rows=>rows.filter(x=>x.key==='other').map(x=>x.keyHash+x.sha256).join('');
      for (const key of ['tools','system','model']) {
        if (previous.stable.find(x=>x.key===key)?.sha256 !== stable.find(x=>x.key===key)?.sha256) edits.add(key);
      }
      if (other(previous.stable)!==other(stable)) edits.add('envelope');
    }
    edits.add(proof.change);
    proof.changes=[...edits];
  }
  return proof;
}
export function createPrefixProof(raw, previous = null) {
  return build(readEnvelope(raw),previous);
}
// Full span arrays support the next comparison in RAM. Persist fixed-size
// evidence only, independent of the length or content of the conversation.
export function compactEvidence(p) {
  if (!p) return undefined;
  const { messageSpans, stable, beforeMessages, afterMessages, arrayPrefix, ...summary } = p;
  return summary;
}
export function createPrefixHistory({maxEntries=64,maxBytes=1048576}={}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new TypeError('invalid prefix history limits');
  const cache = new Map();
  let bytes = 0;
  function reset(key) {
    if (key === undefined) { cache.clear(); bytes=0; return; }
    const entry = cache.get(key);
    if (entry) { bytes -= entry.size; cache.delete(key); }
  }
  function recordEnvelope(envelope,key='default',ticket) {
    if (typeof key === 'object') key = JSON.stringify([key.route,key.session,key.model]);
    const prior = cache.get(key);
    reset(key);
    const proof = build(envelope,prior?.ticket ? undefined : prior?.proof);
    // Conservative cost accounting, without serializing the entire growing index.
    const size = 2048 + proof.messageSpans.length*256 + proof.stable.length*448 + key.length*2;
    if (size > maxBytes) { proof.resetReason='proof-budget'; return proof; }
    cache.set(key,{proof,size,ticket}); bytes+=size;
    while (cache.size > maxEntries || bytes > maxBytes) reset(cache.keys().next().value);
    return proof;
  }
  // Pending entries occupy the same bounded cache as committed ones.
  // Callers retain only a ticket and the compact numeric summary.
  function commit(key,ticket) {
    const entry=cache.get(key);
    if (!ticket || entry?.ticket!==ticket) return false;
    delete entry.ticket;
    return true;
  }
  return {record:(raw,key) => recordEnvelope(readEnvelope(raw),key),recordEnvelope,reset,commit};
}

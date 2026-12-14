// SPDX-License-Identifier: MIT
// Validate once and index only the top-level fields and the message boundaries.
// Byte offsets always refer to the original UTF-8 buffer, including whitespace.
export function readEnvelope(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const body = JSON.parse(new TextDecoder('utf-8',{ fatal:true, ignoreBOM:true }).decode(bytes));
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('unsupported_json');
  let p = 0, nodes = 0;
  const fields = [], messages = [], tools = [], keys = new Set();
  const ws = () => {
    while (p < bytes.length && bytes[p] <= 32) p++;
  };
  function stringEnd() {
    p++;
    do {
      const end = bytes.indexOf(34,p);
      if (end < 0) throw Error('invalid_string');
      let back = end;
      while (bytes[back-1] === 92) back--;
      p = end + 1;
      if ((end-back)%2 === 0) return;
    } while (p < bytes.length);
    throw Error('invalid_string');
  }
  function value(depth, collect = false) {
    if (++nodes > 100000 || depth > 128) throw Error('json_index_budget');
    const kind = bytes[p];
    if (kind === 34) { stringEnd(); return; }
    if (kind !== 123 && kind !== 91) {
      while (p < bytes.length && bytes[p] > 32 && bytes[p] !== 44 && bytes[p] !== 93 && bytes[p] !== 125) p++;
      return;
    }
    p++; ws();
    const object = kind === 123, end = object ? 125 : 93;
    while (bytes[p] !== end) {
      if (p >= bytes.length) throw Error('invalid_range');
      let key;
      if (object) {
        if (++nodes > 100000) throw Error('json_index_budget');
        const at = p;
        stringEnd();
        if (depth === 0) {
          key = JSON.parse(bytes.toString('utf8',at,p));
          if (keys.has(key)) throw Error('ambiguous_field');
          keys.add(key);
        }
        ws(); p++; ws();
      }
      const start = p;
      value(depth + 1, depth === 0 && bytes[start] === 91 &&
        (key==='messages' ? messages : key==='tools' ? tools : null));
      if (depth === 0) fields.push({key,start,end:p});
      else if (collect && (collect!==tools || tools.length<512)) collect.push({start,end:p});
      ws();
      if (bytes[p] === 44) { p++; ws(); }
    }
    p++;
  }
  ws(); value(0); ws();
  if (p !== bytes.length) throw Error('invalid_range');
  return { body, fields, messages, tools, bytes };
}

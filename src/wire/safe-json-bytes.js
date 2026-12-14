// Offsets are UTF-8 byte offsets in the original JSON, never a reserialization.
const SAFE_KEYS = new Set(['model','messages','system','tools','tool_choice','stream','stream_options','temperature','top_p','max_tokens','max_completion_tokens','reasoning_effort','reasoning','thinking','stop','seed','response_format','parallel_tool_calls','frequency_penalty','presence_penalty','user','metadata','logprobs','top_logprobs','n','service_tier','store','prediction','modalities','audio','role','content','reasoning_content','tool_calls','tool_call_id','name','id','type','function','arguments','description','parameters','properties','required','additionalProperties','items','enum','text','image_url','url','effort','enabled','budget_tokens']);
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
export function parseJsonBytes(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const body = JSON.parse(text); // Validate the complete grammar before indexing.
  const spans = []; let p = 0;
  const ws = () => { while (p < bytes.length && [9,10,13,32].includes(bytes[p])) p++; };
  const stringEnd = () => { p++; while (p < bytes.length) { const c = bytes[p++]; if (c === 92) p++; else if (c === 34) return; } };
  const pathText = path => '$' + path.map(v => typeof v === 'number' ? `[${v}]` : '.' + v).join('');
  const visit = (path, depth) => {
    if (depth > 128 || spans.length > 100000) throw new Error('json_index_budget');
    ws(); const start = p, c = bytes[p];
    if (c === 123) {
      p++; ws();
      while (bytes[p] !== 125) {
        ws(); const keyStart = p; stringEnd();
        const key = JSON.parse(bytes.subarray(keyStart, p).toString('utf8'));
        const nextPath = [...path, SAFE_KEYS.has(key) ? key : 'other'];
        spans.push({ start: keyStart, end: p, path: nextPath });
        ws(); p++; visit(nextPath, depth + 1); ws();
        if (bytes[p] !== 44) break; p++;
      }
      p++;
    } else if (c === 91) {
      p++; ws(); let index = 0;
      while (bytes[p] !== 93) { visit([...path, index++], depth + 1); ws(); if (bytes[p] !== 44) break; p++; }
      p++;
    } else if (c === 34) stringEnd();
    else while (p < bytes.length && ![9,10,13,32,44,93,125].includes(bytes[p])) p++;
    spans.push({ start, end: p, path });
  };
  visit([], 0);
  return { body, locate(offset) {
    if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) return { path: null, msg_index: null, field: null };
    let best;
    for (const span of spans) if (span.start <= offset && offset < span.end && (!best || span.path.length > best.path.length || span.path.length === best.path.length && span.end - span.start < best.end - best.start)) best = span;
    const path = best?.path ?? [];
    const i = path[0] === 'messages' && Number.isInteger(path[1]) ? path[1] : null;
    return { path: pathText(path), msg_index: i, field: i !== null && typeof path[2] === 'string' ? path[2] : null };
  } };
}
export function compareJsonBytes(previous, current) {
  const prev = parseJsonBytes(previous), curr = parseJsonBytes(current);
  let lcp = 0;
  while (lcp < previous.length && lcp < current.length && previous[lcp] === current[lcp]) lcp++;
  const identical = lcp === previous.length && lcp === current.length;
  const before = identical ? { path: null, msg_index: null, field: null } : prev.locate(lcp);
  const after = identical ? { path: null, msg_index: null, field: null } : curr.locate(lcp);
  return { prefix_basis: 'raw-http-body', prefix_lcp_bytes: lcp,
    prefix_byte_ratio: previous.length ? lcp / previous.length : 1,
    byte_first_diff_json_path_prev: before.path, byte_first_diff_json_path_curr: after.path,
    byte_first_diff_msg_index_prev: before.msg_index, byte_first_diff_msg_index_curr: after.msg_index,
    byte_first_diff_msg_index: after.msg_index ?? before.msg_index,
    byte_first_diff_fields: [...new Set([before.field, after.field].filter(Boolean))],
    key_order_only: !identical && canonical(prev.body) === canonical(curr.body) &&
      JSON.stringify(prev.body) !== JSON.stringify(curr.body) };
}

import * as nativeFs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { redact } from './redact.js';
import { textLength } from './text.js';
import { readWindow,groupRead } from './read-groups.js';
export { textLength };

const chars = text => Array.from(text);
const length=textLength;
const readTools = new Set(['read', 'read_file', 'source']);
const searchTools = new Set(['glob','grep','search','rg','find','file_search','web_search','search_files','web']);
const categoryOf = name => readTools.has(name) ? 'source' : searchTools.has(name) ? 'search' : 'log';
const safePath = value => typeof value === 'string' && value.length <= 512 && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(value) && redact(value).redactions === 0 ? value : undefined;

export function isDump(text) {
  if (/^(?:[ \t]*(?:Line )?\d{1,16}: )?[^\S\r\n\u2028\u2029]*(?:credential|password|secret)[ _-]+(?:dump|store|vault)\s*:/im.test(text)) return true;
  // All structural rules below require an object with a particular JSON
  // member. Escaped JSON keys must still go through the complete decoder.
  if (!text.includes('{') || !/(?:\\u|"(?:role|credentials|credential_store|passwords)")/i.test(text)) return false;
  const conversation = value => {
    const pending = [value];
    while (pending.length) {
      const item = pending.pop();
      if (!item || typeof item !== 'object') continue;
      if (typeof item.role === 'string' && /^(user|assistant|system|developer|tool)$/.test(item.role) && ('content' in item || 'parts' in item)) return true;
      if (Object.keys(item).some(key => /^(credentials|credential_store|passwords)$/i.test(key))) return true;
      for (const value of Object.values(item)) pending.push(value);
    }
    return false;
  };
  // Detection copies only: strip the known native-read/grep line wrappers,
  // leaving returned excerpts unchanged. A role word in source is insufficient.
  const stripLabel = line => {
    // Strip exactly one label. Dates, times and “path:line:” values inside
    // an already unwrapped JSON record must not become a second label.
    const plain=line.replace(/^\s*(?:Line )?\d+:\s?/, '');
    return plain!==line || /^\s*[\[{]/.test(line) ? plain : line.replace(/^.+?[:\-]\d+[:\-]\s?/, '');
  };
  const normalized = text.split(/\r?\n/).map(stripLabel).filter(line => !/^\s*(?:<path>.*<\/path>|<type>file<\/type>|<\/?content>|\((?:Showing lines|Output capped\. Showing lines|End of file -).*)\s*$/.test(line)).join('\n');
  const native = nativeSearchGroups(text);
  const nativeBody = native ? native.groups.flatMap(group=>group.records.map(stripLabel)).join('\n') : '';
  for (const candidate of new Set([text, normalized, nativeBody])) {
    if (!candidate) continue;
    try { if (conversation(JSON.parse(candidate))) return true; } catch {}
    for (const line of candidate.split(/\r?\n/)) {
      if (!/^\s*[\[{]/.test(line)) continue;
      try { if (conversation(JSON.parse(line))) return true; } catch {}
    }
  }
  return false;
}

// Exact native grep formatter: count header, blank-separated path sections,
// `Line N: ...` records and an optional formatter recovery footer.
function nativeSearchGroups(text) {
  const lines = text.split(/\r?\n/);
  if (!/^Found \d+(?: of \d+)? match(?:es)?$/.test(lines[0])) return undefined;
  const header = lines[0], groups = [];
  let i = 1, footer = '';
  while (i < lines.length) {
    if (!lines[i]) { i++; continue; }
    if (/^\((?:Full grep result stored at:|The complete result could not be saved;)/.test(lines[i])) {
      footer = lines.slice(i).join('\n'); break;
    }
    const file = safePath(lines[i++]);
    if (!file) return undefined;
    const records = [];
    while (i < lines.length && /^Line \d+: /.test(lines[i])) records.push(lines[i++]);
    if (!records.length) return undefined;
    groups.push({file, records});
  }
  return groups.length ? {header,groups,footer} : undefined;
}

// Whole-line excerpts have explicit omitted ranges. Enormous single lines are
// labelled partial, never passed off as complete source/search records.
function excerpt(text, budget, baseLine = 1, indexed = false) {
  if (length(text) <= budget) return text;
  const lines = text.split('\n');
  const allowance = Math.max(0, budget - 230);
  const headBudget = Math.floor(allowance * 0.7), tailBudget = allowance - headBudget;
  let first = 0, last = lines.length, used = 0;
  while (first < last && used + length(lines[first]) + 1 <= headBudget) used += length(lines[first++]) + 1;
  used = 0;
  while (last > first && used + length(lines[last - 1]) + 1 <= tailBudget) used += length(lines[--last]) + 1;
  if (!first && last === lines.length) {
    const points = chars(text);
    return points.slice(0, headBudget).join('') + '\n[… partial text/line; middle Unicode code points omitted; no complete line range retained …]\n' + (tailBudget ? points.slice(-tailBudget).join('') : '');
  }
  const note = indexed ? 'Search entries retain original file/line labels; ' : '';
  const marker = `\n[… ${note}omitted output lines ${baseLine + first}-${baseLine + last - 1}; retained ranges ${first ? `${baseLine}-${baseLine + first - 1}` : 'none'} / ${last < lines.length ? `${baseLine + last}-${baseLine + lines.length - 1}` : 'none'} …]\n`;
  return lines.slice(0, first).join('\n') + marker + lines.slice(last).join('\n');
}

function searchExcerpt(text, budget) {
  const native = nativeSearchGroups(text);
  if (native) {
    const prefix = native.header + '\n\n';
    const parts = [];
    let remaining = budget - length(prefix);
    for (const group of native.groups) {
      const share = Math.floor(remaining / (native.groups.length - parts.length));
      const pathLine = group.file + '\n';
      if (share < length(pathLine) + 260) return excerpt(text, budget);
      const part = pathLine + excerpt(group.records.join('\n'), share - length(pathLine) - 2, 1, true);
      parts.push(part); remaining -= length(part) + 2;
    }
    const footer = native.footer && length(native.footer) + 2 <= remaining ? '\n\n' + native.footer : '';
    return prefix + parts.join('\n\n') + footer;
  }
  const groups = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.trim() === '--') continue;
    const entry = /^(.+?)[:\-](\d+)[:\-](.*)$/.exec(line);
    if (!entry || !safePath(entry[1])) return excerpt(text, budget, 1, false);
    const records = groups.get(entry[1]) || [];
    records.push(line); groups.set(entry[1], records);
  }
  if (!groups.size) return excerpt(text, budget);
  // Equal per-file allowances prevent a noisy first file hiding later files.
  // Original labels and context records stay intact inside every file excerpt.
  const parts = [];
  let remaining = budget;
  for (const records of groups.values()) {
    const share = Math.floor(remaining / (groups.size - parts.length));
    if (share < 260) return excerpt(text, budget);
    const part = excerpt(records.join('\n'), share - 1, 1, true);
    parts.push(part); remaining -= length(part) + 1;
  }
  return parts.join('\n');
}

export function createSpiller({ directory = path.join(os.tmpdir(), 'dsh-smart-context'), thresholdChars = 12000, logChars = thresholdChars, sourceChars = 24000, searchChars = 24000, headChars, tailChars, allowedTools = ['pwsh','bash',...readTools,...searchTools], fs = nativeFs, logger = () => {} } = {}) {
  for (const n of [thresholdChars, logChars, sourceChars, searchChars]) if (!Number.isSafeInteger(n) || n < 1024) throw new TypeError('invalid limit');
  for (const n of [headChars, tailChars].filter(n => n !== undefined)) if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('invalid limit');
  const root = path.resolve(directory);
  if (thresholdChars < 1024 || !safePath(root)) throw new TypeError('unsafe spill directory or threshold');
  const allowed = name => typeof allowedTools === 'function' ? allowedTools(name) : allowedTools.some(p => p instanceof RegExp ? (p.lastIndex = 0, p.test(name)) : p === name);
  async function safeDir(target) {
    const parent = path.dirname(target);
    if (parent !== target) await safeDir(parent);
    if (parent !== target) try { await fs.mkdir(target, {mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = await fs.lstat(target);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe directory');
  }
  return {async process({sessionId, toolName, toolArguments, callId, result, signal, pressure, redactOnly=false, groupLines=false, isCurrent=()=>true}) {
    const category = categoryOf(toolName);
    const texts = Array.isArray(result?.content) ? result.content.filter(b => b.type === 'text' && typeof b.text === 'string') : [];
    const size = texts.reduce((n,b) => n + length(b.text), 0);
    const meta = {category, originalChars:size, returnedChars:size, persisted:false, redactions:0};
    const unchanged = reason => ({changed:false, result, meta:{...meta, reason}});
    const replaceTexts = values => { let i = 0; return {...result, content:result.content.map(b => b.type === 'text' && typeof b.text === 'string' ? {...b, text:values[i++]} : b)}; };
    const withheld = (reason, message) => {
      const values = texts.map((_,i) => i ? '' : message);
      return {changed:true,result:Array.isArray(result?.content) ? replaceTexts(values) : result,meta:{...meta,returnedChars:values.reduce((n,v)=>n+length(v),0),reason}};
    };
    const aborted = () => withheld('aborted', '[工具输出已取消；未返回工具正文。]');
    if (signal?.aborted) return aborted();
    if (!allowed(toolName) || !Array.isArray(result?.content)) return unchanged('ineligible');
    const baseline = category === 'log' ? logChars : category === 'source' ? sourceChars : searchChars;
    // Only when a recent host measurement proves the window is getting full.
    // Limit new log excerpts, never source/search windows or failed tools.
    const factor = category === 'log' && !result.isError && Number.isFinite(pressure) && pressure >= .8 ?
      (pressure >= .9 ? .5 : .75) : 1;
    let budget = Math.max(1024,Math.floor(baseline*factor));
    if (texts.some(b => isDump(b.text)) || (texts.length > 1 && (isDump(texts.map(b=>b.text).join('')) || isDump(texts.map(b=>b.text).join('\n'))))) {
      const values = texts.map((_,i) => i ? '' : '[敏感内容未落盘：检测到结构化会话或凭据转储；未保存工具原文。]');
      return {changed:true, result:replaceTexts(values), meta:{...meta, returnedChars:values.reduce((n,v)=>n+length(v),0), reason:'sensitive_dump'}};
    }
    const sanitized = texts.map(b => redact(b.text));
    const cleanSize = sanitized.reduce((n,b)=>n+length(b.text),0);
    meta.redactions = sanitized.reduce((n,b) => n + b.redactions, 0);
    // A displayed line number can be mistaken for the value in a multi-line
    // assignment. Check the logical lines as well, before any card or spill.
    const stripNumbers = text=>text.replace(/^(?:Line )?\d{1,16}: /gm,'');
    for (const [i,b] of texts.entries()) {
      if (!/\n(?:Line )?\d{1,16}: /.test(b.text)) continue;
      const logical=redact(stripNumbers(b.text));
      if (logical.redactions && logical.text!==stripNumbers(sanitized[i].text)) {
        meta.redactions=Math.max(meta.redactions,logical.redactions);
        return withheld('cross_block_sensitive','[敏感内容跨行，未返回或保存可能未遮盖的工具正文。]');
      }
    }
    if (texts.length > 1) {
      for (const separator of ['', '\n']) {
        const joined = redact(texts.map(b=>b.text).join(separator));
        if (joined.text !== sanitized.map(b=>b.text).join(separator)) {
          meta.redactions = Math.max(meta.redactions, joined.redactions);
          return withheld('cross_block_sensitive', '[敏感内容跨文本块；工具正文未返回、未落盘。]');
        }
      }
    }
    const unsafe = sanitized.some(b => b.unsafe);
    const completeText=reason=>{
      if (!meta.redactions) return unchanged(reason);
      const values=sanitized.map(b=>b.text);
      // A native read card gets its lines from the untouched host metadata,
      // not from this sanitized block. Use generic presentation after masking.
      if (toolName==='read' && values.length===1 && values[0].startsWith('<path>') && result.meta?.lines)
        values[0]='[已脱敏]\n'+values[0];
      return {changed:true,result:replaceTexts(values),meta:{...meta,reason,
        returnedChars:values.reduce((n,v)=>n+length(v),0)}};
    };
    meta.withinBudget=size <= budget && cleanSize <= budget;
    // Try to fit the complete sanitized read first. Spending the budget on
    // repeated line labels can otherwise discard the very evidence we need.
    if (groupLines && toolName==='read' && sanitized.length===1 && isCurrent()) {
      const packed=groupRead({name:toolName,signal},result,unchanged('small'),sanitized[0].text);
      if (packed && packed.meta.returnedChars<=budget) return packed;
    }
    if (redactOnly || meta.withinBudget) {
      if (!meta.redactions) return unchanged(redactOnly ? 'redact_only' : 'small');
      return completeText(unsafe ? 'ambiguous_secret' : 'redacted');
    }
    let file, handle, owned = false, reason = unsafe ? 'ambiguous_secret' : 'compacted';
    if (!unsafe) try {
      const folder = path.join(root, createHash('sha256').update(String(sessionId ?? '')).digest('hex'));
      await safeDir(folder);
      if (signal?.aborted) return aborted();
      if (!isCurrent()) throw new Error('stale');
      file = path.join(folder, randomBytes(24).toString('hex') + '.txt');
      handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
      owned = true;
      await handle.writeFile(sanitized.map(b => b.text).join('\n'), {encoding:'utf8',signal});
      await handle.close(); handle = undefined;
      if (signal?.aborted || !isCurrent()) throw new Error('aborted');
      meta.persisted = true; meta.path = file;
    } catch {
      try { await handle?.close(); } catch {}
      if (owned) try { await fs.unlink(file); } catch {}
      if (signal?.aborted) return aborted();
      file = undefined; reason = 'spill_failed';
      try { logger({reason, chars:size, category}); } catch {}
    }
    // A command may be a one-shot operation. Never remove the middle
    // unless the model receives a complete locator for the sanitized copy.
    if (!file) return completeText(reason);
    const args=toolArguments && typeof toolArguments==='object' && !Array.isArray(toolArguments) ? toolArguments : {};
    const sourcePath=category==='source' ? safePath(args.path ?? args.file_path ?? args.filePath) : undefined;
    const offset=Number.isSafeInteger(args.offset) && args.offset>=1 ? args.offset : 1;
    const lines=sanitized.map(b=>b.text).join('\n').split(/\r\n|\r|\n/);
    const long=lines.some(line=>line.length>2000);
    const recovery='Redacted full tool text (not original source): '+file+'\n';
    const how=long ? 'For long lines read a UTF-16 range from this copy (PowerShell Substring). Native read may truncate each line.\n' :
      'Use native read offset/limit.\n';
    let notice='[… tool output compacted; '+size+' Unicode code points; '+lines.length+' lines; excerpts may omit relevant details …]\n'+recovery+how;
    if (length(notice)>budget-250 && budget<baseline) budget=baseline;
    // The validated root is <= 512 code points. Even the minimum budget
    // accommodates this short form, including the complete generated name.
    if (length(notice)>budget-250) notice='[tool output compacted; sanitized copy]\n'+file+'\n'+
      (long?'Read long lines by UTF-16 range.\n':'Use read offset/limit.\n');
    if (budget<baseline) meta.pressureLimited=true;
    let window;
    if (toolName==='read' && !meta.redactions) {
      const candidate=readWindow(result);
      if (candidate && length(candidate.start+candidate.tail+notice)<=budget-250) window=candidate;
    }
    if (sourcePath && !window) {
      const info='Original source path: '+sourcePath+'\nRead offset='+offset+', limit='+
        (Number.isSafeInteger(args.limit) && args.limit>0 ? args.limit : 'unspecified')+'; excerpts are sanitized tool text.\n';
      if (length(notice+info)<=budget-250) notice+=info;
    }
    const remaining=Math.max(0,budget-length(notice)-length(window ? window.start+window.tail : ''));
    let remainingBudget=remaining;
    const values=sanitized.map((b,i)=>{
      const share=i===sanitized.length-1 ? remainingBudget : Math.floor(remaining*length(b.text)/Math.max(1,cleanSize));
      // A read's original text has three envelope lines before the body.
      const output=window ? excerpt(window.body,share,4) :
        category==='search' ? searchExcerpt(b.text,share) : excerpt(b.text,share);
      const bounded=length(output)<=share ? output : chars(output).slice(0,share).join('');
      remainingBudget-=length(bounded);
      return window ? window.start+notice+bounded+window.tail : (i===0?notice:'')+bounded;
    });
    return {changed:true, result:replaceTexts(values), meta:{...meta, returnedChars:values.reduce((n,v)=>n+length(v),0), reason}};
  }};
}

// SPDX-License-Identifier: MIT
// A native 2,000-byte grep preview may end before the first match.
// Show positions of literal query terms and a short already-visible prefix.
// Never copy text from the hidden suffix, even if it looks safe to redact.
import { textLength } from './text.js';
import { redact } from './redact.js';

const marker = ' (line truncated)';
const bytes = s => Buffer.byteLength(s, 'utf8');
const limit = 2000;

// Do not compile model-supplied ripgrep syntax as a JS regular expression.
function literals(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 320 || redact(pattern).redactions) return;
  const terms = [...new Set(pattern.split('|'))];
  if (terms.length > 8 || !terms.every(t => t.trim().length >= 2 && /^[\p{L}\p{N}_ :/-]{2,80}$/u.test(t))) return;
  return terms;
}

function nativePreview(preview, line) {
  if (!line.startsWith(preview) || line.length <= preview.length || !preview.isWellFormed()) return false;
  const size = bytes(preview);
  return size <= limit && size + bytes(String.fromCodePoint(line.codePointAt(preview.length))) > limit;
}

function hitPositions(line, terms) {
  const hits = [];
  for (const term of terms) {
    const at = line.indexOf(term);
    if (at >= 0) hits.push({ at, term });
  }
  if (!hits.length) return;
  return hits.sort((a,b) => a.at - b.at).map(x => `${JSON.stringify(x.term)}@${x.at}`).join(', ');
}

export function focusGrep(exec, original, projected, isDump) {
  if (exec.name !== 'grep' || exec.parent || exec.signal?.aborted || original.isError ||
      (exec.rootCallId && exec.rootCallId !== exec.callId) ||
      original.content?.length !== 1 || original.content[0]?.type !== 'text' ||
      projected.result?.content?.length !== 1 || projected.result.content[0]?.type !== 'text' ||
      !['small','compacted','redacted','ambiguous_secret','spill_failed'].includes(projected.meta?.reason)) return;
  const matches = original.value?.matches, terms = literals(exec.arguments?.pattern);
  const before = original.content[0].text, block = projected.result.content[0];
  if (!terms || !Array.isArray(matches) || !matches.length || typeof before !== 'string' ||
      typeof block.text !== 'string' || !block.text.includes(marker)) return;
  // Never override a native N-of-M preview. Its recovery hook runs after next().
  const header = /^Found (\d+)(?: of (\d+))? (match|matches)\n\n([^\r\n]+)\n/.exec(before);
  if (!header || Number(header[2] ?? header[1]) !== matches.length ||
      header[3] !== (matches.length === 1 ? 'match' : 'matches') ||
      !/\.(?:[cm]?[jt]sx?|css|py|rs|go|java|cpp|cs)$/i.test(header[4])) return;
  const shown = Number(header[1]);
  const records = before.slice(header[0].length).split('\n');
  if (header[2] || shown > 250 || records.length !== shown) return;
  const visible = new Set(block.text.split('\n'));
  const replacements = new Map();
  let remaining = 4 * 1024 * 1024, previous = 0;
  for (let i=0; i<shown; i++) {
    const item = matches[i];
    if (!item || item.path !== header[4] || !Number.isSafeInteger(item.lineNumber) ||
        item.lineNumber <= previous || typeof item.line !== 'string') return;
    previous = item.lineNumber;
    const prefix = `Line ${item.lineNumber}: `;
    const row = records[i];
    if (!row.startsWith(prefix)) return;
    if (!row.endsWith(marker)) {
      if (row.slice(prefix.length) !== item.line) return;
      continue;
    }
    const preview = row.slice(prefix.length,-marker.length);
    if (!nativePreview(preview,item.line)) return;
    if (replacements.size >= 32 || item.line.length > remaining || terms.some(t => preview.includes(t))) continue;
    const shownRow = visible.has(row) ? row : redact(row).text;
    if (!visible.has(shownRow) || !shownRow.endsWith(marker)) continue;
    remaining -= item.line.length;
    if (/[\r\n\0]|-----BEGIN |-----END /.test(item.line) || isDump(item.line)) continue;
    const positions = hitPositions(item.line,terms);
    if (!positions) continue;
    const head = Array.from(shownRow.slice(prefix.length,-marker.length)).slice(0,180).join('');
    const focused = prefix + `[first literal hits, line offsets in UTF-16 from 0: ${positions}] ${head} …${marker}`;
    if (focused.length >= shownRow.length || bytes(focused) >= bytes(shownRow) || redact(focused).redactions) continue;
    replacements.set(shownRow, focused);
  }
  if (!replacements.size || exec.signal?.aborted) return;
  const text = block.text.split('\n').map(row=>replacements.get(row) ?? row).join('\n');
  const returnedChars = textLength(text);
  if (returnedChars >= projected.meta.returnedChars || isDump(text)) return;
  return { changed:true, result:{...projected.result,content:[{...block,text}]},
    meta:{ ...projected.meta, returnedChars, focusedLines:replacements.size, reason:'focused_matches' } };
}

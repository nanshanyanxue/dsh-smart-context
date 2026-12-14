// Unknown encodings are withheld and marked unsafe for persistence.
export function redact(text, { markOffsets=false }={}) {
  let count = 0, ambiguous = false;
  const hide = value => { count++; return markOffsets ? '\0'.repeat(value.length) : '[REDACTED]'; };
  let value = String(text).replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, hide);
  value = value.replace(/\b(?:Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]*/gi, hide);
  const fields = '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|bearer[_-]?token|session[_-]?token|token|client[_-]?secret|secret[_-]?key|secret|password|passwd|private[_-]?key|connection[_-]?string|authorization|cookie|set-cookie)';
  const assignment = new RegExp(`(["']?\\b${fields}["']?\\s*[:=]\\s*)("(?:\\\\[\\s\\S]|[^"\\\\])*"|'(?:\\\\[\\s\\S]|[^'\\\\])*'|[^\\s,;}]+)`, 'gi');
  // Exact credential fields are withheld regardless of value type. Public
  // metrics such as maxTokens/tokenCount never match the exact field pattern.
  value = value.replace(assignment, (_, prefix,value) => prefix + hide(value));
  value = value.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, hide);
  value = value.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, (whole, scheme) => scheme + hide(whole.slice(scheme.length,-1)) + '@');
  value = value.replace(/[A-Za-z0-9_+\/=\-]{32,}/g, (word, offset, input) => {
    const before = input.slice(Math.max(0, offset - 100), offset);
    const after = input.slice(offset + word.length, offset + word.length + 10);
    if (/\b(?:function|class|const|let|var)\s+$/.test(before) || (/^\s*\(/.test(after) && /^[A-Za-z_$][A-Za-z_$]*$/.test(word))) return word;
    const hex = /^[a-f\d]{32,}$/i.test(word) && /\d/.test(word) && /[a-f]/i.test(word);
    const digits = (word.match(/\d/g) || []).length;
    const frequency = new Map(); for (const c of word) frequency.set(c, (frequency.get(c) || 0) + 1);
    const entropy = [...frequency.values()].reduce((n, k) => n - k / word.length * Math.log2(k / word.length), 0);
    const quoted = /["']$/.test(before) && /^["']/.test(after);
    const encoding = word.length >= 40 && ((quoted && entropy >= 3.5) || (/[A-Z]/.test(word) && /[a-z]/.test(word) && entropy >= 4 && (digits >= 4 || /[+/=]/.test(word))));
    if (!hex && !encoding) return word;
    ambiguous = true; return hide(word);
  });
  return {text:value, redactions:count, ambiguous, unsafe:ambiguous};
}

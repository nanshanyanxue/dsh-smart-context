// SPDX-License-Identifier: MIT
// Provider counters are cumulative. Do not add aliases (some WorkBuddy
// responses populate unused alias fields with zero).
const token = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
const amount = x => Number.isFinite(x) ? x : null;
const first = (...values) => values.map(token).find(n=>n!==null) ?? null;
const add = (...values) => values.every(x=>token(x)!==null) ? token(values.reduce((a,b)=>a+b,0)) : null;
export function counters(raw) {
  const u=raw ?? {};
  const hit=token(u.prompt_cache_hit_tokens), miss=token(u.prompt_cache_miss_tokens);
  const fromCache=add(hit,miss);
  const details=first(u.prompt_tokens_details?.cached_tokens,u.input_tokens_details?.cached_tokens);
  const separate = u.input_tokens != null && u.prompt_tokens == null &&
    (u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null);
  const prompt=separate ? add(u.input_tokens,u.cache_read_input_tokens??0,u.cache_creation_input_tokens??0) :
    first(u.prompt_tokens,u.input_tokens,fromCache);
  let cached=separate ? token(u.cache_read_input_tokens) : first(details,hit,u.cached_tokens);
  if (prompt!==null && (cached>prompt || (fromCache!==null && fromCache!==prompt)) ||
      (hit!==null && details!==null && hit!==details)) cached=null;
  const completion=first(u.completion_tokens,u.output_tokens);
  let reasoning=first(u.completion_tokens_details?.reasoning_tokens,u.output_tokens_details?.reasoning_tokens,
    u.completion_thinking_tokens,u.reasoning_tokens);
  if (completion!==null && reasoning>completion) reasoning=null;
  const credit=amount(u.credit) ?? amount(u.credits);
  const sum=add(prompt,completion);
  const total=u.total_tokens==null ? sum : token(u.total_tokens);
  const valid=[u.prompt_tokens,u.input_tokens,u.output_tokens,u.completion_tokens,u.total_tokens,
      u.prompt_cache_hit_tokens,u.prompt_cache_miss_tokens,u.cache_read_input_tokens,u.cache_creation_input_tokens,
      u.prompt_tokens_details?.cached_tokens,u.input_tokens_details?.cached_tokens]
    .every(v=>v==null || token(v)!==null) &&
    (prompt!==null || completion!==null) && (sum===null || total===sum) &&
    (fromCache===null || prompt===fromCache) && (prompt===null || miss===null || miss<=prompt) &&
    (details===null && hit===null || cached!==null);
  return {prompt,cached,completion,reasoning,credit,total,valid};
}
export const nativePrompt = u => add(u?.inputTokens,u?.cacheReadTokens??0,u?.cacheWriteTokens??0);
// Strict gate for optional behavior. Native pi-ai omits zeros, while
// historical descriptive ledgers may lack the detailed cache fields.
export function consistentUsage(native,raw) {
  if (!matchesUsage(native,raw)) return false;
  const {prompt,cached,completion,reasoning}=counters(raw);
  // Some providers include unused zero-valued aliases. Positive aliases must
  // agree on the same counter. Messages input_tokens excludes cache reads.
  const agrees=(expected,...values)=>values.every(v=>v==null || v===0 || v===expected);
  if (!agrees(cached,raw.prompt_cache_hit_tokens,raw.prompt_tokens_details?.cached_tokens,
      raw.input_tokens_details?.cached_tokens,raw.cache_read_input_tokens,raw.cached_tokens) ||
      !agrees(completion,raw.output_tokens,raw.completion_tokens) ||
      (raw.prompt_tokens!=null && !agrees(prompt,raw.input_tokens)) ||
      (raw.prompt_cache_miss_tokens!=null && raw.prompt_cache_miss_tokens!==prompt-(native.cacheReadTokens??0)))
    return false;
  const explicitRead=raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens ??
    raw.input_tokens_details?.cached_tokens ?? raw.cache_read_input_tokens ?? raw.cached_tokens;
  const writes=raw.cache_creation_input_tokens ?? 0;
  if ((explicitRead!=null && cached===null) || (cached??0)!==(native.cacheReadTokens??0) ||
      writes!==(native.cacheWriteTokens??0)) return false;
  if (native.reasoningTokens!=null && native.reasoningTokens!==reasoning) return false;
  return [raw.completion_tokens_details?.reasoning_tokens,raw.output_tokens_details?.reasoning_tokens,
    raw.completion_thinking_tokens,raw.reasoning_tokens].every(v=>v==null || v===reasoning);
}
export function matchesUsage(native,raw) {
  const usage=counters(raw), prompt=nativePrompt(native);
  return usage.valid && prompt!==null && prompt===usage.prompt && token(native.outputTokens)!==null &&
    native.outputTokens===usage.completion && token(native.totalTokens)!==null &&
    native.totalTokens===usage.total && (native.cacheReadTokens==null || usage.cached===null ||
      native.cacheReadTokens===usage.cached);
}

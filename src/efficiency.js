// SPDX-License-Identifier: MIT
// Only newly admitted steps and newly returned outputs participate. Never
// change a selection, a stored message, a tool call, or a compaction decision.
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { textLength } from './text.js';
import { counters, consistentUsage } from './usage.js';
const digest = text => createHash('sha256').update(text).digest('hex');
const shell = name => name === 'pwsh' || name === 'bash';
const bundled = fileURLToPath(new URL('../scripts/slices.mjs',import.meta.url)) ===
  join(homedir(),'.dsh','local-plugins','dsh-smart-context','scripts','slices.mjs');
const note = {
  source: bundled ? '【可选】非敏感源码批量提取示例 $s | node "$HOME/.dsh/local-plugins/dsh-smart-context/scripts/slices.mjs" --hits=2 --radius=800 A B'
    : '【可选】同一份非敏感源码可批量提取多个命中和相邻片段。',
  reasoning: '【工具建议，以原任务为准】下一步明确就执行，可合并独立检查，保留必要验证。',
};

// Same notice contract as DSH's advisory tool reminder. Do not quote tool
// arguments, file names, model text, token counts or user input in the notice.
function notice(reason) {
  return Object.freeze({
    id: randomUUID(), role: 'user',
    source: Object.freeze({ kind: 'smart-context', form: 'notice', summary: '工具调用建议' }),
    content: Object.freeze([Object.freeze({ type: 'text', text: note[reason] })]),
  });
}

export function readAllTextKey(command) {
  if (typeof command !== 'string' || command.length > 16384) return;
  const read = /::ReadAllText\s*\(\s*(?:['"]([^'"\r\n]+)['"]|\$(\w+))/i.exec(command);
  if (!read) return;
  let file = read[1];
  if (read[2]) {
    for (const match of command.slice(0, read.index).matchAll(/\$(\w+)\s*=\s*['"]([^'"\r\n]+)['"]/g)) {
      if (match[1].toLowerCase() === read[2].toLowerCase()) file = match[2];
    }
  }
  if (file && /^[A-Za-z]:[\\/]/.test(file) && !/[$`]/.test(file)) return digest(file.toLowerCase());
}

function sourceKey(command) {
  const key=readAllTextKey(command);
  if (key && /\.(?:substring|indexof|lastindexof|split|match(?:es)?)\s*\(|::matches?\s*\(|-match\b/i.test(command)) return key;
}

function expensive(previous, wire) {
  const usage = previous.usage, raw = wire?.raw_usage;
  if (!usage || !raw || wire.validated_user_usage !== true || !wire.req_id || wire.req_id === previous.lastId ||
      wire.dispatch_verified !== true || wire.session_source !== 'als' || wire.purpose !== 'user' ||
      wire.attempt !== 1 || wire.turn !== previous.turn || wire.step !== previous.step ||
      wire.model !== previous.model || wire.provider !== previous.provider ||
      !consistentUsage(usage,raw)) return false;
  const {reasoning:n,completion}=counters(raw);
  return n!==null && n>=384 && n>=0.6*completion;
}

const hasOnly = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
const empty = items => Array.isArray(items) && items.length === 0;
const nonnegative = x => Number.isSafeInteger(x) && x >= 0;

// Only the known, successful Tabbit CLI envelope. Preserve the result and
// all request IDs verbatim. A changed page or unknown field stays explicit.
function browserSnapshot(command, text) {
  if (typeof command !== 'string' || command.length > 32768 || !/\btabbit-cli\.exe\b/i.test(command) ||
      text.length > 24000 || text.length < 180 || !text.trimStart().startsWith('{"result":')) return;
  let data;
  try { data = JSON.parse(text); } catch { return; }
  if (!hasOnly(data, ['status','result','transition']) || data.status !== 'succeeded' ||
      !hasOnly(data.result, ['elapsedMs','requestId','value']) ||
      !nonnegative(data.result.elapsedMs) || typeof data.result.requestId !== 'string' || !/^[\da-f-]{36}$/i.test(data.result.requestId) ||
      !hasOnly(data.transition, ['url','urlChanged','documentGeneration','targetEpoch','pageCount','openedPages','closedPages'])) return;
  const t = data.transition;
  if (typeof t.url !== 'string' || !/^https?:\/\//i.test(t.url) || t.url.includes('[REDACTED]') ||
      typeof t.urlChanged !== 'boolean' || !empty(t.openedPages) || !empty(t.closedPages) ||
      ![t.documentGeneration, t.targetEpoch, t.pageCount].every(nonnegative)) return;
  const raw = text.trim();
  try { if (JSON.stringify(data) !== raw) return; } catch { return; }
  const key = digest(JSON.stringify([t.url,t.documentGeneration,t.targetEpoch,t.pageCount]));
  const suffix = ',"transition":' + JSON.stringify(t) + '}';
  if (!raw.endsWith(suffix)) return;
  return { key, same: !t.urlChanged, short: raw.slice(0,-suffix.length) +
    ',"transition":{"urlChanged":false,"samePageAndTabs":true}}' };
}

// job_list labels can contain multi-kilobyte shell scripts. Preserve the
// caller's IDs, order, kinds and state; only elide long completed commands.
// Require the host's canonical structured value and exact rendering.
function jobSummary(value, text, history) {
  if (!history || !Array.isArray(value) || value.length < 2 || text.length < 4096) return;
  if (history.showFull) { history.showFull = false; return; }
  const lines = [], out = [];
  let omitted = 0;
  for (const item of value) {
    if (!item || ![item.id,item.kind,item.status,item.label].every(x => typeof x === 'string') ||
        !/^[\w-]+$/.test(item.id) || !/^[\w-]+$/.test(item.kind) || !/^[\w-]+$/.test(item.status)) return;
    const head = `${item.id} [${item.kind}] ${item.status} — `;
    lines.push(head + item.label);
    const known = history.jobs.get(item.id);
    if (item.status === 'completed' && item.detail === 'exit code: 0' &&
        item.label.length > 240 && known?.name === item.kind && known.hash === digest(item.label)) {
      out.push(head + `[exit 0; command at turn ${known.turn}, step ${known.step}]`); omitted++;
    } else out.push(head + item.label);
  }
  if (omitted === 0 || lines.join('\n') !== text) return;
  history.showFull = true;
  return out.join('\n') + '\n[Repeated successful commands referenced above. Repeat job_list for full labels.]';
}

function rememberJob(state, data) {
  const entry = state.command;
  if (!entry || data?.toolCall?.callId !== state.request?.id || data.kind !== entry.name ||
      typeof data.label !== 'string' || typeof data.jobId !== 'string' || data.label.length <= 240 ||
      entry.hash !== digest(data.label)) return;
  const jobs = state.history.jobs;
  jobs.set(data.jobId, entry);
  if (jobs.size > 512) jobs.delete(jobs.keys().next().value);
}

export function preserveShellStatus(name,result) {
  if (!shell(name)) return false;
  if (result.value!==undefined && (!success(result.value) || result.value?.stderr?.text)) return true;
  return result.content?.some(b=>b?.type==='text' &&
    /\[(?:stderr\]|output truncated;|exit code:|shell exited|sandbox:|still running after|timed out|stopped:|killed by signal:)/i.test(b.text));
}

function success(value) {
  return value?.kind === 'foreground' && value.exitCode === 0 && value.signal === null &&
    value.aborted === false && value.timedOut === false && value.stopped === undefined &&
    !value.stdout?.truncated && !value.stderr?.truncated &&
    !value.sandbox?.denied && !value.sandbox?.runnerFailed;
}

export function createEfficiency(options = {}) {
  // A compaction invalidates references and evidence, but is not a new turn.
  let states = new WeakMap(), histories = new WeakMap(), lastAdvice = new WeakMap();
  function forget(session) { states.delete(session); histories.delete(session); }
  function rebase(session) {
    // The host emits request/header after pre-step. Keep this step eligible
    // but discard references, notices and consecutive runs from before it.
    const previous=states.get(session);
    forget(session);
    if (!previous) return;
    const history={jobs:new Map(),showFull:false,notices:new Set()};
    histories.set(session,history);
    const {turn,step,provider,model,effort,advice,advised,offered}=previous;
    states.set(session,{turn,step,provider,model,effort,advice,advised,offered,history,
      calls:0,sourceRun:0,highRun:0});
  }
  function begin(payload, latest) {
    const session = payload.agent?.session;
    if (options.enabled===false || !session || !Number.isSafeInteger(payload.turn) || !Number.isSafeInteger(payload.step)) return;
    const { turn, step, modelSelection: selection } = payload;
    const old = states.get(session);
    const same = old && old.turn === turn && old.step + 1 === step &&
      old.provider === selection?.provider && old.model === selection?.model &&
      old.effort === selection?.reasoningEffort && !payload.messages?.some(x => x.source?.kind === 'user');
    const history = histories.get(session) ?? { jobs:new Map(), showFull:false, notices:new Set() };
    histories.set(session,history);
    const advice = options.advice !== false;
    const wire = advice && !history.notices.has('reasoning') && selection?.reasoningEffort === 'low' ? latest?.(session.id) : undefined;
    const current = {
      turn, step, history, advice, provider:selection?.provider, model:selection?.model, effort:selection?.reasoningEffort,
      calls:0, sourceRun:0, highRun:0, offered:payload.messages?.length ?? 0,
      advised:lastAdvice.get(session) === turn, lastId:wire?.req_id,
    };
    states.set(session,current);
    if (payload.messages?.some(m=>['repeat-tool-reminder','smart-context'].includes(m.source?.kind))) {
      current.advised=true; lastAdvice.set(session,turn);
    }
    if (!same || old.failed || old.calls !== 1 || !old.committed) return;
    current.priorBrowser = old.browser;
    current.priorSource = old.source;
    current.sourceRun = old.sourceRun;
    if (!advice || !old.advice || current.advised || current.effort !== 'low') return;
    current.highRun = old.probe && expensive(old,wire) ? old.highRun + 1 : 0;
    if (old.sourceRun >= 3 && !history.notices.has('source')) return 'source';
    if (current.highRun >= 2 && !history.notices.has('reasoning')) return 'reasoning';
  }
  function event(session, e) {
    if (e.type?.startsWith('compaction/')) return forget(session);
    if (e.type === 'turn/end') { states.delete(session); lastAdvice.delete(session); return; }
    const state = states.get(session);
    if (!state) return;
    if (e.type === 'job/registered' && options.jobs!==false) return rememberJob(state,e.data);
    if (e.data?.turn !== state.turn || e.data?.step !== state.step) return;
    if (e.type === 'assistant/message' && !e.data.interrupted) {
      const blocks = e.data.message?.content;
      const calls = Array.isArray(blocks) ? blocks.filter(b => b?.type === 'tool-call') : [];
      if (calls.length !== 1) { state.failed = true; return; }
      const call = calls[0];
      state.request = {name:call.name,id:call.id};
      if (options.jobs!==false && shell(call.name) && typeof call.arguments === 'string' && call.arguments.length <= 131072) {
        try {
          const cmd = JSON.parse(call.arguments)?.command;
          if (typeof cmd === 'string' && cmd.length > 240) {
            state.command = {name:call.name,hash:digest(cmd),turn:state.turn,step:state.step};
          }
        } catch { /* Unknown arguments cannot establish a reference. */ }
      }
      const u = e.data.usage;
      if (u) state.usage = { inputTokens:u.inputTokens, outputTokens:u.outputTokens,
        cacheReadTokens:u.cacheReadTokens, cacheWriteTokens:u.cacheWriteTokens, totalTokens:u.totalTokens, reasoningTokens:u.reasoningTokens };
    }
    if (e.type === 'tool/result') {
      const msg = e.data.message, blocks = msg?.content;
      if (!msg?.isError && msg?.toolCallId === state.call && state.expected &&
          blocks?.length === 1 && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string' &&
          digest(blocks[0].text) === state.expected) state.committed = true;
    }
  }
  function project(exec, result, processed) {
    const state = states.get(exec.agent?.session);
    if (!state || state.failed || exec.parent || state.request?.id !== exec.callId ||
        state.request?.name !== exec.name || (exec.rootCallId && exec.rootCallId !== exec.callId)) return;
    state.calls++;
    const blocks = processed.result?.content, block = blocks?.[0];
    if (state.calls !== 1 || result.isError || exec.signal?.aborted || blocks?.length !== 1 ||
        block?.type !== 'text' || typeof block.text !== 'string' || !exec.callId) { state.failed = true; return; }
    const text = block.text;
    if ((shell(exec.name) && result.value===undefined) || preserveShellStatus(exec.name,result) ||
        processed.meta?.reason === 'aborted') {
      state.failed = true; return;
    }
    state.probe = ['read','grep','glob','web_search','web_fetch','pwsh','bash'].includes(exec.name) &&
      processed.meta?.reason === 'small' && !processed.changed;
    const command = exec.name === 'pwsh' ? exec.arguments?.command : undefined;
    state.source = state.advice && options.advice !== false && !state.history.notices.has('source') &&
      state.probe && sourceKey(command);
    state.sourceRun = state.source ? (state.source === state.priorSource ? state.sourceRun : 0) + 1 : 0;
    let shorter, reason;
    if (options.transitions!==false && !processed.changed && processed.meta?.reason === 'small' && result.value?.stdout?.text === text) {
      const snapshot = browserSnapshot(command,text);
      if (snapshot) {
        const prior = state.priorBrowser;
        const repeat = snapshot.same && prior?.key === snapshot.key && prior.deltas < 4;
        state.browser = { key:snapshot.key, deltas:repeat ? prior.deltas + 1 : 0 };
        if (repeat) { shorter = snapshot.short; reason = 'same_transition'; }
      }
    }
    if (options.jobs!==false && exec.name === 'job_list' && !processed.changed) {
      shorter = jobSummary(result.value, text, state.history);
      reason = 'completed_job_labels';
    }
    const change = shorter !== undefined && shorter.length < text.length;
    state.call = exec.callId; state.expected = digest(change ? shorter : text);
    if (!change) return;
    return { changed:true, result:{ ...processed.result, content:[{...block,text:shorter}] },
      meta:{...processed.meta, reason, returnedChars:textLength(shorter)} };
  }
  function recheck(session,reason,latest) {
    if (reason!=='reasoning') return true;
    const state=states.get(session),current=latest?.(session.id);
    return !!state?.lastId && current?.dispatch_verified===true && current.req_id===state.lastId;
  }
  function advise(session, decision, reason) {
    const state = states.get(session);
    if (state && decision?.kind==='enter' && Array.isArray(decision.messages) &&
      decision.messages.some(m=>['repeat-tool-reminder','smart-context'].includes(m.source?.kind))) {
      state.advised=true; lastAdvice.set(session,state.turn);
    }
    if (!reason || options.enabled===false || options.advice === false || !state?.advice || state.advised || state.history.notices.has(reason) || decision?.kind !== 'enter' || !Array.isArray(decision.messages) ||
        (decision.messages.length === 0 && (state.step === 1 || state.offered > 0)) ||
        decision.messages.some(m => ['user','repeat-tool-reminder','smart-context'].includes(m.source?.kind))) return decision;
    // A session can retain the notice across turns. Do not restate the same
    // suggestion until the context or the plugin lifecycle is reset.
    state.advised = true; lastAdvice.set(session,state.turn); state.history.notices.add(reason);
    return { ...decision, messages:[...decision.messages, notice(reason)] };
  }
  return { begin, event, project, advise, forget, rebase, recheck, dispose:() => { states = new WeakMap(); histories = new WeakMap(); lastAdvice = new WeakMap(); } };
}

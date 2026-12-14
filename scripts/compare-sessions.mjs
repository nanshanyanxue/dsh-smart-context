// SPDX-License-Identifier: MIT
import { counters,nativePrompt } from '../src/usage.js';
import { selectSession,sessionFiles,sessionLog,ownEvents } from './session-input.mjs';
// Read-only accounting: never print session content, request bodies or raw errors.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import {createHash} from 'node:crypto'; import {decodeSessionFrames} from '../src/session-codec.js';
import {recordUsage,aggregateLedger} from '../src/ledger.js';
import {isDeepStrictEqual} from 'node:util';
const args=process.argv.slice(2),arg=k=>args.includes(k)?args[args.indexOf(k)+1]:undefined;
const stamp=x=>typeof x==='number'?x:Date.parse(x),hash=x=>createHash('sha256').update(x).digest('hex').slice(0,12);
const home=process.env.DSH_HOME??path.join(os.homedir(),'.dsh');
const files=d=>fs.existsSync(d) && fs.lstatSync(d).isDirectory()
 ? fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isSymbolicLink()?[]:e.isDirectory()?files(path.join(d,e.name)):e.isFile()?[path.join(d,e.name)]:[]) : [];
function read(f){
 if(path.basename(f)==='session.v4.jsonl.zstd')return sessionLog(f).split(/\r?\n/).filter(Boolean).map(l=>JSON.parse(l));
 let b=fs.readFileSync(f);
 if(/\.zstd?$/.test(f))b=decodeSessionFrames(b);
 return b.toString().split(/\r?\n/).filter(Boolean).flatMap(l=>{try{return [JSON.parse(l)]}catch{return []}});
}
function compressionCount(data){
 const native=data.filter(r=>r.record_type==='native-compaction'&&r.status==='summary');
 const rows=native.length?native:data.filter(r=>r.record_type==='compaction'&&r.status==='success'||r.type==='compaction/summary');
 if(rows.length)return new Set(rows.map(r=>r.compaction_id??r.compactionId??r.data?.compactionId??r.seq??Symbol())).size;
 const calls=data.filter(r=>r.type==='tool/call'&&r.data?.name==='compress');
 const succeeded=calls.filter(c=>data.some(r=>r.type==='tool/result'&&r.seq>c.seq&&(r.data?.message?.toolCallId??r.data?.message?.source?.callId??r.data?.id??r.data?.callId)===(c.data?.id??c.data?.callId)&&(r.data?.message?.isError===false||r.data?.isError===false||r.data?.success===true)));
 return calls.length?succeeded.length:data.some(r=>r.type==='turn/start'||r.record_type==='policy')?0:null;
}
function estimate(data){const r=data.filter(x=>x.record_type==='compaction-benefit'),known=r.filter(x=>x.netBenefit?.status==='estimated'&&Number.isFinite(x.netBenefit.value));return {classification:'legacyEstimate',causal:false,status:known.length===r.length&&r.length?'estimated':'unknown',value:known.length===r.length&&r.length?known.reduce((n,x)=>n+x.netBenefit.value,0):null,coverage:{known:known.length,total:r.length},unit:'tokens',interpretation:'before_after_estimate_not_causal_savings',netCreditSavings:null};}
const identity=r=>r.session_hash??r.session_id??r.session;
const purpose=p=>['user','conversation','main'].includes(p)?'main':['compaction','summary'].includes(p)?'summary':['title','session-title'].includes(p)?'title':p==='other'?'other':'unknown';
const failed=r=>r.http_status>=400||['error','failed','failure','aborted'].includes(r.observation)||r.status==='failed';
function row(r,p=purpose(r.purpose)){return recordUsage(r.raw_usage??r.usage??{}, {purpose:p,duration:r.total_ms??r.duration,ttft:r.ttft_ms??r.ttft,failed:failed(r),usageMissing:!(r.raw_usage??r.usage),crossSourceMatched:!!r._crossMatched,observedAt:stamp(r.ts),compactionId:r.compaction_id??r.compactionId,attribution:'explicit'});}
function exactUsage(a,b){if(!a||!b)return false;const x=recordUsage(a);return isDeepStrictEqual(a,b)&&x.prompt!==null&&x.completion!==null;}
function dedup(data,source){const m=new Map();for(const r of data){if(r.record_type!=='request'&&!r.raw_usage&&!(r.req_id&&(r.observation||r.http_status)))continue;if(r.record_type&&r.record_type!=='request')continue;const key=r.req_id?JSON.stringify([source,r.req_id,r.attempt_id??r.attempt??null]):Symbol(),old=m.get(key);if(!old||r.final_wire_verified&&!old.final_wire_verified)m.set(key,{...r,_source:source});}return [...m.values()];}
// Search the same ±1 s window in both directions. Check numeric evidence
// only for time candidates, never clone all pairs of recorded usage objects.
function timeIndex(rows){
 const buckets=new Map();
 for(const r of rows){
  const t=stamp(r.ts);
  if(!Number.isFinite(t))continue;
  const k=Math.floor(t/1000);
  if(!buckets.has(k))buckets.set(k,[]);
  buckets.get(k).push(r);
 }
 return r=>{
  const at=stamp(r.ts);
  if(!Number.isFinite(at))return [];
  const k=Math.floor(at/1000);
  return [k-1,k,k+1].flatMap(x=>buckets.get(x)??[]).filter(q=>Math.abs(stamp(q.ts)-at)<=1000 &&
    (!identity(q)||!identity(r)||identity(q)===identity(r)) &&
    (purpose(q.purpose)==='unknown'||purpose(r.purpose)==='unknown'||purpose(q.purpose)===purpose(r.purpose)));
 };
}
function mergeSources(wire,smart){
 const rows=[...wire],ambiguous=[];let crossMatched=0;
 const wireNear=timeIndex(wire),smartNear=timeIndex(smart);
 for(const s of smart){
  const nearby=wireNear(s), candidates=nearby.filter(w=>exactUsage(s.raw_usage,w.raw_usage));
  if(candidates.length===1 && smartNear(candidates[0]).filter(t=>exactUsage(t.raw_usage,candidates[0].raw_usage)).length===1){
   const w=candidates[0];
   Object.assign(w,{purpose:purpose(s.purpose)==='unknown'?w.purpose:s.purpose,session_hash:identity(s)??identity(w),schema:s.schema??w.schema,_crossMatched:true});
   crossMatched++;
  } else if(nearby.length)ambiguous.push(s);
  else rows.push(s);
 }
 return {rows,crossMatched,ambiguous};
}
function titleWindows(data){return data.filter(r=>r.type==='session/title-llm-request').map(s=>{const e=data.find(r=>r.type==='session/title'&&r.seq>s.seq);return e?{start:stamp(s.time),end:stamp(e.time),messages:Array.isArray(s.data?.messages)?s.data.messages.length+(s.data.system?1:0):null}:null;}).filter(Boolean);}
let telemetryCache,sessionCache;
function telemetry(){if(!telemetryCache){const f=files(path.join(home,'telemetry'));telemetryCache=mergeSources(dedup(f.filter(f=>/wire-tap.*jsonl$/.test(f)).flatMap(read),'wire'),dedup(f.filter(f=>/smart-context-.*jsonl$/.test(f)).flatMap(read),'smart'));}return telemetryCache;}
// A comparison may need to disambiguate another session's title or an
// unscoped request. Retain only numeric evidence, not the other logs.
const windows=new Map();
function otherEvidence(current,kind){
 sessionCache??=files(path.join(home,'sessions')).filter(f=>path.basename(f)==='session.v4.jsonl.zstd');
 return sessionCache.filter(f=>path.resolve(f)!==path.resolve(current)).flatMap(f=>{
  if(!windows.has(f)){
   const data=ownEvents(read(f)),ends=data.filter(r=>r.type==='step/end'),replies=data.filter(r=>r.type==='assistant/message'&&r.data?.usage);
   const claims=[];
   for(const s of data.filter(r=>r.type==='step/start')){
    const e=ends.find(r=>r.seq>s.seq&&r.data?.turn===s.data?.turn&&r.data?.step===s.data?.step);
    const a=e&&replies.find(r=>r.seq>s.seq&&r.seq<e.seq);
    if(!a)continue;
    const u=a.data.usage;
    claims.push({start:stamp(s.time),end:stamp(e.time),total:u.totalTokens,output:u.outputTokens,prompt:nativePrompt(u)});
   }
   windows.set(f,{claims,titles:titleWindows(data)});
  }
  return windows.get(f)[kind];
 });
}
function locate(input){
 if(fs.existsSync(input))return input;
 if(/^[a-f0-9]{8,32}$/i.test(input)){
  try{return selectSession(sessionFiles(home),input).file;}catch{throw Error('INPUT_NOT_UNIQUE');}
 }
 const found=files(path.join(home,'sessions')).filter(f=>f.includes(input)&&path.basename(f)==='session.v4.jsonl.zstd');
 if(found.length!==1)throw Error('INPUT_NOT_UNIQUE');
 return found[0];
}
function load(input,selector){
 const file=locate(input);
 if(!fs.lstatSync(file).isFile())throw Error('INPUT_NOT_UNIQUE');
 let data=read(file);
 const headers=data.map((r,i)=>({r,i})).filter(({r})=>r.type==='session'&&typeof r.id==='string');
 let nativeSelected=false;
 if(headers.length){
  if(!selector&&headers.length>1)throw Error('AMBIGUOUS_SESSION');
  if(selector){const selected=headers.filter(({r})=>r.id===selector||hash(r.id)===selector);if(selected.length!==1)throw Error('SESSION_NOT_FOUND');const index=headers.indexOf(selected[0]);data=data.slice(selected[0].i,headers[index+1]?.i??data.length);nativeSelected=true;}
  data=ownEvents(data);
 }
 const ids=[...new Set(data.map(identity).filter(Boolean))];
 if(selector&&!nativeSelected){const selected=ids.filter(x=>x===selector||x===hash(selector));if(selected.length!==1)throw Error('SESSION_NOT_FOUND');data=data.filter(r=>identity(r)===selected[0]);}else if(ids.length>1)throw Error('AMBIGUOUS_SESSION');
 let rows=[],matched=0,ambiguousSteps=0,activeDuration=null,agentSteps=null,attributionAmbiguities=0,crossSourceMatched=0,unattributed=[];
 const warnings=[];
 if(data.some(r=>r.type==='step/start')){
  const sid=data.find(r=>r.type==='session')?.id,sh=typeof sid==='string'?hash(sid):null,turns=data.filter(r=>r.type==='turn/start');
  const intervals=turns.map(t=>{const e=data.find(x=>x.type==='turn/end'&&x.seq>t.seq&&x.data?.turn===t.data?.turn);return e?stamp(e.time)-stamp(t.time):null});
  if(intervals.length&&intervals.every(Number.isFinite))activeDuration=intervals.reduce((a,b)=>a+b,0);
  const pool=telemetry();crossSourceMatched=pool.crossMatched;
  const used=new Set(),ambiguousCandidates=[],foreignClaims=otherEvidence(file,'claims'),starts=data.filter(r=>r.type==='step/start'),ends=data.filter(r=>r.type==='step/end');agentSteps=starts.length;
  for(const s of starts){
   const end=ends.find(e=>e.data?.turn===s.data?.turn&&e.data?.step===s.data?.step&&e.seq>s.seq),a=end&&data.find(r=>r.type==='assistant/message'&&r.seq>s.seq&&r.seq<end.seq&&r.data?.usage);
   // Agent-only steps do not prove another billed request.
   if(!a)continue;
   const u=a.data.usage,prompt=nativePrompt(u);
   const candidates=pool.rows.filter(w=>!used.has(w)&&(['main','unknown'].includes(purpose(w.purpose))||(w.purpose==='other'&&!identity(w)&&w.schema!==2))&&(!identity(w)||identity(w)===sh)&&stamp(w.ts)>=stamp(s.time)&&stamp(w.ts)<=stamp(end.time)&&w.raw_usage&&Number.isFinite(u.totalTokens)&&counters(w.raw_usage).total===u.totalTokens&&recordUsage(w.raw_usage).prompt===prompt&&recordUsage(w.raw_usage).completion===u.outputTokens&&(!Number.isFinite(u.cacheReadTokens)||recordUsage(w.raw_usage).cached===u.cacheReadTokens));
   const foreignClaim=candidates.some(w=>!identity(w)&&foreignClaims.some(c=>stamp(w.ts)>=c.start&&stamp(w.ts)<=c.end&&counters(w.raw_usage).total===c.total&&recordUsage(w.raw_usage).completion===c.output&&recordUsage(w.raw_usage).prompt===c.prompt));
   const scoped=pool.rows.filter(w=>!used.has(w)&&sh&&identity(w)===sh&&(['main','unknown'].includes(purpose(w.purpose))||(w.purpose==='other'&&!identity(w)&&w.schema!==2))&&stamp(w.ts)>=stamp(s.time)&&stamp(w.ts)<=stamp(end.time));
   if(candidates.length!==1&&scoped.length&&candidates.every(w=>identity(w)===sh)){
    // Real, explicitly session-owned requests take precedence over synthetic native usage.
    // They may be retries; the native assistant usage must not be billed a second time.
    for(const w of scoped){used.add(w);rows.push({...row(w),attribution:'explicit_session_request_native_usage_not_added'});}
    ambiguousSteps++;warnings.push('NATIVE_USAGE_NOT_ADDED_TO_OBSERVED_REQUESTS');continue;
   }
   if(candidates.length===1&&!foreignClaim){const w=candidates[0];used.add(w);rows.push({...row(w,'main'),attribution:'step_time_exact_usage'});matched++;}
   else {rows.push({...recordUsage({prompt_tokens:prompt,cached_tokens:u.cacheReadTokens,completion_tokens:u.outputTokens},{purpose:'main',duration:stamp(end.time)-stamp(s.time),usageMissing:false}),attribution:candidates.length?'ambiguous':'session_usage_only'});if(candidates.length){ambiguousSteps++;for(const w of candidates){used.add(w);ambiguousCandidates.push(row(w,'unknown'));}warnings.push('MAIN_ATTRIBUTION_AMBIGUOUS_EXCLUDED');}}
  }
  const foreignWindows=otherEvidence(file,'titles');
  for(const w of pool.rows.filter(w=>!used.has(w)&&sh&&identity(w)===sh&&purpose(w.purpose)==='title')){used.add(w);rows.push(row(w));}
  for(const win of titleWindows(data)){
   const candidates=pool.rows.filter(w=>!used.has(w)&&(['title','unknown'].includes(purpose(w.purpose))||(w.purpose==='other'&&w.schema!==2))&&(!identity(w)||identity(w)===sh)&&(win.messages===null||w.messages_count===win.messages)&&stamp(w.ts)>=win.start&&stamp(w.ts)<=win.end),overlaps=candidates.some(w=>foreignWindows.some(t=>stamp(w.ts)>=t.start&&stamp(w.ts)<=t.end));
   if(candidates.length===1&&!overlaps){used.add(candidates[0]);rows.push({...row(candidates[0],'title'),attribution:'unique_title_window_after_exact_main_matching'});}
   else if(candidates.length){attributionAmbiguities++;warnings.push('TITLE_ATTRIBUTION_AMBIGUOUS');for(const w of candidates){used.add(w);if(sh&&identity(w)===sh)rows.push(row(w));else ambiguousCandidates.push(row(w,'unknown'));}}
  }
  for(const w of pool.rows.filter(w=>!used.has(w)&&sh&&identity(w)===sh)){used.add(w);rows.push(row(w));}
  const begin=Math.min(...turns.map(t=>stamp(t.time))),end=Math.max(...data.filter(r=>r.type==='turn/end').map(r=>stamp(r.time)));
  const unresolved=pool.rows.filter(w=>!used.has(w)&&!identity(w)&&stamp(w.ts)>=begin&&stamp(w.ts)<=end);
  unattributed=[...ambiguousCandidates,...unresolved.map(r=>row(r,'unknown'))];
  if(unresolved.length){attributionAmbiguities+=unresolved.length;warnings.push('UNATTRIBUTED_CONCURRENT_OBSERVATIONS_EXCLUDED');}
  const mirrorAmbiguous=pool.ambiguous.filter(w=>sh&&identity(w)===sh);attributionAmbiguities+=mirrorAmbiguous.length;if(mirrorAmbiguous.length)warnings.push('CROSS_SOURCE_MATCH_AMBIGUOUS_EXCLUDED');
  data=[...data,...files(path.join(home,'telemetry')).filter(f=>/smart-context-.*jsonl$/.test(f)).flatMap(read).filter(r=>sh&&identity(r)===sh&&r.record_type==='compaction-benefit')];
 }else{
  const merged=mergeSources(dedup(data.filter(r=>!r.record_type),'wire'),dedup(data.filter(r=>r.record_type),'smart'));crossSourceMatched=merged.crossMatched;attributionAmbiguities=merged.ambiguous.length;rows=merged.rows.map(r=>row(r));if(merged.ambiguous.length)warnings.push('CROSS_SOURCE_MATCH_AMBIGUOUS_EXCLUDED');
 }
 // Native summaries prove a separate request only when the host says it called an LLM.
 // Embedded compress.content summaries have no such event and add no request here.
 const nativeSummary=new Map();
 for(const r of data.filter(r=>r.type==='compaction/summary'&&r.data?.llmStreamCall===true))nativeSummary.set(r.data.compactionId??r.seq??Symbol(),r);
 const nativeRows=[...nativeSummary.values()].map(event=>{const u=event.data.usage;const usage=u?{...u,prompt_tokens:u.prompt_tokens??nativePrompt(u),cached_tokens:u.cached_tokens??u.cacheReadTokens,completion_tokens:u.completion_tokens??u.outputTokens}:{};return {event,row:{...recordUsage(usage,{purpose:'summary',usageMissing:!u}),attribution:'native_summary_usage_only'}};});
 const observedSummary=rows.filter(r=>r.purpose==='summary'),summaryUsed=new Set();
 const inNativeWindow=(n,r)=>{
  if(r.failed)return false;
  const id=n.event.data.compactionId;
  if(id&&r.compactionId)return id===r.compactionId;
  const start=data.find(e=>e.type==='compaction/start'&&e.seq<n.event.seq&&e.data?.compactionId===id);
  return !!start&&Number.isFinite(stamp(start.time))&&Number.isFinite(stamp(n.event.time))&&r.observedAt>=stamp(start.time)&&r.observedAt<=stamp(n.event.time);
 };
 const corresponds=(n,r)=>{
  const id=n.event.data.compactionId;
  if(id&&r.compactionId)return id===r.compactionId&&!r.failed;
  if(r.failed||n.row.prompt===null||n.row.completion===null)return false;
  const start=data.find(e=>e.type==='compaction/start'&&e.seq<n.event.seq&&e.data?.compactionId===id);
  if(start&&Number.isFinite(stamp(start.time))&&Number.isFinite(stamp(n.event.time))&&!(r.observedAt>=stamp(start.time)&&r.observedAt<=stamp(n.event.time)))return false;
  return ['prompt','cached','completion','reasoning'].every(k=>n.row[k]===null||n.row[k]===r[k]);
 };
 const missingSummary=[];let ambiguousNativeSummary=0;
 for(const n of nativeRows){
  const candidates=observedSummary.filter(r=>!summaryUsed.has(r)&&corresponds(n,r)),related=observedSummary.filter(r=>inNativeWindow(n,r));
  if(candidates.length===1&&nativeRows.filter(other=>corresponds(other,candidates[0])).length===1)summaryUsed.add(candidates[0]);
  else if(!n.event.data.usage&&related.length===1&&nativeRows.filter(other=>inNativeWindow(other,related[0])).length===1)summaryUsed.add(related[0]);
  else if(candidates.length||related.length||observedSummary.some(r=>corresponds(n,r))){ambiguousNativeSummary++;warnings.push('NATIVE_SUMMARY_MATCH_AMBIGUOUS_EXCLUDED');}
  else missingSummary.push(n.row);
 }
 rows.push(...missingSummary);
 if(missingSummary.length)warnings.push('NATIVE_SUMMARY_USAGE_ONLY');
 crossSourceMatched=rows.filter(r=>r.crossSourceMatched).length;
 const groups=Object.fromEntries(['main','summary','title','other','unknown'].map(p=>[p,aggregateLedger(rows.filter(r=>r.purpose===p))])),compatible=aggregateLedger(rows.filter(r=>['main','summary'].includes(r.purpose)));
 const allObserved=aggregateLedger(rows);
 const nativeSummaryEvidence={total:nativeRows.length,matched:summaryUsed.size,missingObservation:missingSummary.length,ambiguous:ambiguousNativeSummary};
 if(ambiguousNativeSummary){attributionAmbiguities+=ambiguousNativeSummary;for(const ledger of [groups.summary,compatible,allObserved]){for(const k of ['prompt','cached','completion','reasoning','credit','wireDuration','weightedCached','missedInput','outputReasoningShare'])ledger[k]=null;ledger.coverage.nativeSummary=nativeSummaryEvidence;}}
 const turnTimes=data.filter(r=>r.type==='turn/start'||r.type==='turn/end').map(r=>stamp(r.time)).filter(Number.isFinite),times=turnTimes.length?turnTimes:data.map(r=>stamp(r.time??r.ts)).filter(Number.isFinite);
 return {source:hash(input),schema:2,...compatible,scope:'main+summary (compatibility totals)',steps:groups.main.steps,...groups,nativeSummaryEvidence,allObserved:{...allObserved,scope:'uniquely attributed requests across all purposes; unresolved mirrors excluded',attributionComplete:attributionAmbiguities===0&&ambiguousSteps===0},unattributedObserved:{...aggregateLedger(unattributed),scope:'unowned time-window candidates; excluded from session totals'},accounting:{primarySource:'wire',crossSourceRule:'unique timestamp within 1000ms + exact prompt/cache/completion/reasoning/credit; source-local request IDs',ttftP90Method:'nearest_rank',reasoning:'subset of completion, never added again',missingValues:'null; observedCredit sums known entries only',netSavings:'not established by observational A/B'},agentSteps,activeDuration,summarySteps:groups.summary.steps,titleSteps:groups.title.steps,excludedOther:groups.other.steps+groups.unknown.steps,wireMatched:matched,crossSourceMatched,ambiguousSteps,attributionAmbiguities,warnings:[...new Set(warnings)],wallClock:times.length?Math.max(...times)-Math.min(...times):null,compressionCount:compressionCount(data),estimatedTokenBalance:estimate(data),legacyEstimate:estimate(data),netCreditSavings:null};
}
try{
 if(!arg('--left')||!arg('--right'))throw Error('ARGUMENTS');
 const result={left:load(arg('--left'),arg('--left-session')??arg('--session')),right:load(arg('--right'),arg('--right-session')??arg('--session'))};
 if(args.includes('--json'))console.log(JSON.stringify(result,null,2));else console.table(Object.entries(result).map(([side,r])=>({side,main:r.main.steps,summary:r.summary.steps,title:r.title.steps,other:r.other.steps,unknown:r.unknown.steps,mainCredit:r.main.credit,summaryCredit:r.summary.credit,allObservedCredit:r.allObserved.credit,observedCredit:r.allObserved.observedCredit,creditCoverage:`${r.allObserved.coverage.credit.known}/${r.allObserved.coverage.credit.total}`,ttftMedian:r.main.ttftMedian,ttftP90:r.main.ttftP90,compression:r.compressionCount,ambiguities:r.attributionAmbiguities})));
}catch(e){console.error(['AMBIGUOUS_SESSION','SESSION_NOT_FOUND','INPUT_NOT_UNIQUE'].includes(e.message)?e.message:'COMPARE_FAILED');process.exitCode=1;}

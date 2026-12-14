// SPDX-License-Identifier: MIT
const numeric=x=>typeof x==='number'&&Number.isFinite(x)?x:null;
import { counters } from './usage.js';
export function recordUsage(raw={},meta={}) {
 const u=raw?.usage??raw??{}; const pick=(...v)=>v.map(numeric).find(x=>x!==null)??null;
 const {prompt,cached,completion,reasoning,credit}=counters(u);
 const result={...meta,raw_usage:structuredClone(u),prompt,cached,completion,reasoning,credit,
   ttft:pick(meta.ttft,u.ttft),duration:pick(meta.duration,u.duration),netBenefit:meta.netBenefit??{status:'unknown',value:null}};
 result.netBenefit={...result.netBenefit,classification:'legacyEstimate',causal:false};
 return result;
}
export function aggregateLedger(rows){
 const total=k=>rows.length&&rows.every(r=>numeric(r[k])!==null)?rows.reduce((s,r)=>s+r[k],0):null;
 const prompt=total('prompt'),cached=total('cached');
 const times=rows.map(r=>r.ttft).filter(x=>numeric(x)!==null&&x>=0).sort((a,b)=>a-b);
 const completion=total('completion'),reasoning=total('reasoning');
 const observedCredit=rows.some(r=>numeric(r.credit)!==null)?rows.reduce((s,r)=>s+(numeric(r.credit)??0),0):null;
 return {steps:rows.length,prompt,cached,completion,reasoning,credit:total('credit'),observedCredit,activeDuration:null,wireDuration:total('duration'),weightedCached:prompt>0&&cached!==null?cached/prompt:null,missedInput:prompt!==null&&cached!==null?prompt-cached:null,ttftMedian:times.length?(times[Math.floor((times.length-1)/2)]+times[Math.ceil((times.length-1)/2)])/2:null,ttftP90:times.length?times[Math.ceil(times.length*.9)-1]:null,outputReasoningShare:completion>0&&reasoning!==null?reasoning/completion:null,coverage:Object.fromEntries(['prompt','cached','completion','reasoning','credit','duration','ttft'].map(k=>[k,{known:rows.filter(r=>numeric(r[k])!==null).length,total:rows.length}])),counts:{requests:rows.length,failed:rows.filter(r=>r.failed).length,missingUsage:rows.filter(r=>r.usageMissing??(r.prompt===null&&r.completion===null)).length},netBenefit:{status:'unknown',value:null,classification:'legacyEstimate',causal:false}};
}

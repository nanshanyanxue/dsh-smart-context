// SPDX-License-Identifier: MIT
// Numeric-only joins for the explicit --phases selection. Do not execute
// command text or open a path named in it. Event timestamps are wall time.
import {ownEvents} from './session-input.mjs';
import {measureEfficiency,streamTimes,timingStats} from '../src/efficiency-stats.js';
import {readAllTextKey,preserveShellStatus} from '../src/efficiency.js';
import {counters} from '../src/usage.js';

const valid=x=>Number.isSafeInteger(x)&&x>=0;
const stamp=x=>typeof x==='number'?x:Date.parse(x);
const stepKey=d=>valid(d?.turn)&&valid(d?.step)?d.turn+'/'+d.step:null;
function unique(map,k,v) {if(k!==null && k!==undefined)map.set(k,map.has(k)?null:v);}

function classify(call,settled,d){
  if(!call || call.name!=='pwsh' || !settled || d.message?.isError ||
     settled.kind!=='pwsh' || settled.status!=='completed' || settled.detail!=='exit code: 0' ||
     typeof call.arguments!=='string' || call.arguments.length>65536)return;
  const blocks=d.message?.content;
  if(!Array.isArray(blocks)||blocks.length!==1||blocks[0]?.type!=='text' ||
     typeof blocks[0].text!=='string' || blocks[0].text.length>48000 ||
     preserveShellStatus('pwsh',{content:blocks}))return;
  let args;try{args=JSON.parse(call.arguments);}catch{return;}
  if(!args || args.run_in_background)return;
  const command=args.command,key=readAllTextKey(command);
  if(!key)return;
  const locate=/\.(?:last)?indexof\s*\(|::matches?\s*\(|-match\b/i.test(command);
  if(locate) {
    const offsets=Array.from(blocks[0].text.matchAll(/\b\d{4,9}\b/g),x=>Number(x[0]));
    return {key,offsets};
  }
  const ranges=Array.from(command.matchAll(/\.Substring\s*\(\s*(\d{4,})\s*,\s*(\d+)\s*\)/gi),
    m=>[Number(m[1]),Number(m[1])+Number(m[2])]);
  if(ranges.length && ranges.every(([a,b])=>valid(a)&&valid(b)&&a<b))return {key,ranges};
}
function covers(search,window) {
  return !!(search?.offsets && window?.ranges && search.key===window.key &&
    window.ranges.every(([a,b])=>search.offsets.some(n=>a<=n&&n<b)));
}
export function stepProfile(log,records,hash) {
  const pairs=new Map(),start=new Map(),end=new Map(),assistant=new Map(),calls=new Map(),
    settled=new Map(),probes=new Map(),byStep=new Map();
  const groups=measureEfficiency(records,[hash],(native,request)=>unique(pairs,stepKey(native),request));
  for(const e of ownEvents(log)) {
    if(e.surfaceOp?.op==='replace')continue;
    const d=e.data,k=stepKey(d),t=stamp(e.time);
    if(e.type==='job/settled'){unique(settled,d?.toolCall?.callId,d);continue;}
    if(k===null)continue;
    switch(e.type){
      case 'step/start':unique(start,k,t);break;
      case 'step/end':unique(end,k,t);break;
      case 'assistant/message':unique(assistant,k,{time:t,data:d});break;
      case 'tool/call':
        unique(calls,d.callId,d);
        byStep.set(k,(byStep.get(k)??0)+1);
        break;
      case 'tool/result':{
        const id=d.message?.toolCallId,call=calls.get(id);
        if(stepKey(call)===k)unique(probes,k,classify(call,settled.get(id),d));
      }
    }
  }
  const spans={betweenSteps:[],stepToRequest:[],requestToFirstGroup:[],firstGroupToMessage:[]};
  let known=0,direct=0,append=0,uncached=0,cachePairs=0;
  const window={positions:0,extractions:0,afterLookup:0,beforeLookup:0,withUsage:0,lowReasoning:0};
  const validPairs=new Map(),elapsed=[];
  for(const [k,a] of assistant){
    if(!a)continue;
    const from=start.get(k),to=a.time,{turn,step}=a.data;
    if(!valid(from)||!valid(to)||to<from||a.data.interrupted)continue;
    const previous=end.get(turn+'/'+(step-1));
    if(valid(previous) && previous<=from)spans.betweenSteps.push(from-previous);
    const request=pairs.get(k),wire=stamp(request?.ts);
    const timing=streamTimes(a.data,from,to);
    if(!request||!timing||!valid(wire)||wire<from)continue;
    const first=from+Math.min(...[timing.reasoning,timing.visible].filter(valid));
    if(!valid(first)||wire>first)continue;
    spans.stepToRequest.push(wire-from);spans.requestToFirstGroup.push(first-wire);
    spans.firstGroupToMessage.push(to-first);
    known++;
    if(request.session_source==='als')direct++;
    validPairs.set(k,request);
  }
  for(const [k,a] of assistant) {
    if(!a)continue;
    const {turn,step}=a.data,prev=turn+'/'+(step-1),next=turn+'/'+(step+1);
    const before=validPairs.get(prev),current=validPairs.get(k),proof=current?.prefix_proof;
    if(before&&current && before.plugin_version===current.plugin_version &&
       before.provider===current.provider && before.model===current.model &&
       proof?.pureAppend===true && proof.oldPrefixByteIdentical===true && proof.stableByteIdentical===true &&
       proof.oldMessagesByteIdentical===true && proof.previousMessageCount===before.messages_count &&
       current.messages_count>before.messages_count) {
      append++;
      const u=counters(current.raw_usage);
      if(valid(u.prompt)&&valid(u.cached)){uncached+=u.prompt-u.cached;cachePairs++;}
    }
    const read=key=>byStep.get(key)===1?probes.get(key):undefined;
    const v=read(k);
    if(v?.offsets)window.positions++;
    if(!v?.ranges)continue;
    window.extractions++;
    if(covers(read(next),v))window.beforeLookup++;
    if(!covers(read(prev),v))continue;
    window.afterLookup++;
    if(!current)continue;
    const n=counters(current.raw_usage).reasoning;
    if(valid(n)){window.withUsage++;if(n<=1)window.lowReasoning++;}
    elapsed.push(a.time-start.get(k));
  }
  return {sessionHash:hash,matched:groups.reduce((n,g)=>n+g.matchedSteps,0),timed:known,direct,
    ...Object.fromEntries(Object.entries(spans).map(([k,v])=>[k,timingStats(v)])),
    comparableAppend:{count:append,withCache:cachePairs,uncached:cachePairs?uncached:null},
    literalOffsets:{...window,stepToMessage:timingStats(elapsed)}};
}

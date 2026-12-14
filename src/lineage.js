// SPDX-License-Identifier: MIT
// Index the host's explicit source sequence list. A summary can itself be
// replaced, and a surface ordering can run backwards in event number.
const natural=x=>Number.isSafeInteger(x)&&x>=0;
const ordinal=x=>natural(x)?x:null;
const roles=new Map([['assistant/message','assistant'],['user/message','user'],['tool/result','result']]);
const visible=e=>{
  if(e?.type==='compaction/summary')return e.data?.summary;
  if(!roles.has(e?.type))return [];
  return e.data?.message?.content;
};
function location(e) {
  return {seq:e.seq,turn:ordinal(e.data?.turn),step:ordinal(e.data?.step),
    kind:e.type==='compaction/summary'?'summary':roles.get(e.type)??'other'};
}
export function compactionFacts(data) {
  return {source_count:Array.isArray(data?.shadowedSeqs)?data.shadowedSeqs.length:null,
    shadowed_tokens_estimated:ordinal(data?.shadowedTokenCount),
    summary_tokens:ordinal(data?.usage?.totalTokens)};
}
export function traceContext(events,{query,seq,limit=24}={}) {
  if (!Array.isArray(events) || events.length>500000 || !natural(limit) || !limit || limit>100 ||
      (seq!==undefined && !natural(seq)) || (query!==undefined && (typeof query!=='string' ||
      !query.trim() || query.length>128 || /[\r\n\0]/u.test(query)))) throw Error('invalid-input');
  const index=new Map(), operations=[], links=new Map(), byMeter=new Map();
  let unpaired=0;
  for(const [i,e] of events.entries()) {
    if (e.type==='session') continue;
    if(!natural(e.seq)||index.has(e.seq))throw Error('invalid-sequence');
    index.set(e.seq,e);
    if (!['compaction/summary','compaction/prune'].includes(e.type))continue;
    const replacement=events[i+1], sources=e.data?.shadowedSeqs;
    const paired=replacement?.seq===e.seq+1 && replacement.surfaceOp?.op==='replace' &&
      Array.isArray(sources) && sources.length>0 && sources.every(s=>natural(s)&&s<e.seq&&index.has(s)) &&
      new Set(sources).size===sources.length;
    if(!paired) unpaired++;
    const op={seq:e.seq,kind:e.type==='compaction/summary'?'summary':'prune',
      replacement:paired?replacement.seq:null,...compactionFacts(e.data)};
    operations.push(op);
    if (paired) {
      const node={seq:e.seq,sources};
      links.set(replacement.seq,node);byMeter.set(e.seq,node);
    }
  }
  const root=seq===undefined?null:byMeter.get(seq)??links.get(seq);
  if(seq!==undefined&&!root)throw Error('unknown-or-unpaired');
  const selection=new Set(),visited=new Set();
  if (root) {
    const todo=[root];
    while(todo.length) {
      const node=todo.pop();
      if(visited.has(node.seq))continue;
      visited.add(node.seq);
      for(const source of node.sources) {
        const earlier=links.get(source);
        if(earlier)todo.push(earlier);
        else if(index.get(source).surfaceOp?.op==='replace')throw Error('unpaired-source');
        else selection.add(source);
      }
    }
  }
  const results=[];
  let matched=0;
  if(query!==undefined||root) for(const e of index.values()) {
    if(root) { if(!selection.has(e.seq))continue; }
    else if(e.surfaceOp?.op==='replace')continue;
    if(query!==undefined) {
      const blocks=visible(e);
      if(!Array.isArray(blocks)||!blocks.some(b=>b?.type==='text'&&typeof b.text==='string'&&b.text.includes(query)))continue;
    }
    matched++;
    if(results.length<limit)results.push(location(e));
  }
  return {operations:operations.slice(-limit),operationCount:operations.length,unpaired,
    generations:visited.size,originalNodes:selection.size,matched,omitted:matched-results.length,results};
}

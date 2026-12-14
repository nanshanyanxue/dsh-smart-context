// SPDX-License-Identifier: MIT
import { redact } from './redact.js';
import { isDump } from './spill.js';

// Literal queries over one already-authorized in-memory source. No filesystem
// access, regular expression input, eval, subcommands, or persistent cache.
export function slices(text,queries,{radius=260,budget=6800,perQuery=1,exactRanges=false}={}) {
  if (typeof text !== 'string' || text.length > 8*1024*1024 || text.includes('\0') ||
      !Array.isArray(queries) || queries.length < 1 || queries.length > 12 ||
      !Number.isSafeInteger(radius) || radius<40 || radius>2000 ||
      !Number.isSafeInteger(perQuery) || perQuery<1 || perQuery>4 ||
      !Number.isSafeInteger(budget) || budget<1024 || budget>12000) throw Error('invalid-bounds');
  if (!text.isWellFormed() || isDump(text)) throw Error('unsafe-input');
  // Bound the scan and redact before excerpting to avoid splitting a secret.
  // Keep offsets stable. Refuse ambiguous encodings and withhold the
  // entire requested range if it touches a detected credential.
  const clean=redact(text,{markOffsets:true});
  if (clean.unsafe || clean.text.length!==text.length) throw Error('sensitive-input');
  text=clean.text;
  const hits=[], pending=[];
  for (const [index,item] of queries.entries()) {
    if (typeof item !== 'string' || !item || item.length>128 || !item.isWellFormed() || /[\r\n\0]/.test(item) || redact(item).redactions)
      throw Error('invalid-query');
    const exact=exactRanges && /^@(\d+)\.\.(\d+)$/.exec(item);
    const position=/^@\d+$/.test(item);
    let start = exact ? Number(exact[1]) : position ? Number(item.slice(1)) : text.indexOf(item);
    for (let n=1;n<=perQuery;n++) {
      const end=exact ? Number(exact[2]) : start+(position?1:item.length);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || end<=start || end>text.length) {
        hits.push({query:index+1,at:null}); break;
      }
      const next=position||exact ? -1 : text.indexOf(item,start+1);
      hits.push({query:index+1,at:start,more:next>=0,...(perQuery>1&&!exact&&!position?{occurrence:n}:{})});
      const left=exact?start:Math.max(0,start-radius), right=exact?end:Math.min(text.length,end+radius);
      pending.push({ hit:hits.at(-1), start:left>0 && /[\uDC00-\uDFFF]/.test(text[left]) ? left-1 : left,
        end:right<text.length && /[\uDC00-\uDFFF]/.test(text[right]) ? right+1 : right });
      if (next<0) break;
      start=next;
    }
  }
  const ranges=[];
  // Do not let an oversized or private neighbour suppress independent
  // safe matches. Omitted hits are still explicitly marked.
  let skipped=0,remaining=budget;
  for (const r of pending.sort((a,b)=>a.start-b.start || a.end-b.end)) {
    const old=ranges.at(-1);
    const overlap=old && old.end>=r.start;
    const cost=overlap ? Math.max(0,r.end-old.end) : r.end-r.start;
    if (cost>remaining || text.slice(r.start,r.end).includes('\0')) { skipped++;continue; }
    remaining-=cost;
    if (overlap) old.end=Math.max(old.end,r.end);
    else ranges.push({start:r.start,end:r.end});
  }
  const excerpts=ranges.map(({start,end})=>({start,end,text:text.slice(start,end)}));
  for(const hit of hits) hit.included=false;
  for(const r of pending) r.hit.included=excerpts.some(x=>x.start<=r.start && x.end>=r.end);
  return {length:text.length,hits,excerpts,omitted:skipped};
}

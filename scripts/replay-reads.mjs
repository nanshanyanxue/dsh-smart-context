// SPDX-License-Identifier: MIT
// Offline counterfactual. Never execute a recorded command or open a named source.
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {sessionFiles,sessionLog,ownEvents} from './session-input.mjs';
import {createSpiller,textLength} from '../src/spill.js';
import {redact} from '../src/redact.js';

const spool=createSpiller({fs:{mkdir(){throw Error('offline');}}});
export async function projectRead(original,{recoverMask=false}={}) {
  const {content,value}=original;
  if (!Array.isArray(value?.lines) || content?.length!==1 || typeof content[0]?.text!=='string' ||
      textLength(content[0].text)>48000 || value.lines.length>2000) return;
  const prefix='[已脱敏]\n';
  const prefixed=recoverMask && content[0].text.startsWith(prefix);
  let input=original,visible=prefixed?content[0].text.slice(prefix.length):content[0].text;
  if(prefixed && !visible.includes('[REDACTED]'))return;
  // A recorded masked body can be projected only if the current privacy
  // pass reproduces that body exactly. Never return metadata or raw lines.
  if (recoverMask && visible.includes('[REDACTED]')) {
    const rows=visible.split('\n');
    if(rows.length!==value.lines.length+6 || !value.lines.every(l=>typeof l?.text==='string'))return;
    const restored=[...rows.slice(0,3),...value.lines.map(l=>l.number+': '+l.text),...rows.slice(-3)].join('\n');
    if(restored.length>48000 || redact(restored).text!==visible)return;
    input={...original,content:[{type:'text',text:restored}]};
  }
  const packed=await spool.process({toolName:'read',result:input,groupLines:true});
  if (packed.meta.reason!=='line_groups') return;
  const masked=packed.meta.redactions>0;
  if(prefixed && !masked)return;
  if(masked)visible=redact(input.content[0].text).text;
  // Verify each position. Never remove what looks like a marker from the source.
  const rows=packed.result.content[0].text.split('\n');
  if(masked && rows.shift()!=='[已脱敏]')throw Error('mask');
  const source=visible.split('\n');
  let at=3;
  for(let i=0;i<value.lines.length;i++) {
    const n=value.offset+i;
    if(i%8===0) {
      const expectedEnd=i>0 && i+8<value.lines.length ? '' : '-'+Math.min(n+7,value.offset+value.lines.length-1);
      if(rows[at++]!=='[L'+n+expectedEnd+']')throw Error('marker');
    }
    if(n+': '+rows[at++]!==source[i+3])throw Error('source');
  }
  if(at!==rows.length-3 || rows.slice(-3).join('\n')!==source.slice(-3).join('\n'))throw Error('footer');
  return {changed:true,meta:packed.meta,visible:(prefixed?prefix:'')+visible,result:{content:packed.result.content}};
}

export async function replayReads(visit=()=>{}) {
  const home=process.env.DSH_HOME ?? path.join(os.homedir(),'.dsh');
  const totals={sessions:0,reads:0,withMeta:0,matched:0,lines:0,originalChars:0,returnedChars:0};
  for (const file of sessionFiles(home)) {
    totals.sessions++;
    const calls=new Map();
    const rows=sessionLog(file).split(/\r?\n/).filter(Boolean);
    // Stream ordinary logs one record at a time. Inspect a fork as a
    // whole so an earlier nested seed cannot end the exclusion too soon.
    const seeded=rows.length && JSON.parse(rows[0]).isSeeded===true;
    const events=seeded ? ownEvents(rows.map(row=>JSON.parse(row))) : rows;
    for (const row of events) {
      const {type,data,surfaceOp}=seeded?row:JSON.parse(row);
      if (!seeded && type==='session/end-seed' && data?.inherited===true)throw Error('inconsistent session seed');
      if (surfaceOp?.op==='replace') continue;
      if (type==='tool/call') { calls.set(data.callId,data.name); continue; }
      if (type!=='tool/result' || calls.get(data.message?.toolCallId)!=='read') continue;
      totals.reads++;
      const content=data.message.content, value=data.meta;
      if (!Array.isArray(value?.lines) || content?.length!==1 || typeof content[0]?.text!=='string') continue;
      totals.withMeta++;
      const packed=await projectRead({value,content,isError:!!data.message.isError},{recoverMask:true});
      if (!packed) continue;
      totals.matched++;
      totals.lines+=value.lines.length;
      totals.originalChars+=textLength(packed.visible);
      totals.returnedChars+=packed.meta.returnedChars;
      await visit(packed.visible,packed.result.content[0].text);
    }
  }
  return totals;
}
if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  try { console.log(JSON.stringify(await replayReads(),null,2)); }
  catch { console.error('Read replay failed. Check the local session format and directory.'); process.exitCode=1; }
}

// SPDX-License-Identifier: MIT
import { textLength } from './text.js';
// Validate the read envelope once for either projection. Only exact host
// output may retain the structured original-line card around an excerpt.
export function readWindow(original, grouping=false) {
  const v=original.value, block=original.content?.[0], text=block?.text;
  if (original.isError || original.content?.length!==1 || block?.type!=='text' ||
      !v || typeof text!=='string' || typeof v.path!=='string' || /[\n\r<>]/.test(v.path) ||
      !Number.isSafeInteger(v.offset) || v.offset<1 || !Number.isSafeInteger(v.totalLines) ||
      !Array.isArray(v.lines) || v.lines.length<(grouping?16:1) || v.lines.length>2000 ||
      v.totalLines<v.offset+v.lines.length-1 || text.length>(grouping?48000:160000)) return;
  const start='<path>'+v.path+'</path>\n<type>file</type>\n<content>\n';
  if (!text.startsWith(start)) return;
  const m=original.meta;
  const checkMeta=!grouping || Array.isArray(m?.lines);
  if (checkMeta && (m?.path!==v.path || m.offset!==v.offset || m.totalLines!==v.totalLines ||
      !Array.isArray(m.lines) || m.lines.length!==v.lines.length)) return;
  let at=start.length;
  for (let i=0;i<v.lines.length;i++) {
    const line=v.lines[i];
    if (line?.number!==v.offset+i || typeof line.text!=='string' || /[\n\r]|<\/?content>/.test(line.text) ||
        (grouping && /\[L\d+(?:-\d+)?\]/.test(line.text))) return;
    if (checkMeta && (m.lines[i]?.number!==line.number || m.lines[i].text!==line.text)) return;
    const label=line.number+': '+line.text+'\n';
    if (!text.startsWith(label,at)) return;
    at+=label.length;
  }
  const last=v.offset+v.lines.length-1;
  const suffix=last===v.totalLines ? '(End of file - total '+v.totalLines+' lines)' :
    '(Showing lines '+v.offset+'-'+last+' of '+v.totalLines+'. Use offset='+(last+1)+' to continue.)';
  const capped='(Output capped. Showing lines '+v.offset+'-'+last+'. Use offset='+(last+1)+' to continue.)';
  const tail=text.slice(at-1);
  if (tail!=='\n\n'+suffix+'\n</content>' && tail!=='\n\n'+capped+'\n</content>') return;
  return {start,tail,body:text.slice(start.length,at-1),lines:v.lines,last,text};
}

// Keep the exact first and last ranges. An interior marker starts eight
// unedited source lines, including whitespace, blank lines and truncations.
const groupSize=8;
export function groupRead(exec,original,projected,safeText) {
  if (exec.name!=='read' || exec.parent || (exec.rootCallId && exec.rootCallId!==exec.callId)
    || exec.signal?.aborted || projected.changed || projected.meta?.reason!=='small'
    || (projected.meta?.redactions && typeof safeText!=='string')) return;
  const window=readWindow(original,true);
  if (!window) return;
  const {start,tail,lines,last,text}=window, chunks=[];
  // A verified envelope is structural evidence only. After masking, take
  // every single character of every displayed line from the sanitized block.
  // Do not fall back to the original lines if a mask spans labels or fields.
  const masked=!!projected.meta.redactions;
  const source=masked?safeText:text;
  if (!source.startsWith(start) || !source.endsWith(tail)) return;
  const safeLines=masked?source.slice(start.length,-tail.length).split('\n'):null;
  if (masked && (safeLines.length!==lines.length || !source.includes('[REDACTED]'))) return;
  for (let i=0;i<lines.length;i++) {
    const line=lines[i];
    if (i%groupSize===0) {
      const end=i===0 || i+groupSize>=lines.length ? '-'+Math.min(last,line.number+groupSize-1) : '';
      chunks.push('[L'+line.number+end+']');
    }
    if (masked) {
      const label=line.number+': ';
      if (!safeLines[i].startsWith(label)) return;
      chunks.push(safeLines[i].slice(label.length));
    } else chunks.push(line.text);
  }
  // The original presentation card would show meta.lines without masking.
  const shorter=(masked?'[已脱敏]\n':'')+start+chunks.join('\n')+tail;
  if (shorter.length+20>=Math.min(source.length,text.length)) return;
  return {changed:true,result:{...original,content:[{...original.content[0],text:shorter}]},
    meta:{...projected.meta,reason:'line_groups',returnedChars:textLength(shorter)}};
}

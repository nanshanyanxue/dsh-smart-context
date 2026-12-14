// SPDX-License-Identifier: MIT
// DSH logs can use either a UUID or session-UUID. Do not traverse a junction.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {decodeSessionFrames} from '../src/session-codec.js';

export function sessionFiles(home) {
  const dir=path.join(home,'sessions'), files=[];
  if (!fs.lstatSync(dir).isDirectory()) throw Error('session directory');
  for (const project of fs.readdirSync(dir,{withFileTypes:true})) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const root=path.join(dir,project.name);
    for (const s of fs.readdirSync(root,{withFileTypes:true})) {
      if (!s.isDirectory() || s.isSymbolicLink() || !/^(?:session-)?[a-f0-9-]{8,40}$/i.test(s.name)) continue;
      const file=path.join(root,s.name,'session.v4.jsonl.zstd');
      if (fs.existsSync(file)) files.push(file);
    }
  }
  return files;
}

export function sessionLog(file) {
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.size>64*1024*1024)throw Error('session size');
  return new TextDecoder('utf8',{fatal:true}).decode(decodeSessionFrames(fs.readFileSync(file),128*1024*1024));
}

// DSH copies the inherited log into a fork. Accounting owns only the
// events after its final tagged cut. Ordinary resume markers are unrelated.
// Keep the original header and sequence numbers. Lineage uses sessionLog
// directly because new summaries may legitimately refer to inherited text.
export function ownEvents(events) {
  const header=events[0]?.type==='session'?events[0]:undefined;
  const cut=events.findLastIndex(e=>e.type==='session/end-seed' && e.data?.inherited===true);
  if ((header?.isSeeded===true && cut<0) || (header?.isSeeded===false && cut>=0))
    throw Error('inconsistent session seed');
  if (cut<0) return events;
  if (events.some((e,i)=>i>0 && e.type==='session')) throw Error('multiple session headers');
  const own=events.slice(cut+1);
  if(header)own.unshift(header);
  return own;
}

export function selectSession(files,selector) {
  if(typeof selector!=='string' || !/^[a-f0-9]{8,32}$/i.test(selector))throw Error('invalid selector');
  const matches=[],key=selector.toLowerCase();
  for(const file of files) {
    const id=path.basename(path.dirname(file));
    const hash=createHash('sha256').update(id).digest('hex').slice(0,12);
    const uuid=id.toLowerCase().replace(/^session-/,'').replaceAll('-','');
    if(hash===key || uuid.startsWith(key))matches.push({hash,id,file});
  }
  if(matches.length!==1)throw Error('ambiguous or missing');
  return matches[0];
}

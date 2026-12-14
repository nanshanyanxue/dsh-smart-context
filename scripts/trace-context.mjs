// SPDX-License-Identifier: MIT
// Explicit, read-only, single-session lookups. No query in argv, no content
// in stdout, no following junctions, no decompression into the session.
import { join } from 'node:path';
import { homedir } from 'node:os';
import { sessionFiles, sessionLog, selectSession } from './session-input.mjs';
import { traceContext } from '../src/lineage.js';
try {
  const args=process.argv.slice(2);
  let session,seq,query,search=false;
  while(args.length) {
    const k=args.shift();
    if(k==='--session'&&session===undefined)session=args.shift();
    else if(k==='--seq'&&seq===undefined&&/^\d+$/.test(args[0]))seq=Number(args.shift());
    else if(k==='--search'&&!search)search=true;
    else throw Error('bad-option');
  }
  if(!/^[\da-f]{8,32}$/.test(session))throw Error('invalid-session');
  if(search) {
    if(process.stdin.isTTY) throw Error('pipe-required');
    const chunks=[];let bytes=0;
    for await (const chunk of process.stdin) {
      if((bytes+=chunk.length)>1024)throw Error('query-too-long');
      chunks.push(chunk);
    }
    query=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).replace(/\r?\n$/,'');
  }
  const home=process.env.DSH_HOME || join(homedir(),'.dsh');
  const {hash,id,file}=selectSession(sessionFiles(home),session);
  const events=sessionLog(file).split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
  if(events[0]?.type!=='session'||events[0].id!==id||events.slice(1).some(x=>x.type==='session'))throw Error('header');
  console.log(JSON.stringify({session:hash,...traceContext(events,{query,seq})},null,2));
} catch {
  console.error('未能定位。请检查会话短码、来源事件编号及本地日志完整性。用 --session 短码，按需加 --seq 编号或通过管道给 --search 传入单行关键词。');
  process.exitCode=1;
}

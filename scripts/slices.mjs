// SPDX-License-Identifier: MIT
// Invoked explicitly through the user's normal shell. Read stdin only.
import { slices } from '../src/slices.js';
try {
  const queries=process.argv.slice(2), options={};
  while(queries.length){
    const option=queries[0];
    if (option==='--') { queries.shift();break; }
    if (option==='--ranges') options.exactRanges=true;
    else if (/^--radius=\d+$/.test(option)) options.radius=Number(option.slice(9));
    else if (/^--hits=\d+$/.test(option)) options.perQuery=Number(option.slice(7));
    else if (/^--(?:radius|hits|ranges)(?:=|$)/.test(option)) throw Error('options');
    else break;
    queries.shift();
  }
  const chunks=[];
  let bytes=0;
  for await (const chunk of process.stdin) {
    bytes+=chunk.length;
    if (bytes > 8*1024*1024) throw Error('size');
    chunks.push(chunk);
  }
  const text=new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks));
  const result=slices(text,queries,options);
  console.log('UTF-16 [start,end) · query[.hit] · + = more · ! = omitted');
  console.log(result.hits.map(h=>h.query+(h.occurrence?'.'+h.occurrence:'')+'='+
    (h.at === null ? 'missing' : h.at+(h.more?'+':'')+(h.included?'':'!'))).join(' '));
  for (const item of result.excerpts) console.log('['+item.start+','+item.end+')\n'+item.text);
  if (result.omitted) console.log(result.omitted+' requested windows omitted for size or privacy.');
} catch {
  console.error('未返回片段。仅接收 8 MiB 内的非敏感 UTF-8 管道输入和 1–12 项查询。可选 --hits=1至4、--radius=40至2000、--ranges。');
  process.exitCode=1;
}

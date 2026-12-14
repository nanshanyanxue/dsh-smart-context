// SPDX-License-Identifier: MIT
// Optional local text counts. No model request or execution of recorded calls.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { basename, isAbsolute } from 'node:path';
import { statSync } from 'node:fs';
import { replayReads } from './replay-reads.mjs';
import { replayFixedSeries } from './replay-efficiency.mjs';

const flags=process.argv.slice(2);
const localFile=x=>x && isAbsolute(x) && !/^[\\/]{2}/.test(x) && statSync(x).isFile();
const fields=['before','after','reduced','tools','advice','adviceTokens','grouped','groupedDelta'];
let worker, deadline;
try {
  const [binary,tokenizer,mode,...ids]=flags;
  if(!localFile(binary)||!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(basename(binary))||
    !localFile(tokenizer)||!['reads','steps'].includes(mode)||mode==='reads'&&ids.length||
    mode==='steps'&&(!ids.length||ids.some(x=>!/^[a-f0-9]{8,32}$/i.test(x))))throw Error('arguments');
  worker=spawn(binary,['-I','-B',fileURLToPath(new URL('./count-text.py',import.meta.url)),tokenizer],
    {stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false});
  const done=once(worker,'close').catch(()=>[1]);
  let output='',broken=false;
  worker.stdin.on('error',()=>{broken=true;});
  worker.stdout.setEncoding('utf8');
  const ready=new Promise((resolve,reject)=>{
    worker.stdout.on('data',b=>{
      output+=b;
      if(output.length>2048*(1+ids.length)){broken=true;worker.kill();return;}
      if(output.includes('\n'))resolve(/^ready\r?\n/.test(output));
    });
    deadline=setTimeout(()=>reject(Error('startup')),15000);
  });
  // Authenticate the local tokenizer file before opening session history.
  if(!await Promise.race([ready,done.then(()=>false)]))throw Error('counter offline');
  clearTimeout(deadline);
  async function write(item) {
    if(broken || worker.stdin.destroyed)throw Error('counter offline');
    await new Promise((resolve,reject)=>worker.stdin.write(JSON.stringify(item)+'\n',err=>err?reject(err):resolve()));
  }
  let scope;
  if(mode==='reads') {
    scope=await replayReads((before,after)=>write([0,'line_groups',before,after]));
  } else {
    const samples=await replayFixedSeries(ids,(index,{before,after,kind})=>write([index,kind,before,after]),{groupReads:true});
    scope=samples.map(({steps,toolOutputs})=>({steps,toolOutputs}));
  }
  worker.stdin.end();
  if((await done)[0]!==0||broken)throw Error('counter failed');
  const counts=JSON.parse(output.slice(output.indexOf('\n')+1));
  const expected=mode==='reads'?[scope.matched]:scope.map(s=>s.toolOutputs);
  const rows={};
  for(const [i,n] of expected.entries()){
    const row=counts[i] ?? (n===0 ? Object.fromEntries(fields.map(f=>[f,0])) : null);
    if(!row || row.tools!==n || fields.some(k=>!Number.isSafeInteger(row[k]) || k!=='groupedDelta' && row[k]<0))
      throw Error('counter mismatch');
    rows[i]=Object.fromEntries(fields.map(k=>[k,row[k]]));
  }
  console.log(JSON.stringify({mode,scope,rows,unit:'text tokens without framing, fixed tools, no billing inference'},null,2));
} catch {
  clearTimeout(deadline);
  worker?.stdin?.destroy();
  if(worker?.pid && worker.exitCode===null)worker.kill();
  console.error('离线核算未完成。请核对 Python 环境、分词文件版本及本机会话。未输出对话文本。');
  process.exitCode=1;
}

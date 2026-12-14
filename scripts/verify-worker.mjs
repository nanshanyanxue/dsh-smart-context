// Run inside DSH's isolated PluginPackages lifetime, never a real conversation.
import { Worker } from 'node:worker_threads';
import assert from 'node:assert/strict';
export async function verifyWorker() {
  const worker = new Worker(new URL('../vendor/fold-worker.js', import.meta.url), { workerData:{
    entry:new URL('../vendor/dsh-context/lib/index.js',import.meta.url).href,
    bootstrap:import.meta.resolve('@deepseek-ai/dsh-app-boot/worker/profile-resolution-bootstrap'),
  }});
  let timer;
  try {
    const result = await new Promise((resolve,reject) => {
      timer = setTimeout(() => reject(Error('fold timeout')),8000);
      worker.on('error',reject);
      worker.on('exit',code => reject(Error('early exit '+code)));
      worker.on('message', msg => {
        if (msg.kind === 'ack') worker.postMessage({kind:'end'});
        else if (msg.kind === 'done') resolve(msg);
        else reject(Error('unexpected worker response: '+msg.kind));
      });
      worker.postMessage({kind:'begin',config:{}});
      worker.postMessage({kind:'chunk',events:[
        {type:'turn/start',seq:0,time:100,data:{turn:1}},
        {type:'request/context',seq:1,time:101,data:{provider:'fixture',model:'fixture',contextWindow:64000}},
        {type:'turn/end',seq:2,time:102,data:{turn:1,reason:'complete'}},
      ]});
    });
    assert.equal(result.kind,'done');
    return Object.keys(result);
  } finally { clearTimeout(timer); await worker.terminate(); }
}

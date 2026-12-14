// SPDX-License-Identifier: MIT
// A Worker starts without the main thread's module hooks. The parent resolved
// both URLs through DSH. Install its inherited profile resolution first.
import { parentPort, workerData } from 'node:worker_threads';
try {
  await import(workerData.bootstrap);
  const { startFoldWorkerChannel } = await import(workerData.entry);
  startFoldWorkerChannel();
} catch {
  parentPort.postMessage({kind:'failed', message:'smart-context: fold worker initialization failed'});
}

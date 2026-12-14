// SPDX-License-Identifier: MIT
// Reproducible, reversible adapter for the exact upstream distribution.
import { readFileSync,writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const root = new URL('../vendor/dsh-context/',import.meta.url);
const hashes = JSON.parse(readFileSync(new URL('../dsh-context.sha256.json',root),'utf8'));
const sha = value => createHash('sha256').update(value).digest('hex').toUpperCase();
const original = "function fs(){return new T(`\n"+
  "const { pathToFileURL } = require('node:url')\n"+
  "const { parentPort, workerData } = require('node:worker_threads')\n"+
  "import(pathToFileURL(workerData.entry).href)\n"+
  "  .then(module => module.startFoldWorkerChannel())\n"+
  "  .catch(error => parentPort.postMessage({ kind: 'failed', message: String((error && error.message) || error) }))\n"+
  "`,{eval:!0,workerData:{entry:s(new URL(`./index.js`,import.meta.url))}})}";
const updated = '/* Smart Context 0.4: modified worker launch to inherit DSH resolution. */'+
  'function fs(){return new T(new URL("../../fold-worker.js",import.meta.url),{workerData:{'+
  'entry:import.meta.url,bootstrap:import.meta.resolve("@deepseek-ai/dsh-app-boot/worker/profile-resolution-bootstrap")}})}';
const host = new URL('lib/index.js',root);
let patched;
for (const [name,expected] of Object.entries(hashes)) {
  const bytes = readFileSync(new URL(name,root));
  if (name !== 'lib/index.js') { assert.equal(sha(bytes),expected,name); continue; }
  const text = bytes.toString('utf8');
  if (process.argv.includes('--adapt') && sha(bytes) === expected) {
    assert.equal(text.split(original).length,2);
    patched = text.replace(original,updated);
  }
  const current = patched ?? text;
  assert.equal(current.split(updated).length,2,'worker adapter');
  assert.equal(sha(current.replace(updated,original)),expected,'unexpected vendor modification');
}
if (patched) writeFileSync(host,patched);
console.log('Verified '+Object.keys(hashes).length+' inspector files, one reversible worker loader adaptation.');

// SPDX-License-Identifier: MIT
import { zstdDecompressSync } from 'node:zlib';

// DSH appends independently compressed frames. Some Node 24 builds stop
// after the first valid frame. Later releases can consume all at once.
// Advance by actual compressed bytes consumed. A magic-byte search can
// incorrectly split compressed payloads. Decode UTF-8 after joining bytes.
export function decodeSessionFrames(bytes,maxBytes=Infinity) {
  if (!bytes.length) throw new Error('EMPTY_SESSION_STREAM');
  let offset = 0,total=0;
  const chunks = [];
  while (offset < bytes.length) {
    if (total>=maxBytes) throw Error('SESSION_SIZE_LIMIT');
    const options=Number.isFinite(maxBytes) ? {info:true,maxOutputLength:maxBytes-total} : {info:true};
    const { buffer, engine } = zstdDecompressSync(bytes.subarray(offset), options);
    total+=buffer.length;
    if(total>maxBytes)throw Error('SESSION_SIZE_LIMIT');
    const consumed = engine.bytesWritten;
    if (!Number.isSafeInteger(consumed) || consumed <= 0 || consumed > bytes.length-offset) {
      throw new Error('INCOMPLETE_SESSION_STREAM');
    }
    offset += consumed;
    if (offset === bytes.length && !chunks.length) return buffer;
    // Each small frame might otherwise retain an entire zlib output slab.
    chunks.push(Buffer.from(buffer));
  }
  return Buffer.concat(chunks);
}

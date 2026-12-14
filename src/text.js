// SPDX-License-Identifier: MIT
// Count code points without allocating an array of every character.
export function textLength(text) {
  if (!/[\uD800-\uDBFF]/.test(text)) return text.length;
  let n=text.length;
  for (let i=0;i<text.length-1;i++) {
    const u=text.charCodeAt(i);
    if (u<0xD800 || u>0xDBFF) continue;
    const v=text.charCodeAt(i+1);
    if (v>=0xDC00 && v<=0xDFFF) { n--; i++; }
  }
  return n;
}

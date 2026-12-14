import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createSpiller,isDump} from '../src/spill.js';
import {redact} from '../src/redact.js';

const result = text => ({content:[{type:'text',text}]});
const rendered = out => out.result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
const cp = text => Array.from(text).length;
async function fixture(work) {
  const base = process.env.AI_TMP_ROOT || tmpdir();
  const directory = await fs.mkdtemp(path.join(base,'dsh-spill-'));
  try { await work(directory); } finally { await fs.rm(directory,{recursive:true,force:true}); }
}

test('secret literals withheld; token counts, references and identifiers preserved', () => {
  const safe = 'maxTokens=65536; contextTokens=16384; tokenCount: 7; const count = publicConfig.tokenCount; function getContextTokenCountFromConversationMessagesAndToolOutputs() {}';
  assert.equal(redact(safe).text,safe);
  for (const text of ['password=fixture-password-value','{"apiKey":"prefix\\"secret-tail"}', 'Authorization: Bearer fixture-auth-value','{"Cookie":"fixture-cookie-value"}','const accessToken = "fixture-token-value"']) {
    const out = redact(text); assert.ok(out.redactions > 0); assert.equal(out.text.includes('fixture-'),false); assert.equal(out.text.includes('secret-tail'),false);
  }
  const encoded = 'A9b2C8d4E7f6G5h3I1j0K9l8M7n6O5p4Q3r2S1t0U9v8W7x6Y5z4';
  assert.equal(redact(encoded).unsafe,true); assert.equal(redact(encoded).text.includes(encoded),false);
  assert.equal(redact('const digest = "a0b1c2d3e4f567890123456789abcdef0123456789"').unsafe,true);
});

test('small output identity and small sensitive output sanitization', () => fixture(async directory => {
  const spiller = createSpiller({directory});
  const input = result('small benign output 😀');
  const out = await spiller.process({toolName:'read',result:input});
  assert.equal(out.changed,false); assert.equal(out.result,input); assert.equal(out.meta.category,'source');
  const secret = await spiller.process({toolName:'pwsh',result:result('password=fixture-only-value')});
  assert.equal(secret.changed,true); assert.equal(rendered(secret).includes('fixture-only-value'),false); assert.equal(secret.meta.persisted,false);
}));

test('Unicode budget, rich blocks, metadata and safe disk persistence', () => fixture(async directory => {
  const image = {type:'image',url:'test'};
  const input = {...result('😀'.repeat(49000)+'\npassword=fixture-password-value'), isError:true,error:{message:'fixed'},meta:{n:1}};
  input.content.push(image);
  const spiller = createSpiller({directory});
  const out = await spiller.process({sessionId:'../../evil',toolName:'pwsh',result:input});
  assert.equal(out.changed,true); assert.equal(out.result.isError,true); assert.equal(out.result.content[1],image); assert.equal(out.result.meta,input.meta); assert.equal(out.result.error,input.error);
  assert.equal(out.meta.persisted,true); assert.equal(out.meta.originalChars,49032); assert.equal(out.meta.returnedChars,cp(rendered(out))); assert.ok(out.meta.returnedChars<=12000);
  assert.equal((await fs.readFile(out.meta.path,'utf8')).includes('fixture-password-value'),false); assert.equal(rendered(out).includes('fixture-password-value'),false);
  assert.equal(path.dirname(path.dirname(out.meta.path)),directory);
  const second = await spiller.process({sessionId:'other',toolName:'pwsh',result:input});
  assert.notEqual(path.dirname(second.meta.path),path.dirname(out.meta.path));
  const single = await spiller.process({toolName:'pwsh',result:result('😀'.repeat(49000))});
  assert.ok(single.meta.returnedChars>11000); assert.ok(single.meta.returnedChars<=12000); assert.match(rendered(single),/partial text\/line/); assert.equal(rendered(single).includes('\ufffd'),false);
}));

test('source keeps substantially more than 6k; omitted guard recoverable by native read', () => fixture(async directory => {
  const source = Array.from({length:1600},(_,i)=>`export const value${i+1} = ${i+1}; // verified public source`);
  source[800] = 'if (!authorized) throw new Error("guard");';
  const sourcePath = path.join(directory,'source.js'); await fs.writeFile(sourcePath,source.join('\n'));
  const out = await createSpiller({directory}).process({toolName:'read',toolArguments:{path:sourcePath,offset:1,limit:1600},result:result(source.join('\n'))});
  assert.equal(out.meta.category,'source'); assert.ok(out.meta.returnedChars>20000); assert.ok(out.meta.returnedChars<=24000);
  assert.match(rendered(out),/Original source path:/); assert.match(rendered(out),/not original source/);
  const range = /omitted output lines (\d+)-(\d+)/.exec(rendered(out)); assert.ok(range); assert.ok(Number(range[1])<=801 && Number(range[2])>=801);
  assert.equal((await fs.readFile(sourcePath,'utf8')).split('\n').slice(800,801)[0],source[800]);
  const custom = await createSpiller({directory,sourceChars:10000}).process({toolName:'read',result:result(source.join('\n'))}); assert.ok(custom.meta.returnedChars<=10000);
}));

test('search distributes across files retaining original line labels and context', () => fixture(async directory => {
  const text = ['first.js','middle.js','last.js'].flatMap(file=>Array.from({length:500},(_,i)=>`${file}${i%2?'-':':'}${i+1}${i%2?'-':':'}const publicValue = ${i+1}; context surrounding match`)).join('\n');
  const out = await createSpiller({directory}).process({toolName:'rg',result:result(text)});
  assert.equal(out.meta.category,'search'); assert.ok(out.meta.returnedChars>18000); assert.ok(out.meta.returnedChars<=24000);
  for (const file of ['first.js','middle.js','last.js']) assert.ok(rendered(out).includes(`${file}:1:`));
  assert.match(rendered(out),/Search entries retain original file\/line labels/);
  const fallback = await createSpiller({directory}).process({toolName:'grep',result:result('unstructured '.repeat(5000))});
  assert.match(rendered(fallback),/partial text\/line/); assert.doesNotMatch(rendered(fallback),/Search entries retain/);
  const shell = await createSpiller({directory}).process({toolName:'pwsh',toolArguments:{command:'rg query code'},result:result(text)}); assert.equal(shell.meta.category,'log'); assert.ok(shell.meta.returnedChars<=12000);
}));

test('structured dumps withheld; ordinary role/user source kept', () => fixture(async directory => {
  const spiller = createSpiller({directory});
  const dump = await spiller.process({toolName:'read',result:result(JSON.stringify({messages:[{role:'assistant',content:'fixture-private'}]}))});
  assert.equal(dump.meta.reason,'sensitive_dump'); assert.equal(dump.meta.persisted,false); assert.equal(rendered(dump).includes('fixture-private'),false);
  const code = 'const role = "user"; const schema = {"role":"assistant"};\n'.repeat(700);
  const normal = await spiller.process({toolName:'read',result:result(code)}); assert.equal(normal.meta.persisted,true); assert.notEqual(normal.meta.reason,'sensitive_dump');
  const ambiguous = await spiller.process({toolName:'read',result:result('const publicValue = 1;\n'.repeat(2000)+'\n"A9b2C8d4E7f6G5h3I1j0K9l8M7n6O5p4Q3r2S1t0U9v8W7x6Y5z4"')});
  assert.equal(ambiguous.meta.reason,'ambiguous_secret'); assert.equal(ambiguous.meta.path,undefined); assert.equal(ambiguous.meta.persisted,false); assert.equal(rendered(ambiguous).includes('A9b2C8d4'),false);
}));

test('multiple blocks preserve types; unsafe source paths never enter notices', () => fixture(async directory => {
  const image = {type:'image',data:'fixture'};
  const input = {content:[...Array.from({length:30},()=>({type:'text',text:'public log line\n'.repeat(100),custom:1})),image],isError:false};
  const out = await createSpiller({directory}).process({toolName:'read',toolArguments:{path:'C:/bad\npassword=fixture-path-value'},result:input});
  assert.equal(out.result.content.length,input.content.length); assert.equal(out.result.content.at(-1),image); assert.equal(out.result.content[0].custom,1); assert.ok(out.meta.returnedChars<=24000);
  assert.equal(rendered(out).split(out.meta.path).length-1,1); assert.equal(rendered(out).includes('fixture-path-value'),false);
}));

test('write failures and unsafe directories return sanitized text; O_EXCL ownership and cancellation', () => fixture(async directory => {
  const input = result('line of public text\n'.repeat(3000)+'password=fixture-failure-value');
  let unlinks=0, logs=[];
  const failed = await createSpiller({directory,logger:event=>logs.push(event),fs:{...fs,open:async()=>{throw Error('fixture-private-error');},unlink:async()=>{unlinks++;}}}).process({toolName:'pwsh',result:input});
  assert.equal(failed.meta.reason,'spill_failed'); assert.equal(failed.meta.persisted,false); assert.equal(rendered(failed).includes('fixture-failure-value'),false); assert.equal(unlinks,0); assert.equal(JSON.stringify(logs).includes('fixture-'),false);
  const blocker = path.join(directory,'not-a-directory'); await fs.writeFile(blocker,'user fixture');
  const unsafe = await createSpiller({directory:blocker}).process({toolName:'pwsh',result:input}); assert.equal(unsafe.meta.reason,'spill_failed'); assert.equal(await fs.readFile(blocker,'utf8'),'user fixture');
  const cancelled = await createSpiller({directory}).process({toolName:'pwsh',result:input,signal:AbortSignal.abort()}); assert.equal(rendered(cancelled).includes('fixture-failure-value'),false); assert.equal(cancelled.changed,true); assert.equal(cancelled.meta.reason,'aborted');
  const aborter = new AbortController();
  let cleaned=0;
  const cancelledWrite = await createSpiller({directory,fs:{...fs,open:async(...args)=>{const handle=await fs.open(...args); return {writeFile:async(...values)=>{await handle.writeFile(...values); aborter.abort();},close:()=>handle.close()};},unlink:async p=>{cleaned++; await fs.unlink(p);}}}).process({toolName:'pwsh',result:input,signal:aborter.signal});
  assert.equal(cancelledWrite.meta.reason,'aborted'); assert.equal(cleaned,1);
  const link = path.join(directory,'linked'); await fs.symlink(directory,link,'junction');
  const linked = await createSpiller({directory:link}).process({toolName:'pwsh',result:input}); assert.equal(linked.meta.reason,'spill_failed'); assert.equal(linked.meta.persisted,false);
}));

test('exact credential numeric, boolean, null and dotted literals are always withheld', () => fixture(async directory => {
  const spiller = createSpiller({directory});
  for (const literal of ['123456','false','null','a.b','"123456"',"'fixture-secret-value'"]) {
    const out = await spiller.process({toolName:'read',result:result(`password=${literal}`)});
    assert.equal(rendered(out).includes(literal),false); assert.equal(out.meta.redactions,1); assert.equal(out.meta.persisted,false);
  }
  const lower = 'qwertyuiopasdfghjklzxcvbnmmnbvcxzlkjhgfdsapoiuytrewq';
  const out = await spiller.process({toolName:'read',result:result('public source line\n'.repeat(2000)+`\n"${lower}"`)});
  assert.equal(out.meta.persisted,false); assert.equal(out.meta.reason,'ambiguous_secret'); assert.equal(rendered(out).includes(lower),false);
}));

test('secrets and PEM crossing text blocks withheld without persisting; rich metadata preserved', () => fixture(async directory => {
  const image = {type:'image',data:'public'};
  for (const blocks of [['password=','fixture-crossblock-value'], ['password=123','456'], ['Authorization: Bearer ','fixture-crossblock-value'], ['-----BEGIN PRIVATE KEY-----\n','fixture-crossblock-value','\n-----END PRIVATE KEY-----']]) {
    const input = {isError:true,metadata:{n:1},content:[...blocks.map(text=>({type:'text',text})),image]};
    const out = await createSpiller({directory}).process({toolName:'read',result:input});
    assert.equal(out.meta.reason,'cross_block_sensitive'); assert.equal(out.meta.persisted,false); assert.equal(rendered(out).includes('fixture-crossblock-value'),false); assert.equal(rendered(out).includes('456'),false); assert.equal(out.result.content.at(-1),image); assert.equal(out.result.metadata,input.metadata);
  }
  assert.equal((await fs.readdir(directory)).length,0);
}));

test('nested and native-read/grep numbered conversation dumps are withheld', () => fixture(async directory => {
  const dump = JSON.stringify({data:{messages:[{role:'user',content:'fixture-nested-private'}]}});
  const pretty = JSON.stringify(JSON.parse(dump),null,2).split('\n').map((line,i)=>`${i+1}: ${line}`).join('\n');
  for (const value of [dump, `1: ${dump}`, `source.json:12:${dump}`, `<path>source.json</path>\n<type>file</type>\n<content>\n${pretty}\n(End of file - total 12 lines)\n</content>`]) {
    const out = await createSpiller({directory}).process({toolName:'read',result:result(value)});
    assert.equal(out.meta.reason,'sensitive_dump'); assert.equal(rendered(out).includes('fixture-nested-private'),false); assert.equal(out.meta.persisted,false);
  }
  assert.equal((await fs.readdir(directory)).length,0);
}));

test('all asynchronous cancellation points return stable safe text preserving nontext and metadata', () => fixture(async directory => {
  const image = {type:'image',data:'public'};
  const input = {...result('public line\n'.repeat(3000)+'\npassword=fixture-cancel-private'),metadata:{n:2}};
  input.content.push(image);
  for (const phase of ['initial','directory','open','write']) {
    const controller = new AbortController();
    if (phase==='initial') controller.abort();
    const adapter = {...fs,
      lstat:async p=>{const value=await fs.lstat(p); if (phase==='directory' && p===directory) controller.abort(); return value;},
      open:async(...args)=>{if (phase==='open') {controller.abort(); throw Error('private');} const handle=await fs.open(...args); return {writeFile:async(...values)=>{await handle.writeFile(...values); if(phase==='write') controller.abort();},close:()=>handle.close()};}
    };
    const out = await createSpiller({directory,fs:adapter}).process({toolName:'read',result:input,signal:controller.signal});
    assert.equal(out.meta.reason,'aborted'); assert.equal(out.changed,true); assert.equal(out.meta.persisted,false); assert.equal(rendered(out).includes('fixture-cancel-private'),false); assert.equal(out.result.content.at(-1),image); assert.equal(out.result.metadata,input.metadata);
  }
  for (const name of await fs.readdir(directory)) assert.equal((await fs.readdir(path.join(directory,name))).length,0);
}));

test('minimum budget with long paths includes complete paths or omits them; notice stays within budget', () => fixture(async directory => {
  const longDirectory = path.join(directory,...Array.from({length:4},(_,i)=>`segment${i}`+'x'.repeat(70)));
  const sourcePath = 'C:/'+ 's'.repeat(490)+'.js';
  const out = await createSpiller({directory:longDirectory,sourceChars:1024}).process({toolName:'read',toolArguments:{file_path:sourcePath,offset:9,limit:2000},result:result('public source line\n'.repeat(3000)+'\npassword=fixture-budget-private')});
  assert.ok(out.meta.returnedChars<=1024); assert.equal(cp(rendered(out)),out.meta.returnedChars); assert.equal(rendered(out).includes('fixture-budget-private'),false); assert.equal((await fs.readFile(out.meta.path,'utf8')).includes('fixture-budget-private'),false);
  if(rendered(out).includes('Original source path:')) assert.equal(rendered(out).includes(sourcePath),true);
  if(rendered(out).includes('Redacted full tool text (not original source):')) assert.equal(rendered(out).includes(out.meta.path),true);
  for (const separator of ['\u0085','\u2028','\u2029']) {
    const unsafe = await createSpiller({directory,sourceChars:1024}).process({toolName:'read',toolArguments:{file_path:`C:/unsafe${separator}fixture-path-private`},result:result('public line\n'.repeat(300))});
    assert.equal(rendered(unsafe).includes('fixture-path-private'),false); assert.ok(unsafe.meta.returnedChars<=1024);
  }
}));

test('sanitization expansion of short inputs still obeys the complete returned budget', () => fixture(async directory => {
  const input = 'password=1 '.repeat(90);
  assert.ok(cp(input)<1024);
  const out = await createSpiller({directory,sourceChars:1024}).process({toolName:'read',result:result(input)});
  assert.ok(out.meta.returnedChars<=1024); assert.equal(cp(rendered(out)),out.meta.returnedChars); assert.equal(rendered(out).includes('password=1'),false);
  assert.equal((await fs.readFile(out.meta.path,'utf8')).includes('password=1'),false);
}));

test('native grep formatter preserves file groups and Line labels within 24k', () => fixture(async directory => {
  const files = ['src/first.js','src/middle.js','src/last.js'];
  const groups = files.map(file=>file+'\n'+Array.from({length:500},(_,i)=>`Line ${i+1}: const publicValue = ${i+1}; surrounding match context`).join('\n'));
  const text = 'Found 1500 matches\n\n'+groups.join('\n\n');
  const out = await createSpiller({directory}).process({toolName:'grep',result:result(text)});
  assert.equal(out.meta.category,'search'); assert.ok(out.meta.returnedChars>18000); assert.ok(out.meta.returnedChars<=24000);
  for (const file of files) assert.equal(rendered(out).includes(file+'\nLine 1:'),true);
  assert.match(rendered(out),/Search entries retain original file\/line labels/);
  const cap = await createSpiller({directory}).process({toolName:'grep',result:result(text.replace('Found 1500 matches','Found 1500 of 2000 matches')+'\n\n(The complete result could not be saved; narrow pattern, path, or include to see more.)')});
  assert.ok(cap.meta.returnedChars<=24000); for (const file of files) assert.equal(rendered(cap).includes(file+'\nLine 1:'),true);
  const singular = await createSpiller({directory}).process({toolName:'grep',result:result('Found 1 match\n\nsrc/single.js\nLine 9: '+'public source text '.repeat(2000))});
  assert.ok(singular.meta.returnedChars<=24000); assert.equal(rendered(singular).includes('Found 1 match\n\nsrc/single.js\nLine 9:'),true);
  assert.match(rendered(singular),/partial text\/line/);
}));

test('native grep, rg contexts and numbered nested dump fixtures do not leak or persist', () => fixture(async directory => {
  const dump = JSON.stringify({data:{messages:[{role:'user',content:'fixture-grep-private'}]}});
  const pretty = JSON.stringify(JSON.parse(dump),null,2).split('\n').map((line,i)=>`Line ${i+1}: ${line}`).join('\n');
  for (const text of [`src.js-12-${dump}`,`Found 1 match\n\nsrc.js\nLine 12: ${dump}`,`Found 10 matches\n\nsrc.json\n${pretty}`]) {
    const out = await createSpiller({directory}).process({toolName:'grep',result:result(text)});
    assert.equal(out.meta.reason,'sensitive_dump'); assert.equal(rendered(out).includes('fixture-grep-private'),false); assert.equal(out.meta.persisted,false);
  }
  assert.equal((await fs.readdir(directory)).length,0);
}));

test('unrecoverable output stays available after sanitization; long-line copies can be read by character',()=>fixture(async directory=>{
  const log='left '.repeat(2400)+'MIDDLE_SENTINEL'+' right'.repeat(2000)+'\npassword=PRIVATE_VALUE';
  const fail=createSpiller({directory,fs:{lstat:async()=>{throw Error('read only');}}});
  const r=await fail.process({toolName:'pwsh',result:result(log),pressure:.95});
  assert.equal(r.meta.reason,'spill_failed');assert.equal(r.meta.persisted,false);
  assert.equal(rendered(r),redact(log).text);
  const full=await createSpiller({directory}).process({toolName:'pwsh',result:result(log)});
  assert.ok(rendered(full).includes(full.meta.path));
  assert.match(rendered(full),/UTF-16/);
  const raw=await fs.readFile(full.meta.path,'utf8');
  assert.equal(raw,redact(log).text);assert.equal(raw.slice(12000,12015),'MIDDLE_SENTINEL');
  const {slices}=await import('../src/slices.js');
  assert.ok(slices(raw,['@12000']).excerpts[0].text.includes('MIDDLE_SENTINEL'));
}));
test('structural screening handles escaped keys, line wrappers and plain vault headings',()=>{
  for(const text of ['{"\\u0072ole":"tool","parts":[]}', '2: {"credential\\u005fstore":[]}',
    'excerpts\n credential vault: test','{"outer":{"PaSsWoRdS":{}}}',
    '<path>a</path>\n<type>file</type>\n<content>\n1: {\n2: "credential_store":[]\n3: }\n\n(Output capped. Showing lines 1-3. Use offset=4 to continue.)\n</content>',
    '1: {\n2: "role"\n3: : "user", "content": []\n4: }'])
    assert.equal(isDump(text),true);
  assert.equal(isDump('function example() { return "source"; }'),false);
});

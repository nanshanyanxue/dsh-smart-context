// SPDX-License-Identifier: MIT
// Read-only plan for the DSH desktop profile. Preserve all unrelated
// importer entries, packages and snapshots; decline unknown lock layouts.
import { readFileSync } from 'node:fs';
import { join,relative,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const posix=s=>s.replaceAll('\\','/');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex').toUpperCase();
const text=b=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b);
const smart={name:'dsh-smart-context',retire:['dsh-context','dsh-wire-telemetry','billion-context']};
export function planProfile({manifest,lock,profile,root},target=smart) {
  const {name,retire}=target;
  const names=[name,...retire];
  if(!names.every(n=>/^[a-z][a-z0-9-]*$/.test(n)) || new Set(names).size!==names.length) throw Error('Unexpected names');
  const dependency='link:'+posix(resolve(root)), version='link:'+posix(relative(profile,root));
  if ([dependency,version].some(v=>/[\r\n\t#]|:\s| $/.test(v)))throw Error('Unsupported link path');
  const pkg=JSON.parse(manifest.replace(/^\uFEFF/,''));
  const prior=pkg?.dsh?.profile?.bundles;
  if(!pkg?.dependencies || typeof pkg.dependencies!=='object'||Array.isArray(pkg.dependencies)||
    !Array.isArray(prior)||!prior.every(x=>typeof x==='string'))throw Error('Invalid profile');
  if (pkg.dependencies[name] && pkg.dependencies[name]!==dependency)
    throw Error('A different package is already installed under this name');
  const before=JSON.stringify(pkg);
  for(const key of retire) delete pkg.dependencies[key];
  pkg.dependencies[name]=dependency;
  const bundles=prior.filter(x=>!retire.includes(x.split('/')[0])&&x.split('/')[0]!==name);
  const index=prior.indexOf(name);
  const at=index<0 ? bundles.length : prior.slice(0,index).filter(x=>!names.includes(x.split('/')[0])).length;
  bundles.splice(at,0,name);
  pkg.dsh.profile.bundles=bundles;
  const eol=manifest.includes('\r\n')?'\r\n':'\n';
  if (JSON.stringify(pkg)!==before) manifest=(manifest.startsWith('\uFEFF')?'\uFEFF':'')+
    (JSON.stringify(pkg,null,2)+'\n').replaceAll('\n',eol);

  const nl=/\r?\n/.exec(lock)?.[0]??'\n',lines=lock.split(/\r?\n/);
  const unique=literal=>{
    const idx=lines.indexOf(literal);
    if(idx<0||idx!==lines.lastIndexOf(literal))throw Error('Unsupported importer layout');
    return idx;
  };
  if (!/^\uFEFF?lockfileVersion:\s*['"]?9\.0['"]?\s*(?:\r?\n|$)/.test(lock) || lines.some(l=>l.includes('\r')))
    throw Error('Expected pnpm lockfile v9');
  const imp=unique('importers:'), here=unique('  .:'), first=lines.indexOf('    dependencies:',here+1);
  if(imp>=here || first!==here+1)throw Error('Unsupported importer layout');
  let last=first+1;
  while(last<lines.length && (/^      /.test(lines[last])||!lines[last].trim())) last++;
  if(lines[last]?.startsWith(' '))throw Error('Only one desktop importer is supported');
  const entries=lines.slice(first+1,last),kept=[],seen=new Set();
  let offset;
  const selected=new RegExp('^      [\\x27"]?('+names.join('|')+')[\\x27"]?:\\s*$');
  for(let i=0;i<entries.length;i++) {
    const line=entries[i],key=selected.exec(line)?.[1];
    if(!key) {
      if (names.some(n=>line.trim().startsWith(n+':')||line.trim().startsWith("'"+n+"':")||line.trim().startsWith('"'+n+'":')))
        throw Error('Unsupported package reference');
      kept.push(line);continue;
    }
    if(seen.has(key)|| !/^        specifier: .+/.test(entries[i+1]) ||
      !/^        version: .+/.test(entries[i+2]) || /^        \S/.test(entries[i+3]??'')) throw Error('Ambiguous lock entry');
    seen.add(key);
    if(key===name) {
      if(entries[i+1]!=='        specifier: '+dependency||entries[i+2]!=='        version: '+version)
        throw Error('Link target in lock file conflicts with chosen source');
    }
    i+=2;
  }
  // pnpm writes importer entries in package-name order. Reinsert just
  // this key in that order, leaving unrelated entries in their original order.
  offset=kept.findIndex(line=>{
    const found=/^      ['"]?([^ '"\t]+?)['"]?:$/.exec(line);
    return found && found[1]>name;
  });
  if(offset<0) { offset=kept.length; while(offset && !kept[offset-1].trim())offset--; }
  kept.splice(offset,0,'      '+name+':','        specifier: '+dependency,'        version: '+version);
  const tail=lines.slice(last);
  // Only remove the retired package's own records when no remaining
  // dependency (including transitive dependencies) points to it.
  const removable=retire.filter(n=>!tail.some(line=>line.includes(n)&&!line.startsWith('  '+n+'@')&&
    !line.trimStart().startsWith('resolution: {directory: ')));
  const rest=[];
  for(let i=0;i<tail.length;i++) {
    if(!removable.some(n=>tail[i].startsWith('  '+n+'@'))) {rest.push(tail[i]);continue;}
    while(i+1<tail.length && /^    /.test(tail[i+1]))i++;
    if(i+2<tail.length && !tail[i+1]) i++;
  }
  lock=[...lines.slice(0,first+1),...kept,...rest].join(nl);
  return {manifest,lock};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const [profile,root,packageHash,lockHash]=process.argv.slice(2);
    const read=(name,expected)=>{
      const bytes=readFileSync(join(profile,name));
      if(hash(bytes)!==expected) throw Error('Profile changed before planning');
      return text(bytes);
    };
    const output=planProfile({profile,root,manifest:read('package.json',packageHash),lock:read('pnpm-lock.yaml',lockHash)});
    const encode=s=>Buffer.from(s,'utf8').toString('base64');
    console.log(JSON.stringify({package:encode(output.manifest),lock:encode(output.lock)}));
  } catch (error) { console.error('Cannot prepare profile. '+(error instanceof SyntaxError?'Malformed data':error.message));process.exitCode=1; }
}

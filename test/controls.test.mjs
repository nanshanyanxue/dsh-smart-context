// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Execute the registered client against a tiny hook harness. A refused
// settings mutation resolves to false, a transport failure rejects.
function controlPanel(form) {
  let client,Page,slot=0;
  const state=['tools'];
  const React={
    createElement:(type,props,...children)=>typeof type==='function'?type(props):{type,props,children},
    useState(value){const i=slot++;return [state[i]??=value,v=>state[i]=v];},
    useRef(value){const i=slot++;return state[i]??={current:value};},
    useCallback:fn=>fn,useSyncExternalStore:(_subscribe,get)=>get(),
  };
  const window={__ModuleLoader__:{load:spec=>{client=spec.factory(name=>{assert.equal(name,'react');return React;});}}};
  runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),{window});
  client.apply({slots:{inject(name,fn){if(name==='plugins.bundle.config')fn();},register(_spec,component){Page=component;}}});
  return ()=>{
    slot=0;
    const page=Page({smartForm:form}),nodes=[];
    function collect(node){
      if(!node?.type)return;
      nodes.push(node);
      for(const item of node.children)collect(item);
    }
    collect(page);
    return {switches:nodes.filter(x=>x.props?.role==='switch'),status:nodes.find(x=>x.props?.role==='status')?.children[0]};
  };
}
test('controls distinguish unavailable, pending and read-only settings without showing guessed switches',()=>{
  const snapshot={status:'loading',writable:false},render=controlPanel({getSnapshot:()=>snapshot});
  assert.equal(render().switches.length,0);assert.match(render().status,/加载/);
  snapshot.status='unavailable';assert.equal(render().switches.length,0);assert.match(render().status,/不可用/);
  Object.assign(snapshot,{status:'ready',value:{smartTrim:false}});
  const {switches,status}=render();
  assert.equal(switches.length,8);assert.ok(switches.every(x=>x.props.disabled));
  assert.equal(switches[1].props['aria-checked'],false);assert.match(status,/只读/);
});
test('controls show refused and rejected writes, read back the authoritative value and allow a retry',async()=>{
  let attempts=0;
  const snapshot={status:'ready',writable:true,value:{smartOptimize:true,smartFocusSearch:false}};
  const render=controlPanel({getSnapshot:()=>snapshot,async set(k,v){
    attempts++;
    if(attempts===1)return false;
    if(attempts===2)throw Error('PRIVATE_TRANSPORT');
    snapshot.value[k]=v;return true;
  }});
  const click=()=>render().switches[0].props.onClick();
  const first=click();assert.ok(render().switches.every(x=>x.props.disabled));await first;
  assert.equal(render().switches[0].props['aria-checked'],true);
  assert.match(render().status,/未保存/);
  await click();assert.match(render().status,/无法确认|保存失败/);assert.doesNotMatch(render().status,/PRIVATE/);
  await click();assert.match(render().status,/自动保存/);
  assert.ok(render().switches.every(x=>!x.props['aria-checked']));
  await click();assert.equal(render().switches[0].props['aria-checked'],true);
  assert.equal(render().switches[4].props['aria-checked'],false);
});
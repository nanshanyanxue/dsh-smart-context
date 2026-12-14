// SPDX-License-Identifier: MIT
// One mapping for Cordis volatile fields, the scheduler and the status API.
// Keep the three pre-0.5 keys intact. A master toggle never rewrites a child.
export const fields=Object.freeze({
  enabled:'smartOptimize',trim:'smartTrim',adaptive:'smartAdaptive',lineGroups:'smartLineGroups',
  focusSearch:'smartFocusSearch',transitions:'smartTransitions',jobs:'smartJobs',advice:'smartAdvice',
});
export const modules=Object.freeze(Object.keys(fields));
const read=value=>(typeof value?.get==='function' ? value.get() : value);
export function liveOptions(config={}) {
  const options={};
  for (const [key,field] of Object.entries(fields)) {
    Object.defineProperty(options,key,{enumerable:true,get(){
      return (read(config[field]) ?? config.efficiency?.[key]) !== false;
    }});
  }
  return options;
}
export function preferences(source={}) {
  return Object.fromEntries(modules.map(key=>[key,source[key]!==false]));
}
export function effectivePolicy(source) {
  const prefs=preferences(source);
  if (!prefs.enabled) for (const key of modules) prefs[key]=false;
  if (!prefs.trim) prefs.adaptive=false;
  return prefs;
}

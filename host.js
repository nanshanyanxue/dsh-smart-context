// SPDX-License-Identifier: MIT
// Shared lifecycle and stable settings namespace. No filesystem URL in a
// config override; no second top-level bundle or independent activation.
import z from '@deepseek-ai/schemastery';
import * as inspector from './vendor/dsh-context/lib/index.js';
import { apply as startEngine, version } from './index.js';
import { fields, liveOptions } from './src/settings.js';
export { version };
export const name = 'dsh-smart-context';
export const inject = inspector.inject;
export const Config = z.object({
  ...inspector.Config.dict,
  ...Object.fromEntries(Object.values(fields).map(key=>[key,z.boolean().default(true).volatile()])),
});
export function apply(ctx,config={}) {
  inspector.apply(ctx,config);
  startEngine(ctx,{...config,efficiency:liveOptions(config)});
}

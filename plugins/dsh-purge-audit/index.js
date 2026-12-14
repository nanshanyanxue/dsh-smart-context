// SPDX-License-Identifier: MIT
import { createController } from './src/controller.js';
import { path, controlRoute } from './src/http.js';

export const name = 'purge-audit';
export const version = '2.0.0';
export function apply(ctx) {
  ctx.inject(['webServer','sessions'], scope => {
    const controller = createController(scope, scope.sessions);
    scope.effect(() => {
      const off = scope.webServer.register({ kind:'exact', path, handler:controlRoute(controller) });
      return () => {
        controller.dispose();
        return off();
      };
    }, 'purge-audit.control');
  });
}

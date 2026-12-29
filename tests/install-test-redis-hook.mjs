// Resolve hook for src/app/api/install/test-redis/route.test.ts.
//
// Same as tests/install-create-admin-hook.mjs ('next/server' mapped to the
// real module, 'pg' stubbed with a recording stand-in, '@/...' aliases
// resolved), plus one addition: 'net' is stubbed with a recording stand-in,
// because the route under test opens a raw TCP socket. Every Socket the
// route constructs is recorded, and every connect(port, host) call is pushed
// onto globalThis.__netConnects when the test sets one, so a test can assert
// which address the route dialled. The stubbed socket fires 'connect'
// asynchronously, so the route's promise resolves without a real server.
import { resolve as installResolve } from './install-create-admin-hook.mjs';

// Test-only stand-in for the 'net' module.
const NET_STUB =
  'class Socket {' +
  '  constructor() {' +
  '    this.listeners = {};' +
  '    this.destroyed = false;' +
  '    if (globalThis.__netSockets) globalThis.__netSockets.push(this);' +
  '  }' +
  '  on(event, handler) {' +
  '    if (!this.listeners[event]) this.listeners[event] = [];' +
  '    this.listeners[event].push(handler);' +
  '    return this;' +
  '  }' +
  '  setTimeout(ms) { this.timeoutMs = ms; return this; }' +
  '  destroy() { this.destroyed = true; }' +
  '  connect(port, host) {' +
  '    if (!globalThis.__netConnects) globalThis.__netConnects = [];' +
  '    globalThis.__netConnects.push({ port, host });' +
  '    setTimeout(() => {' +
  '      (this.listeners.connect || []).forEach((handler) => handler());' +
  '    }, 0);' +
  '  }' +
  '}' +
  'export default { Socket };';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'net') {
    return {
      url: 'data:text/javascript,' + encodeURIComponent(NET_STUB),
      shortCircuit: true,
    };
  }
  return installResolve(specifier, context, nextResolve);
}

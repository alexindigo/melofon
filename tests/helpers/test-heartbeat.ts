import { acquireHeartbeat } from '../../src/heartbeat.ts';

function holdTestHeartbeat() {
  const lease = acquireHeartbeat();
  globalThis.addEventListener('unload', lease[Symbol.dispose], { once: true });
}

holdTestHeartbeat();

import { acquireHeartbeat } from '../../src/heartbeat.ts';
import { createLogger, installLogger } from '../../src/logging.ts';

function holdTestHeartbeat() {
  const lease = acquireHeartbeat();
  globalThis.addEventListener('unload', lease[Symbol.dispose], { once: true });
}

holdTestHeartbeat();

/** The runner shows what a test prints below its name, but only what goes
 * through Deno. The real outputs are tested in processes of their own. */
const printed = (stream: 'stdout' | 'stderr') => (line: string) => {
  const bytes = new TextEncoder().encode(line);
  for (let at = 0; at < bytes.length;) {
    at += Deno[stream].writeSync(bytes.subarray(at));
  }
};
installLogger(
  createLogger({
    sinks: { stdout: printed('stdout'), stderr: printed('stderr') },
  }),
);

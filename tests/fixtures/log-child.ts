// Uses the real logger and its real outputs. The parent decides what is read.
import { appLogger } from '../../src/logging.ts';

const log = appLogger();
const mode = Deno.args[0];
let next = 0;
const some = (count: number) => {
  for (let i = 0; i < count; i++) {
    log.event('fixture_info', { payload: `${next++}` });
  }
};
if (mode === 'serve') {
  const server = Deno.serve({
    hostname: '127.0.0.1',
    port: 0,
    onListen: ({ port }) => log.event('fixture_error', { payload: port }),
  }, async (request) => {
    if (new URL(request.url).pathname === '/stop') {
      await log.flush();
      Deno.exit(0);
    }
    some(500);
    return new Response('answered');
  });
  await server.finished;
} else if (mode === 'file') {
  some(500);
  await log.flush();
  Deno.exit(0);
} else {
  some(mode.startsWith('stuck') ? 3000 : 10);
  log.event('fixture_error', { payload: 'reason' });
  if (mode === 'stuck-flush') await log.flush();
  if (mode.endsWith('throw')) throw new Error('uncaught');
  if (mode === 'kill') Deno.kill(Deno.pid, 'SIGKILL');
  if (mode !== 'natural') Deno.exit(7);
}

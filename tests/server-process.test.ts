import { assert, assertRejects } from '@std/assert';
import { abortable } from '../src/net-address.ts';
import { serverProcess } from './helpers/server-process.ts';
import { withinRunningTime } from './helpers/http.ts';
import { eventually } from './helpers/lookup.ts';

for (const health of ['absent', 'held'] as const) {
  Deno.test(`server startup reports output and reaps a child with ${health} health`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'startup-guard-' });
    const Original = Deno.Command;
    Deno.Command = class extends Original {
      constructor(command: string | URL, options?: Deno.CommandOptions) {
        super(command, {
          ...options,
          args: [
            'eval',
            `
            console.log('startup output');
            console.error('startup diagnostic');
            ${
              health === 'held'
                ? `Deno.serve({ hostname: '0.0.0.0',
                port: Number(Deno.env.get('MELOFON_LISTEN').split(':').at(-1)),
                onListen() {} }, () => new Promise(() => {}));`
                : 'setInterval(() => {}, 1000);'
            }
            await Deno.writeTextFile(${
              JSON.stringify(`${dir}/ready`)
            }, 'ready');
           `,
          ],
        });
      }
    };
    let server: ReturnType<typeof serverProcess>;
    try {
      server = serverProcess(dir);
    } finally {
      Deno.Command = Original;
    }
    let pending: Promise<void> | undefined;
    try {
      await eventually(async () => {
        try {
          await Deno.stat(`${dir}/ready`);
          return true;
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) return false;
          throw error;
        }
      });
      pending = server.signIn(100);
      const error = await assertRejects(
        () => withinRunningTime(2000, (signal) => abortable(pending!, signal)),
        Error,
        'server startup failed',
      );
      assert(error.message.includes('startup output'));
      assert(error.message.includes('startup diagnostic'));
      assert(!await server.healthy());
    } finally {
      await server.kill();
      await pending?.catch(() => {});
      await Deno.remove(dir, { recursive: true });
    }
  });
}

import { assert, assertEquals } from '@std/assert';
import { abortable } from '../../src/net-address.ts';
import { apiFixture } from './api.ts';
import { hangGuard, withinRunningTime } from './http.ts';
import { reservePorts } from './ports.ts';

const guardMs = 20_000;

/** The parent must own the deadline: the failing server starves its timers too. */
export function closingWait<T>(work: Promise<T>): Promise<T> {
  return withinRunningTime(guardMs, (signal) => abortable(work, signal));
}

export interface ClosingFacts {
  validations: number;
  waiting: number;
  subscriptions: number;
  endings: number;
  nativeCloses: number;
  deliveredCloses: number;
  mainStopped: boolean;
}

/** Real transport in another process, so a red regression always ends itself. */
export async function closingEventsProcess() {
  const root = await Deno.makeTempDir({ prefix: 'melofon-events-closing-' });
  using ports = reservePorts(1);
  const [controlPort] = ports.ports;
  ports.release();
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--frozen',
      '--cached-only',
      '--allow-all',
      new URL('./events-closing-server.ts', import.meta.url).pathname,
      root,
      String(controlPort),
    ],
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  let exited = false;
  void child.status.then(() => exited = true);
  let output = '';
  const ready = Promise.withResolvers<{ origin: string; credential: string }>();
  async function keep(stream: ReadableStream<Uint8Array>, stdout: boolean) {
    let rest = '';
    for await (const text of stream.pipeThrough(new TextDecoderStream())) {
      output += text;
      const lines = (rest + text).split('\n');
      rest = lines.pop()!;
      if (stdout) {
        for (const line of lines) {
          if (line.startsWith('CLOSING_READY ')) {
            ready.resolve(JSON.parse(line.slice('CLOSING_READY '.length)));
          }
        }
      }
    }
  }
  const drained = Promise.all([
    keep(child.stdout, true),
    keep(child.stderr, false),
  ]);
  async function control<T = ClosingFacts>(path: string): Promise<T> {
    try {
      const response = await fetch(`http://127.0.0.1:${controlPort}/${path}`, {
        method: 'POST',
        signal: hangGuard(guardMs),
      });
      assertEquals(response.status, 200, await response.clone().text());
      return await response.json();
    } catch (cause) {
      throw new Error(
        `Closing fixture POST /${path} did not finish\n${output}`,
        { cause },
      );
    }
  }
  async function dispose() {
    if (!exited) child.kill('SIGKILL');
    await child.status;
    await drained;
    await Deno.remove(root, { recursive: true });
  }
  try {
    const address = await closingWait(Promise.race([
      ready.promise,
      child.status.then((status) => {
        throw new Error(`Closing fixture exited ${status.code}: ${output}`);
      }),
    ]));
    return {
      ...address,
      control,
      async finish() {
        await control('finish');
        const status = await closingWait(child.status);
        assert(
          status.success,
          `Closing fixture exit ${status.code}: ${output}`,
        );
      },
      async dispose() {
        await dispose();
      },
    };
  } catch (error) {
    await dispose();
    throw new Error(`Closing fixture failed: ${output}`, { cause: error });
  }
}

async function serveClosingFixture(root: string, controlPort: number) {
  const facts: ClosingFacts = {
    validations: 0,
    waiting: 0,
    subscriptions: 0,
    endings: 0,
    nativeCloses: 0,
    deliveredCloses: 0,
    mainStopped: false,
  };
  const sockets: WebSocket[] = [];
  let gate: PromiseWithResolvers<void> | undefined;
  let expected = 1;
  let entered = Promise.withResolvers<void>();
  const transitioned = Promise.withResolvers<void>();
  let producer: ReturnType<typeof setInterval> | undefined;
  let stopped: Promise<void> | undefined;
  let f!: Awaited<ReturnType<typeof apiFixture>>;
  const upgrade = Deno.upgradeWebSocket;
  Deno.upgradeWebSocket = function observeRealClose(...args) {
    const result = upgrade(...args);
    const socket = result.socket;
    sockets.push(socket);
    let onclose: WebSocket['onclose'] = null;
    // Pin the native-state/close-callback window without fabricating readyState
    // or replacing send/close. The callback is still delivered, on the next turn.
    Object.defineProperty(socket, 'onclose', {
      configurable: true,
      get: () => onclose,
      set: (callback: WebSocket['onclose']) => onclose = callback,
    });
    socket.addEventListener('close', (event) => {
      facts.nativeCloses++;
      console.log(
        'CLOSING_TRANSITION ' + JSON.stringify({
          state: socket.readyState,
          waiting: facts.waiting,
          subscriptions: facts.subscriptions,
          nativeCloses: facts.nativeCloses,
        }),
      );
      if (gate) {
        emitMore();
        gate.resolve();
      }
      transitioned.resolve();
      setTimeout(() => {
        onclose?.call(socket, event);
        facts.deliveredCloses++;
      }, 0);
    });
    return result;
  };
  function emitMore() {
    for (let index = 0; index < 20; index++) {
      f.notify.emit(['players'], { players: [`pending-${index}`] }, 'all');
    }
  }
  function stopMain() {
    return stopped ??= f.close().then(() => {
      facts.mainStopped = true;
    });
  }
  try {
    f = await apiFixture({
      storeDir: `${root}/data`,
      services: (fixture) =>
        Promise.resolve({
          notify: {
            ...fixture.notify,
            subscribe(
              fn: Parameters<
                NonNullable<typeof fixture.notify>['subscribe']
              >[0],
            ) {
              facts.subscriptions++;
              const unsubscribe = fixture.notify!.subscribe(fn);
              let active = true;
              return () => {
                if (!active) return;
                active = false;
                facts.subscriptions--;
                unsubscribe();
              };
            },
          },
          sessions: {
            ...fixture.auth.sessions,
            async authenticate(
              ...args: Parameters<typeof fixture.auth.sessions.authenticate>
            ) {
              const result = await fixture.auth.sessions.authenticate(...args);
              if (args[1]?.touch === false) {
                facts.validations++;
                if (gate) {
                  facts.waiting++;
                  if (facts.waiting >= expected) entered.resolve();
                  await gate.promise;
                }
              }
              return result;
            },
            onSessionsEnded(
              fn: Parameters<typeof fixture.auth.sessions.onSessionsEnded>[0],
            ) {
              facts.endings++;
              const unsubscribe = fixture.auth.sessions.onSessionsEnded(fn);
              let active = true;
              return () => {
                if (!active) return;
                active = false;
                facts.endings--;
                unsubscribe();
              };
            },
          },
        }),
    });
    const login = await f.login('bearer');
    const controller = Deno.serve({
      hostname: '127.0.0.1',
      port: controlPort,
      onListen() {},
    }, async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/arm') {
        expected = Number(url.searchParams.get('count') ?? '1');
        gate = Promise.withResolvers<void>();
        entered = Promise.withResolvers<void>();
        emitMore();
        producer = setInterval(() => {
          if (!facts.subscriptions) clearInterval(producer);
          else emitMore();
        }, 10);
        await entered.promise;
      } else if (url.pathname === '/more') {
        emitMore();
      } else if (url.pathname === '/stop') {
        setTimeout(() => {
          for (const socket of sockets) socket.close(1001, 'server_stop');
          emitMore();
          gate?.resolve();
          transitioned.resolve();
          void stopMain();
        }, 0);
      } else if (url.pathname === '/turn') {
        await transitioned.promise;
        // This response requires a transport/timer turn, not just a fulfilled
        // Promise in the same microtask chain as flush().
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      } else if (url.pathname === '/finish') {
        gate?.resolve();
        clearInterval(producer);
        await stopMain();
        setTimeout(() => {
          void controller.shutdown().then(() => Deno.exit(0));
        }, 0);
      }
      return Response.json(facts);
    });
    console.log(
      'CLOSING_READY ' + JSON.stringify({
        origin: f.origin,
        credential: login.credential,
      }),
    );
  } catch (error) {
    console.error(error);
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await serveClosingFixture(Deno.args[0], Number(Deno.args[1]));
}

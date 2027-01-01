import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { openStore } from '../../src/store/index.ts';
import { reservePorts } from '../helpers/ports.ts';

const acquisitions = [
  'process watcher',
  'store',
  'persistence',
  'logging settings',
  'media',
  'scan',
  'podcasts',
  'lookups',
  'output admission',
  'airplay devices',
  'native logging',
  'reports',
  'discovery',
  'artwork views',
  'players',
  'artwork background',
  'listeners',
  'serving',
];
for (
  const fail of [
    ...acquisitions,
    'SIGTERM',
    'SIGINT',
    'podcast initialization',
    'lookup initialization',
    'shutdown',
  ]
) {
  Deno.test(`production composition release: ${fail}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-startup-release-' });
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    const acquired: string[] = [];
    const exits: number[] = [];
    let storeReleased = 0;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    const finishedPorts: number[] = [];
    const listenerFailure = new Error('listener release failed');
    const startupFailure = new Error(`fault after ${fail}`);
    const signalFailure = new Error(`cannot watch ${fail}`);
    const signalRegistrationFailed = fail === 'SIGTERM' || fail === 'SIGINT';
    const signals = new Map<Deno.Signal, () => void>();
    const registeredSignals: Deno.Signal[] = [];
    const { addSignalListener, removeSignalListener } = Deno;
    Deno.addSignalListener = (signal, listener) => {
      if (signal === fail) throw signalFailure;
      addSignalListener(signal, listener);
      registeredSignals.push(signal);
      signals.set(signal, listener);
    };
    Deno.removeSignalListener = (signal, listener) => {
      removeSignalListener(signal, listener);
      assertEquals(signals.get(signal), listener);
      signals.delete(signal);
    };
    const serve = Deno.serve;
    Deno.serve = ((...args: Parameters<typeof Deno.serve>) => {
      // Keep unused numbers reserved across startup awaits. A listener takes
      // ownership only when it is actually about to bind.
      ports.release();
      const handle = serve(...args);
      if (fail === 'shutdown' && handle.addr.transport === 'tcp') {
        const bound = handle.addr.port;
        // Aborting the real listener still closes the socket. Inject the
        // failure into the transport receipt the release owner actually joins.
        Object.defineProperty(handle, 'finished', {
          value: handle.finished.then(function finishTransport() {
            finishedPorts.push(bound);
            if (bound === port) throw listenerFailure;
          }),
        });
      }
      return handle;
    }) as typeof Deno.serve;
    try {
      const starting = startServer({
        exit: (code) => exits.push(code),
        env: {
          MELOFON_DATA: dir,
          MELOFON_SECRET: 'startup-test-secret',
          MELOFON_USER: 'admin',
          MELOFON_PASSWORD: 'startup-test-password',
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
        acquired(name) {
          acquired.push(name);
          if (name === fail) {
            if (fail === 'lookups') {
              for (const at of [port, own, ws]) {
                assertThrows(() => {
                  const contender = Deno.listen({
                    hostname: '0.0.0.0',
                    port: at,
                  });
                  contender.close();
                }, Deno.errors.AddrInUse);
              }
            }
            throw startupFailure;
          }
        },
        openStore: async (...args) => {
          const store = await openStore(...args);
          const close = store.close;
          store.close = async () => {
            if (fail === 'shutdown') {
              assertEquals(new Set(finishedPorts), new Set([port, own, ws]));
            }
            // Early failure may precede every real listener. Transfer the held
            // reservations straight to this synchronous rebind probe, with no
            // await where an unrelated socket could claim their numbers.
            ports.release();
            for (const at of [port, own, ws]) {
              const socket = Deno.listen({ hostname: '0.0.0.0', port: at });
              socket.close();
            }
            await close();
            storeReleased++;
          };
          if (fail === 'podcast initialization') {
            store.podcasts.forWriting.channels = () =>
              Promise.reject(new Error('podcast startup fault'));
          }
          if (fail === 'lookup initialization') {
            store.reference.purgeOrphans = () =>
              Promise.reject(new Error('lookup startup fault'));
          }
          return store;
        },
      });
      // Keep unexpected success owned, so a failed assertion cannot leak a server.
      const observed = starting.then((value) => {
        server = value;
        return value;
      });
      if (fail === 'shutdown') {
        const running = await observed;
        const response = await fetch(`http://melofon.home:${port}/_/health`);
        assertEquals(response.status, 200);
        await response.body?.cancel();
        const failure = await assertRejects(
          () => running.shutdown(),
          AggregateError,
        );
        const listener = failure.errors[0].cause;
        assert(listener instanceof AggregateError);
        const transport = listener.errors[0].cause;
        assert(transport instanceof AggregateError);
        assertEquals(transport.errors, [listenerFailure]);
      } else {
        const failure = await assertRejects(() => observed, Error);
        if (signalRegistrationFailed) {
          assertEquals(failure, signalFailure);
          assertEquals(acquired, []);
        } else {
          assert(acquired.length > 0);
          if (acquisitions.includes(fail)) {
            assertEquals(failure, startupFailure);
            assertEquals(acquired.at(-1), fail);
          }
        }
      }
      assertEquals(
        registeredSignals,
        fail === 'SIGTERM'
          ? []
          : fail === 'SIGINT'
          ? ['SIGTERM']
          : ['SIGTERM', 'SIGINT'],
      );
      assertEquals([...signals.keys()], []);
      assert(dispatchEvent(new Event('error', { cancelable: true })));
      assert(
        dispatchEvent(new Event('unhandledrejection', { cancelable: true })),
      );
      assertEquals(
        storeReleased,
        signalRegistrationFailed || fail === 'process watcher' ? 0 : 1,
      );
      assertEquals(exits, []);
      const reopened = await openStore(dir);
      await reopened.close();
    } finally {
      await server?.shutdown().catch(() => {});
      Deno.serve = serve;
      Deno.addSignalListener = addSignalListener;
      Deno.removeSignalListener = removeSignalListener;
      await Deno.remove(dir, { recursive: true });
    }
    // Deno's per-test resource/op sanitizer proves Workers and timers settled.
  });
}

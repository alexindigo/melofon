import { assert } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { engineForTesting } from '../../src/store/engine.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import { waitForBrowser } from './browser-wait.ts';
import { hangGuard } from './http.ts';

interface Options {
  root: string;
  port: number;
  own: number;
  ws: number;
  control: number;
}

/** A native close cannot strand the browser driver or erase its evidence. */
export async function heldDiskServer(options: Options) {
  const log = await Deno.open(`${options.root}/server.log`, {
    create: true,
    append: true,
    write: true,
  });
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--allow-all',
      '--cached-only',
      new URL('./browser-held-disk-server.ts', import.meta.url).pathname,
      JSON.stringify(options),
    ],
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  let exited = false;
  void child.status.then(() => exited = true);
  async function keep(stream: ReadableStream<Uint8Array>) {
    for await (const chunk of stream) await log.write(chunk);
  }
  const output = Promise.all([keep(child.stdout), keep(child.stderr)]);
  async function control<T>(path: string): Promise<T> {
    const response = await fetch(
      `http://127.0.0.1:${options.control}/${path}`,
      {
        method: 'POST',
        signal: hangGuard(),
      },
    );
    assert(response.ok, `Held-disk control ${path}: ${response.status}`);
    return await response.json();
  }
  let closing: Promise<boolean> | undefined;
  function shutdown(): Promise<boolean> {
    return closing ??= close();
  }
  async function close() {
    let graceful = false;
    try {
      if (!exited) await control('shutdown');
      const status = await waitForBrowser(
        'held-disk server exit',
        child.status,
      );
      graceful = status.success;
    } catch {
      if (!exited) child.kill('SIGKILL');
      await waitForBrowser('held-disk server forced exit', child.status);
    } finally {
      await output;
      log.close();
    }
    return graceful;
  }
  try {
    await waitForBrowser(
      'held-disk server ready',
      (async () => {
        while (!exited) {
          try {
            return await control('ready');
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        throw new Error(
          `Held-disk server exited before ready: ${options.root}/server.log`,
        );
      })(),
    );
  } catch (error) {
    await shutdown();
    throw error;
  }
  return {
    arm: () => control('arm'),
    held: () => control('held'),
    release: () => control('release'),
    shutdown,
  };
}

async function serve(options: Options) {
  let store!: Store;
  let armed = false;
  const held = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  const writes = new Set<Promise<void>>();
  const server = await startServer({
    env: {
      MELOFON_DATA: `${options.root}/data`,
      MELOFON_SECRET: 'held-disk-browser-secret',
      MELOFON_USER: 'disk-admin',
      MELOFON_PASSWORD: 'disk-password',
      MELOFON_LISTEN: `0.0.0.0:${options.port}`,
      MELOFON_LISTEN_owntone: `${options.own},${options.ws}`,
      MELOFON_BASE_URL: 'http://melofon.home',
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    async openStore(...args) {
      store = await openStore(...args);
      const engine = engineForTesting(store);
      const save = store.players.saveChanges;
      store.players.saveChanges = function holdOnePlayerSave(changes) {
        const exclusive = engine.exclusive;
        if (armed) {
          armed = false;
          // atomic() admits synchronously; only this save receives the gate.
          engine.exclusive = (fn) =>
            exclusive((queries) =>
              fn({
                ...queries,
                async run(sql) {
                  if (sql === 'COMMIT') {
                    held.resolve(structuredClone(changes));
                    await release.promise;
                  }
                  await queries.run(sql);
                },
              })
            );
        }
        try {
          const work = save(changes);
          writes.add(work);
          void work.then(() => writes.delete(work), () => writes.delete(work));
          return work;
        } finally {
          engine.exclusive = exclusive;
        }
      };
      return store;
    },
  });
  Deno.serve({
    hostname: '127.0.0.1',
    port: options.control,
    onListen() {},
  }, async (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/arm') {
      while (writes.size) await Promise.all([...writes]);
      await engineForTesting(store).exclusive(async () => {});
      armed = true;
    } else if (path === '/held') {
      return Response.json(await held.promise);
    } else if (path === '/release') {
      release.resolve();
      while (writes.size) await Promise.all([...writes]);
      await engineForTesting(store).exclusive(async () => {});
    } else if (path === '/shutdown') {
      release.resolve();
      // Send the control ACK before joining potentially stuck native teardown.
      setTimeout(() => void server.shutdown(), 0);
    }
    return Response.json({ ok: true });
  });
}

if (import.meta.main) await serve(JSON.parse(Deno.args[0]));

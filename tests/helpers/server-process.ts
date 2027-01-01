/** The real main.ts as a child process, for what only a whole server shows. */
import { assert, assertEquals } from '@std/assert';
import { abortable } from '../../src/net-address.ts';
import { HANG_GUARD_MS, withinRunningTime } from './http.ts';
import { reservePorts } from './ports.ts';
import { setTimeout as delay } from 'node:timers/promises';

const USER = 'admin';
const PASSWORD = 'process-password';
const INHERITED = ['HOME', 'PATH', 'DENO_DIR', 'TMPDIR', 'MELOFON_RAOP_LIB'];

async function isHealthy(origin: string, signal?: AbortSignal) {
  try {
    const response = await fetch(`${origin}/_/health`, { signal });
    return (await response.json()).ok === true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

/** Waits until a server process answers. Its exit ends the wait as a failure. */
export async function waitForStartup(
  origin: string,
  status: Promise<Deno.CommandStatus>,
  guardMs = HANG_GUARD_MS,
) {
  await withinRunningTime(guardMs, async (guard) => {
    const done = new AbortController();
    const signal = AbortSignal.any([guard, done.signal]);
    const poll = async () => {
      while (!await isHealthy(origin, signal)) {
        await delay(50, undefined, { signal });
      }
    };
    const pending = poll();
    try {
      await Promise.race([
        pending,
        status.then(({ code }) => {
          throw new Error(`the server exited with ${code} at startup`);
        }),
      ]);
    } finally {
      done.abort();
      await pending.catch(() => {});
    }
  });
}

export function serverProcess(dir: string) {
  using reserved = reservePorts(3);
  const [port, own, ws] = reserved.ports;
  const env: Record<string, string> = {
    MELOFON_DATA: dir,
    MELOFON_USER: USER,
    MELOFON_PASSWORD: PASSWORD,
    MELOFON_SECRET: 'process-secret',
    MELOFON_LISTEN: `0.0.0.0:${port}`,
    MELOFON_LISTEN_owntone: `${own},${ws}`,
    MELOFON_AIRPLAY_MDNS: 'off',
  };
  for (const name of INHERITED) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  reserved.release();
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '--allow-all',
      'main.ts',
    ],
    cwd: new URL('../../', import.meta.url),
    clearEnv: true,
    env,
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  // Drain both pipes so the child never blocks on a full buffer.
  const output = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then((parts) => parts.join(''));
  const origin = `http://melofon.home:${port}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Origin: origin,
  };
  const api = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${origin}/api/v1${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    port,
    own: `http://melofon.home:${own}`,
    api,
    healthy: () => isHealthy(origin),
    async signIn(guardMs = HANG_GUARD_MS) {
      try {
        await waitForStartup(origin, child.status, guardMs);
      } catch (cause) {
        try {
          child.kill('SIGKILL');
        } catch { /* The exit raced the readiness check. */ }
        await child.status;
        throw new Error(
          `server startup failed: ${
            cause instanceof Error ? cause.message : cause
          }\n${await output}`,
          { cause },
        );
      }
      const response = await api('/session', 'POST', {
        username: USER,
        password: PASSWORD,
        use: 'bearer',
        deviceName: 'Server process',
      });
      assertEquals(response.status, 201);
      headers.Authorization = `Bearer ${(await response.json()).key}`;
    },
    async set(key: string, value: unknown) {
      const { settings } = await (await api('/admin/settings')).json();
      const { revision } = settings.find((row: { key: string }) =>
        row.key === key
      );
      const response = await api('/admin/settings', 'PATCH', {
        changes: [{ key, value, revision }],
      });
      assertEquals(response.status, 200, await response.text());
    },
    /** SIGTERM must end the process cleanly, whatever is still held. */
    async stops() {
      child.kill('SIGTERM');
      try {
        const status = await withinRunningTime(
          30_000,
          (signal) => abortable(child.status, signal),
        );
        assert(status.success, `exit code ${status.code}\n${await output}`);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        child.kill('SIGKILL');
        throw new Error(`the server still runs after SIGTERM\n${await output}`);
      }
      return await output;
    },
    async kill() {
      try {
        child.kill('SIGKILL');
      } catch { /* already exited */ }
      await child.status;
      await output;
    },
  };
}

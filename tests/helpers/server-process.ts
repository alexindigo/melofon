/** The real main.ts as a child process, for what only a whole server shows. */
import { assert, assertEquals } from '@std/assert';
import { abortable } from '../../src/net-address.ts';
import { withinRunningTime } from './http.ts';
import { reservePorts } from './ports.ts';

const USER = 'admin';
const PASSWORD = 'process-password';
const INHERITED = ['HOME', 'PATH', 'DENO_DIR', 'TMPDIR', 'MELOFON_RAOP_LIB'];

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
  let exited: Deno.CommandStatus | undefined;
  void child.status.then((status) => exited = status);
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
  async function healthy() {
    try {
      const response = await fetch(`${origin}/_/health`);
      return (await response.json()).ok === true;
    } catch {
      return false;
    }
  }
  return {
    port,
    own: `http://melofon.home:${own}`,
    api,
    healthy,
    async signIn() {
      while (!await healthy()) {
        if (exited) {
          throw new Error(
            `the server exited with ${exited.code} at startup\n${await output}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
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

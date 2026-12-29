// tests/server-smoke.test.ts — the real main.ts booted as a child process on
// free loopback ports: health, the OpenSubsonic surface over the socket, and
// restart restore of an AirPlay output.
import { assert, assertEquals } from '@std/assert';
import { startFakeRaop } from './helpers/fake-raop.ts';
import { reservePorts } from './helpers/ports.ts';

const USER = 'admin';
const PASSWORD = 'smoke-password';
const AUTH = { u: USER, p: PASSWORD, v: '1.16.1', c: 'smoke' };
const AUTH_QUERY = new URLSearchParams(AUTH).toString();
const INHERITED = ['HOME', 'PATH', 'DENO_DIR', 'TMPDIR', 'MELOFON_RAOP_LIB'];

async function boot(dataDir: string, extra: Record<string, string> = {}) {
  using reserved = reservePorts(3);
  const [port, own, ws] = reserved.ports;
  const env: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, {
    MELOFON_DATA: dataDir,
    MELOFON_USER: USER,
    MELOFON_PASSWORD: PASSWORD,
    MELOFON_SECRET: 'smoke-secret',
    MELOFON_LISTEN: `127.0.0.1:${port}`,
    MELOFON_LISTEN_owntone: `${own},${ws}`,
    MELOFON_AIRPLAY_MDNS: 'off',
    ...extra,
  });
  reserved.release();
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      '--allow-net',
      '--allow-env',
      '--allow-read',
      '--allow-write',
      '--allow-ffi',
      '--allow-sys',
      'main.ts',
    ],
    cwd: new URL('../', import.meta.url),
    clearEnv: true,
    env,
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  // Drain both pipes so the child never blocks on a full buffer.
  const drained = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const kill = (signal: Deno.Signal) => {
    try {
      child.kill(signal);
    } catch {
      // Already exited: nothing left to signal.
    }
  };
  const stop = async () => {
    kill('SIGTERM');
    const exited = await Promise.race([
      child.status.then(() => true),
      new Promise<boolean>((resolve) => {
        AbortSignal.timeout(10_000).addEventListener(
          'abort',
          () => resolve(false),
        );
      }),
    ]);
    if (!exited) kill('SIGKILL');
    await child.status;
    await drained;
  };
  const base = `http://127.0.0.1:${port}`;
  try {
    const until = Date.now() + 30_000;
    for (;;) {
      try {
        const res = await fetch(`${base}/_/health`, {
          signal: AbortSignal.timeout(1_000),
        });
        if ((await res.json()).ok === true) break;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > until) {
        throw new Error('server never became healthy');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, stop };
}

Deno.test('boot: health, login and newest podcasts with no subscriptions or credentials', async () => {
  const data = await Deno.makeTempDir({ prefix: 'melofon-smoke-' });
  const server = await boot(data);
  try {
    const health = await fetch(`${server.base}/_/health`);
    assertEquals(await health.json(), { ok: true });
    const ping = await fetch(`${server.base}/rest/ping?${AUTH_QUERY}&f=json`);
    const body = (await ping.json())['subsonic-response'];
    assertEquals([body.status, body.version], ['ok', '1.16.1']);
    for (const format of ['json', 'xml']) {
      const newest = await fetch(
        `${server.base}/rest/getNewestPodcasts?${AUTH_QUERY}&f=${format}`,
      );
      assertEquals(newest.status, 200);
      if (format === 'json') {
        const empty = (await newest.json())['subsonic-response'];
        assertEquals([empty.status, empty.newestPodcasts], [
          'ok',
          { episode: [] },
        ]);
      } else {
        const text = await newest.text();
        assert(
          text.includes('status="ok"') && text.includes('<newestPodcasts/>'),
          text,
        );
      }
    }
    for (const credentials of ['', '&u=unknown&p=wrong']) {
      const anonymous = await fetch(
        `${server.base}/rest/getNewestPodcasts?v=1.16.1&c=smoke&f=json${credentials}`,
      );
      assertEquals(anonymous.status, 200);
      const rejected = (await anonymous.json())['subsonic-response'];
      assertEquals([rejected.status, rejected.error.code], [
        'failed',
        credentials ? 40 : 10,
      ]);
    }
  } finally {
    await server.stop();
    await Deno.remove(data, { recursive: true });
  }
});

Deno.test('OpenSubsonic over the socket: public, form, mixed, XML and JSONP', async () => {
  const data = await Deno.makeTempDir({ prefix: 'melofon-smoke-' });
  const server = await boot(data);
  try {
    const { base } = server;
    const discovery = await fetch(
      `${base}/rest/getOpenSubsonicExtensions?f=json`,
    );
    assertEquals((await discovery.json())['subsonic-response'].status, 'ok');

    const form = await fetch(`${base}/rest/getUser`, {
      method: 'POST',
      body: new URLSearchParams({ ...AUTH, f: 'json', username: USER }),
    });
    assertEquals((await form.json())['subsonic-response'].status, 'ok');

    const mixed = await fetch(`${base}/rest/ping?${AUTH_QUERY}&t=abc&f=json`);
    const conflict = (await mixed.json())['subsonic-response'];
    assertEquals(conflict.error.code, 43);

    const stream = await fetch(
      `${base}/rest/stream?u=${USER}&p=wrong&v=1.16.1&c=smoke`,
    );
    assertEquals(stream.headers.get('content-type'), 'text/xml; charset=utf-8');
    await stream.text();

    const put = await fetch(`${base}/_/config/opensubsonic.jsonp`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'on' }),
    });
    assertEquals(await put.json(), { ok: true });

    const jsonp = await fetch(
      `${base}/rest/ping?${AUTH_QUERY}&f=jsonp&callback=cb`,
    );
    assertEquals(jsonp.headers.get('content-type'), 'application/javascript');
    assertEquals(jsonp.headers.get('x-content-type-options'), 'nosniff');
    const raw = await jsonp.text();
    assert(raw.startsWith('cb(') && raw.endsWith(')'), raw);
    const envelope = JSON.parse(raw.slice(3, -1))['subsonic-response'];
    assertEquals(envelope.status, 'ok');
  } finally {
    await server.stop();
    await Deno.remove(data, { recursive: true });
  }
});

Deno.test('restart restores an AirPlay output registered by host env', async () => {
  const data = await Deno.makeTempDir({ prefix: 'melofon-smoke-' });
  const raop = await startFakeRaop();
  try {
    const first = await boot(data, {
      MELOFON_AIRPLAY_HOST: `127.0.0.1:${raop.port}`,
    });
    try {
      const listed = await fetch(`${first.base}/_/outputs`);
      const { outputs } = await listed.json();
      assert(outputs.some((o: { host?: string }) => o.host === '127.0.0.1'));
    } finally {
      await first.stop();
    }
    const second = await boot(data);
    try {
      const listed = await fetch(`${second.base}/_/outputs`);
      const { outputs } = await listed.json();
      assert(outputs.some((o: { host?: string }) => o.host === '127.0.0.1'));
    } finally {
      await second.stop();
    }
  } finally {
    raop.close();
    await Deno.remove(data, { recursive: true });
  }
});

Deno.test('personal facts over the socket: star, rating and play read back', async () => {
  const data = await Deno.makeTempDir({ prefix: 'melofon-smoke-' });
  const server = await boot(data);
  try {
    const { base } = server;
    const rest = async (op: string, extra: Record<string, string> = {}) => {
      const query = new URLSearchParams({ ...AUTH, f: 'json', ...extra });
      const res = await fetch(`${base}/rest/${op}?${query}`);
      const body = (await res.json())['subsonic-response'];
      assertEquals(body.status, 'ok', `${op}: ${JSON.stringify(body)}`);
      return body;
    };
    const fixture = new URL('./fixtures/library', import.meta.url).pathname;
    const added = await fetch(`${base}/_/libraries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Fixture', path: fixture }),
    });
    assertEquals(added.status, 200);
    await added.body?.cancel();
    await rest('startScan');
    const until = Date.now() + 30_000;
    while ((await rest('getScanStatus')).scanStatus.scanning) {
      if (Date.now() > until) throw new Error('scan never finished');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const [song] = (await rest('getRandomSongs')).randomSongs.song;
    assert(song?.id, 'a fixture song');
    await rest('star', { id: song.id });
    await rest('setRating', { id: song.id, rating: '3' });
    await rest('scrobble', { id: song.id });
    const starred = (await rest('getStarred')).starred.song;
    assertEquals(starred.map((s: { id: string }) => s.id), [song.id]);
    const got = (await rest('getSong', { id: song.id })).song;
    assert(typeof got.starred === 'string' && got.starred !== '', got.starred);
    assertEquals([got.userRating, got.playCount], [3, 1]);
    assert(typeof got.played === 'string' && got.played !== '', got.played);
  } finally {
    await server.stop();
    await Deno.remove(data, { recursive: true });
  }
});

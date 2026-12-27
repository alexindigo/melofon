import { assert, assertEquals } from '@std/assert';
import { startServer } from '../src/server.ts';
import type { SavedQueueSnapshot, Song } from '../web/src/protocol/types.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { wave } from './helpers/concurrent-playback.ts';
import { reservePorts } from './helpers/ports.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const menu = '.surface-popover:popover-open';
const q = JSON.stringify;

async function api<T>(page: Browser, path: string, body?: unknown): Promise<T> {
  return await page.evaluate(
    `fetch('/api/v1' + ${q(path)}, ${
      q(
        body === undefined ? {} : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      )
    }).then(async r => {
    if (!r.ok) throw Error(r.status + ' ' + ${q(path)} + ' ' + await r.text());
    return r.json();
  })`,
  );
}

async function signIn(page: Browser, route = '') {
  await page.send('Page.navigate', { url: `${origin}/${route}` });
  await page.poll(`!!document.querySelector('.sign-in')`);
  for (
    const [name, value] of [['username', 'queue-admin'], [
      'password',
      'queue-password',
    ]]
  ) {
    await page.click(`.sign-in [name="${name}"]`);
    await page.send('Input.insertText', { text: value });
  }
  await page.click('.sign-in button[type=submit]');
  await page.poll(`!!document.querySelector('.playback-bar .player-picker')`);
  await page.click('.playback-bar .player-picker');
  await page.click(`${menu} .picker-local button`);
}

Deno.test({
  name:
    'WebUI browser: a second device inserts songs and starts one without a visibility correction',
  ignore: await browserTestsIgnored(),
}, async () => {
  const root = await Deno.makeTempDir({
    prefix: 'melofon-browser-saved-queue-',
  });
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  let first: Browser | undefined;
  let second: Browser | undefined;
  try {
    await Deno.mkdir(`${root}/media`);
    const bytes = wave(44100 * 90, 1000);
    for (const name of ['a', 'b', 'c', 'x']) {
      await Deno.writeFile(`${root}/media/${name}.wav`, bytes);
    }
    ports.release();
    server = await startServer({
      exit() {},
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'saved-queue-browser-fixture',
        MELOFON_USER: 'queue-admin',
        MELOFON_PASSWORD: 'queue-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: origin,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const proxy = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
    await proxy.start();
    const a = first = await chromium();
    await a.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
      window.queueWrites = [];
      window.releaseQueueReads = () => {};
      const native = window.fetch;
      window.fetch = async (input, options) => {
        const response = await native(input, options);
        const path = new URL(response.url).pathname;
        if (path === '/api/v1/me/queue') {
          if (options?.method === 'PUT') window.queueWrites.push(options.body);
          else if (window.holdQueueReads) {
            window.queueReadHeld = true;
            await new Promise(resolve => { window.releaseQueueReads = resolve; });
          }
        }
        return response;
      };
    }`,
    });
    await signIn(a);
    await api(a, '/admin/libraries', { name: 'Music', path: `${root}/media` });
    await a.poll(
      `fetch('/api/v1/songs').then(r => r.json()).then(d => d.songs?.length === 4)`,
    );
    const { songs } = await api<{ songs: Song[] }>(a, '/songs');
    const ids = Object.fromEntries(
      songs.map((song) => [song.fileName.replace('.wav', ''), song.id]),
    );
    assert(ids.a && ids.b && ids.c && ids.x);
    await a.evaluate(`fetch('/api/v1/me/queue', {
      method:'PUT', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({songIds:${q([ids.a, ids.b, ids.c])}})
    }).then(r => { if (!r.ok) throw Error(r.status); return r.json(); })`);
    const labelA = songs.find((song) => song.id === ids.a)!.label;
    const labelX = songs.find((song) => song.id === ids.x)!.label;
    await a.poll(
      `document.querySelector('.playback-title')?.textContent.includes(${
        q(labelA)
      })`,
    );
    await a.click('.playback-bar button[aria-label="Play"]');
    await a.poll(
      `document.querySelector('audio')?.currentTime > 0 && !document.querySelector('audio').paused`,
    );
    const { playlist } = await api<{ playlist: { id: string } }>(
      a,
      '/playlists',
      {
        name: 'Replacement',
        songIds: [ids.x, ids.a, ids.b, ids.c],
      },
    );
    const b = second = await chromium();
    await signIn(b, `#/playlists/${playlist.id}`);
    await b.poll(
      `document.getElementById('screen-heading')?.textContent === 'Replacement'`,
    );
    await a.evaluate(`window.queueWrites = []; window.holdQueueReads = true`);
    await b.click('main button', 'Play now (replaces queue)');
    await a.poll('window.queueReadHeld === true');
    await b.poll(`document.querySelector('audio')?.currentTime > 0 &&
      !document.querySelector('audio').paused &&
      document.querySelector('.playback-title')?.textContent.includes(${
      q(labelX)
    })`);
    await a.evaluate(
      `window.holdQueueReads = false; window.releaseQueueReads()`,
    );
    await a.poll(`window.queueWrites.length ||
      document.querySelector('.playback-title')?.textContent.includes(${
      q(labelX)
    })`);
    assertEquals(
      await a.evaluate('window.queueWrites'),
      [],
      'A must not undo B with a correction PUT',
    );
    const saved = await api<SavedQueueSnapshot>(b, '/me/queue');
    assertEquals(saved.queue?.songIds, [ids.x, ids.a, ids.b, ids.c]);
    assertEquals(saved.queue?.currentIndex, 0);
    assertEquals(
      await a.evaluate(`document.querySelector('audio').paused`),
      true,
    );
    await b.poll(`!document.querySelector('audio').paused &&
      document.querySelector('.playback-title')?.textContent.includes(${
      q(labelX)
    })`);
    assertEquals(a.exceptions, []);
    assertEquals(b.exceptions, []);
  } finally {
    await first?.evaluate(
      `window.holdQueueReads = false; window.releaseQueueReads?.()`,
    ).catch(() => {});
    await cleanupBrowserFixture(
      root,
      ingress,
      () => first?.close(),
      () => second?.close(),
      () => server?.shutdown(),
    );
  }
});

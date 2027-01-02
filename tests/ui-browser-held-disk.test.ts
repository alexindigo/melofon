import { assert, assertEquals } from '@std/assert';
import dgram from 'node:dgram';
import { dnsQuestions } from '../src/mdns.ts';
import type {
  Episode,
  PlayerDetails,
  QueuePage,
  Song,
} from '../web/src/protocol/types.ts';
import { airplayAnswer } from './mdns-builder.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';
import { heldDiskServer } from './helpers/browser-held-disk-server.ts';
import { wave } from './helpers/concurrent-playback.ts';
import { startFakeRaop } from './helpers/fake-raop.ts';
import { reservePorts } from './helpers/ports.ts';
import { writeBrowserProof } from './helpers/browser-proof.ts';
import { hangGuard } from './helpers/http.ts';

type Page = Awaited<ReturnType<typeof chromium>> extends infer B
  ? B extends { openTab(): Promise<infer P> } ? P : never
  : never;
const origin = 'http://melofon.home';
const q = JSON.stringify;
const footer = '.playback-bar';
const volume = `${footer} [aria-label="Master volume"]`;
const seek = `${footer} [aria-label="Track progress"]`;
const queue = `${footer} [aria-label="Now playing and queue"]`;
const cover = '#now-playing .now-playing-track .artwork-cover';

/** Pass-through observation: no response, event or input is fabricated. */
const observation = `(() => {
  const probe = window.diskProof = { documentId: Math.random().toString(36), requests: [], events: [], clicks: [] };
  const nativeFetch = window.fetch;
  window.fetch = async function(input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const row = { url: url.href, method: init?.method ?? 'GET',
      body: init?.body, settled: false };
    probe.requests.push(row);
    try {
      const response = await nativeFetch(input, init);
      row.status = response.status;
      return response;
    } catch (error) {
      row.error = String(error);
      throw error;
    } finally { row.settled = true; }
  };
  const NativeSocket = window.WebSocket;
  window.WebSocket = class ObservedSocket extends NativeSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', event => probe.events.push(JSON.parse(event.data)));
    }
  };
  document.addEventListener('click', event => {
    if (event.isTrusted) probe.clicks.push(event.target.closest('button,[role=slider]')?.outerHTML);
  }, true);
})()`;

async function advertise(port: number, index: number) {
  const address = `127.0.0.${index + 1}`;
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await waitForBrowser(
    'speaker DNS fixture',
    new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(5353, address, resolve);
    }),
  );
  socket.on('message', (message, peer) => {
    const questions = dnsQuestions(message);
    if (!questions || (message[2] & 0x80)) return;
    socket.send(
      airplayAnswer({
        instance: `00112233445${index}@Proof Room ${
          index + 1
        }._raop._tcp.local`,
        host: `proof-room-${index}.local`,
        address: [127, 0, 0, index + 1],
        port,
        ttl: 120,
        txt: ['tp=UDP', 'am=AppleTV3,1', 'sr=44100', 'ss=16', 'ch=2'],
        id: message.readUInt16BE(0),
        questions,
      }),
      peer.port,
      peer.address,
    );
  });
  return () => new Promise<void>((resolve) => socket.close(resolve));
}

async function text(page: Page, selector: string, value: string) {
  await page.poll(
    `document.querySelector(${q(selector)})?.textContent.includes(${q(value)})`,
  );
}

async function readyControls(page: Page) {
  await page.poll(`(() => {
    const footer = document.querySelector('.playback-bar');
    return footer && ['Next', 'Previous', 'Now playing and queue'].every(label =>
      footer.querySelector('button[aria-label="' + label + '"]')?.matches(':enabled')) &&
      footer.querySelector('[aria-label="Master volume"]')?.getAttribute('role') === 'slider' &&
      !footer.querySelector('.spinner,[aria-busy="true"],.is-loading') &&
      !document.querySelector('#now-playing .spinner,#now-playing [aria-busy="true"]');
  })()`);
}

/** "Now playing" keeps its place behind a write, nothing else does. A request
 * which hangs on the disk never settles, so this cannot pass by chance. */
async function onlyNowPlayingWaits(page: Page) {
  await page.poll(`window.diskProof.requests.every(r =>
    r.settled || new URL(r.url).pathname.endsWith('/now-playing'))`);
}

/** Status codes of the answers to `suffix` since the save was held. */
function answersWhileHeld(page: Page, suffix: string) {
  return page.evaluate<number[]>(
    `window.diskProof.requests.slice(window.diskProof.heldFrom)
      .filter(r => r.status && new URL(r.url).pathname.endsWith(${q(suffix)}))
      .map(r => r.status)`,
  );
}

async function songsShown(page: Page, songs: Song[]) {
  await page.poll(
    `document.querySelectorAll('.song-table .song-title').length === ${songs.length}`,
  );
  for (const song of songs) await text(page, '.song-table', song.label);
  await page.poll(`!document.querySelector('.results-status [role=status]')`);
}

/** Opens the songs, which have to come while the save is held. */
async function loadSongs(page: Page, songs: Song[]) {
  assertEquals(await answersWhileHeld(page, '/songs'), []);
  await page.click('a[href="#/library/songs"]');
  await songsShown(page, songs);
  await onlyNowPlayingWaits(page);
  assertEquals((await answersWhileHeld(page, '/songs')).at(0), 200);
}

async function openQueue(page: Page) {
  if (!await page.evaluate(`!!document.querySelector('#now-playing')`)) {
    await page.click(queue);
  }
  await page.poll(
    `document.querySelectorAll('#now-playing .queue-row').length >= 2`,
  );
}

async function selectPlayer(page: Page, name: string) {
  await page.click(`${footer} .player-picker`);
  await page.click('.player-picker-panel:popover-open .picker-choice', name);
  await text(page, `${footer} .player-picker`, name);
}

async function navigate(
  page: Page,
  prefix: string,
  name: string,
  signedIn = false,
) {
  const previous = await page.evaluate('window.diskProof?.documentId');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1100,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.send('Page.navigate', { url: `${origin}${prefix}/` });
  await page.poll(
    `window.diskProof?.documentId && window.diskProof.documentId !== ${
      q(previous)
    }`,
  );
  if (!signedIn) {
    await page.poll(`!!document.querySelector('.sign-in')`);
    for (
      const [field, value] of [
        ['username', 'disk-admin'],
        ['password', 'disk-password'],
      ]
    ) {
      await page.click(`.sign-in [name="${field}"]`);
      await page.send('Input.insertText', { text: value });
    }
    await page.click('.sign-in button[type=submit]');
  }
  await selectPlayer(page, name);
  await openQueue(page);
  await readyControls(page);
}

/** Real pointer press/release at a hit-tested range coordinate. */
async function range(page: Page, selector: string, fraction: number) {
  await page.poll(
    `document.querySelector(${q(selector)})?.getAttribute('role') === 'slider'`,
  );
  const at = await page.evaluate<{ x: number; y: number }>(`(() => {
    const el = document.querySelector(${q(selector)});
    el.scrollIntoView({block: 'nearest'});
    const r = el.querySelector('.range-rail').getBoundingClientRect();
    const x = r.left + r.width * ${fraction}, y = r.top + r.height / 2;
    if (!el.contains(document.elementFromPoint(x,y))) throw Error('Range not hit-testable');
    return {x, y};
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', {
      ...at,
      type,
      button: 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount: 1,
    });
  }
}

async function coverFor(page: Page, id: string) {
  await page.poll(`(() => {
    const image = document.querySelector(${q(cover)});
    return image?.complete && image.naturalWidth > 0 &&
      decodeURIComponent(new URL(image.src).pathname).includes(${q(id)}) &&
      new URL(image.src).pathname.startsWith('/api/v1/artwork/');
  })()`);
}

Deno.test({
  name:
    'WebUI browser: two prefixes keep working before a player save COMMIT is released',
  ignore: await browserTestsIgnored(),
}, async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-held-disk-' });
  using ports = reservePorts(5);
  const [port, own, ws, feedPort, control] = ports.ports;
  let server: Awaited<ReturnType<typeof heldDiskServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  let browser: Awaited<ReturnType<typeof chromium>> | undefined;
  let observer: Awaited<ReturnType<typeof chromium>> | undefined;
  let feed: Deno.HttpServer<Deno.NetAddr> | undefined;
  let released = false;
  let holding = false;
  const stops: (() => unknown)[] = [];
  const proof: Record<string, unknown>[] = [];
  const receipt = Deno.env.get('PROOF8_RECEIPT');
  function saveProof() {
    writeBrowserProof(receipt, proof);
  }
  function observeUnhandled(event: PromiseRejectionEvent | ErrorEvent) {
    const error = 'reason' in event ? event.reason : event.error;
    proof.push({
      event: 'runtime-error',
      error: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    saveProof();
  }
  addEventListener('unhandledrejection', observeUnhandled);
  addEventListener('error', observeUnhandled);
  let pages: Page[] = [];
  let token = '';
  async function api<T>(
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        origin,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: hangGuard(),
    });
    const value = await response.text();
    assert(response.ok, `${method} ${path}: ${response.status} ${value}`);
    return (value ? JSON.parse(value) : undefined) as T;
  }
  async function start() {
    return await heldDiskServer({ root, port, own, ws, control });
  }
  async function step(name: string, action: () => Promise<void>) {
    await t.step(name, async () => {
      try {
        await action();
        if (holding && !released) {
          for (const page of pages) await onlyNowPlayingWaits(page);
        }
        proof.push({ event: name, ok: true, released });
        saveProof();
      } catch (error) {
        const observations = await Promise.all(
          pages.map((page) =>
            page.evaluate(`({
            pending: window.diskProof.requests.filter(r => !r.settled),
            events: window.diskProof.events.slice(-10),
            title: document.querySelector('.playback-title')?.textContent,
            images: [...document.querySelectorAll('#now-playing .artwork-cover')].map(el =>
              ({src: el.src, complete: el.complete, width: el.naturalWidth})),
            status: [...document.querySelectorAll('[role=status],[role=alert]')].map(el => el.textContent),
            controls: [...document.querySelectorAll('.playback-bar button')].map(el =>
              ({label: el.getAttribute('aria-label'), disabled: el.disabled})),
          })`).catch(String)
          ),
        );
        proof.push({
          event: name,
          ok: false,
          released,
          error: String(error),
          observations,
        });
        saveProof();
        console.error('HELD-DISK FINDING', name, JSON.stringify(observations));
        throw error;
      }
    });
  }
  try {
    const audio = wave(44100 * 180, 1000);
    const picture = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    for (const name of ['First', 'Second']) {
      const directory = `${root}/media/${name}`;
      await Deno.mkdir(directory, { recursive: true });
      await Deno.writeFile(`${directory}/${name}.wav`, audio);
      await Deno.writeFile(`${directory}/cover.jpg`, picture);
    }
    ports.release();
    feed = Deno.serve({
      hostname: '0.0.0.0',
      port: feedPort,
      onListen() {},
    }, (request) => {
      const base = `${origin}:${feedPort}`;
      const path = new URL(request.url).pathname;
      if (path === '/cover.jpg') {
        return new Response(picture, {
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      if (path === '/episode.wav') {
        return new Response(audio, {
          headers: { 'content-type': 'audio/wav' },
        });
      }
      return new Response(
        `<?xml version="1.0"?>
        <rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
        <title>Disk Proof Podcast</title><link>${base}</link><description>Fixture</description>
        <itunes:image href="${base}/cover.jpg"/>
        <item><guid>disk-proof-episode</guid><title>Covered Episode</title>
        <description>Fixture episode</description><itunes:duration>180</itunes:duration>
        <enclosure url="${base}/episode.wav" type="audio/wav" length="${audio.length}"/>
        </item></channel></rss>`,
        { headers: { 'content-type': 'application/rss+xml' } },
      );
    });
    server = await start();
    const proxy = ingress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
      `
      location /music/ {
        proxy_pass http://127.0.0.1:${port}/;
        proxy_set_header Host $http_host;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
      }`,
    );
    await proxy.start();
    token = (await api<{ key: string }>('/session', 'POST', {
      username: 'disk-admin',
      password: 'disk-password',
      use: 'bearer',
    })).key;
    await api('/admin/libraries', 'POST', {
      name: 'Proof Music',
      path: `${root}/media`,
    });
    let songs: Song[] = [];
    await waitForBrowser(
      'two covered songs scanned',
      (async () => {
        do {
          songs = (await api<{ songs: Song[] }>('/songs')).songs;
          if (songs.length !== 2) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        } while (songs.length !== 2);
      })(),
    );
    songs.sort((a, b) => a.fileName.localeCompare(b.fileName));
    const { podcast } = await api<{ podcast: { id: string } }>(
      '/podcasts',
      'POST',
      {
        feedUrl: `${origin}:${feedPort}/feed.xml`,
      },
    );
    const { episodes } = await api<{ episodes: Episode[] }>(
      `/podcasts/${podcast.id}/episodes`,
    );
    const episode = episodes[0];
    assert(episode);
    assert(episode.title);
    const episodeTitle = episode.title;
    await api(`/podcast-episodes/${episode.id}/download`, 'POST', {});
    await waitForBrowser(
      'downloaded covered episode',
      (async () => {
        while (true) {
          const row =
            (await api<{ episode: Episode }>(`/podcast-episodes/${episode.id}`))
              .episode;
          assert(row.status !== 'error', JSON.stringify(row));
          if (row.status === 'completed') return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      })(),
    );
    const speakers: string[] = [];
    for (let index = 0; index < 2; index++) {
      const receiver = await startFakeRaop({
        bindAddress: `127.0.0.${index + 1}`,
      });
      stops.push(() => receiver.close());
      stops.push(await advertise(receiver.port, index));
      const { speaker } = await api<{ speaker: { id: string } }>(
        '/speakers',
        'POST',
        {
          protocol: 'airplay',
          address: `127.0.0.${index + 1}`,
          port: receiver.port,
          name: `Proof Room ${index + 1}`,
        },
      );
      speakers.push(speaker.id);
    }
    const { player: created } = await api<{ player: PlayerDetails }>(
      '/players',
      'POST',
      { name: 'Disk Proof Player' },
    );
    const playerPath = `/players/${created.id}`;
    await api(`${playerPath}/speakers/${speakers[0]}`, 'PUT', {});
    await api(`${playerPath}/queue/items`, 'POST', {
      references: [
        { kind: 'song', id: songs[0].id },
        { kind: 'song', id: songs[1].id },
        { kind: 'song', id: songs[0].id },
        { kind: 'episode', id: episode.id },
      ],
      clear: true,
      startPlaying: true,
    });
    const a = browser = await chromium();
    // Independent visible pages avoid Chromium deferring lazy covers in a
    // background tab, and cannot reconcile through a shared browser channel.
    const b = observer = await chromium();
    pages = [a, b];
    for (const [index, page] of pages.entries()) {
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: observation,
      });
      await navigate(page, index ? '/music' : '', created.name);
      await text(page, '.playback-title', songs[0].label);
      await coverFor(page, songs[0].id);
      await text(page, '#now-playing .queue-row:last-child', episodeTitle);
      await page.poll(`(() => {
        const images = [...document.querySelectorAll('#now-playing .artwork-cover')];
        return images.length === 4 && images.every(image => image.complete && image.naturalWidth > 0);
      })()`);
      await page.poll(`!document.querySelector('#now-playing [role=status]')`);
    }
    await server.arm();
    await range(a, volume, 0.32);
    const changes = await server.held();
    proof.push({ event: 'player-save-at-COMMIT', changes });
    for (const page of pages) {
      await page.evaluate(
        'void (window.diskProof.heldFrom = window.diskProof.requests.length)',
      );
    }
    holding = true;
    proof.push({ event: 'hold-established-before-inputs' });

    await step(
      'now-playing read stays open while the picker still selects the speaker player',
      async () => {
        await a.click(`${footer} .player-picker`);
        await a.poll(
          `window.diskProof.requests.some(r => !r.settled && new URL(r.url).pathname.endsWith('/now-playing'))`,
        );
        await a.click(
          '.player-picker-panel:popover-open .picker-choice',
          created.name,
        );
        await readyControls(a);
        assertEquals(await answersWhileHeld(a, '/now-playing'), []);
      },
    );
    await step(
      'The prefixed page shows its songs while its now-playing read stays open',
      async () => {
        await loadSongs(b, songs);
        await openQueue(b);
        await b.click(`${footer} .player-picker`);
        await text(b, '.household-playing', 'Loading...');
      },
    );
    await step(
      'Pause and Play complete and the prefixed page follows through events',
      async () => {
        for (const command of ['Pause', 'Play']) {
          await a.click(`${footer} button[aria-label="${command}"]`);
          const next = command === 'Pause' ? 'Play' : 'Pause';
          for (const page of pages) {
            await page.poll(
              `!!document.querySelector(${
                q(`${footer} button[aria-label="${next}"]:enabled`)
              })`,
            );
          }
        }
        assert(await b.evaluate('window.diskProof.events.length > 1'));
      },
    );
    await step(
      'Next publishes the next title and cover to both pages before release',
      async () => {
        await a.click(`${footer} button[aria-label="Next"]`);
        for (const page of pages) {
          await text(page, '.playback-title', songs[1].label);
          await coverFor(page, songs[1].id);
        }
      },
    );
    await step(
      'Pause after Next independently settles both pages before seeking',
      async () => {
        await a.click(`${footer} button[aria-label="Pause"]`);
        for (const page of pages) {
          await page.poll(
            `!!document.querySelector(${
              q(`${footer} button[aria-label="Play"]:enabled`)
            })`,
          );
        }
      },
    );
    await step(
      'Seek reaches both rendered timelines while save remains held',
      async () => {
        await range(a, seek, 0.25);
        for (const page of pages) {
          await page.poll(
            `+document.querySelector(${
              q(seek)
            })?.getAttribute('aria-valuenow') >= 40000`,
          );
        }
      },
    );
    await step(
      'Two successive volume choices reach both rendered controls',
      async () => {
        for (const fraction of [0.46, 0.71]) {
          await range(a, volume, fraction);
          for (const page of pages) {
            await page.poll(
              `+document.querySelector(${
                q(volume)
              })?.getAttribute('aria-valuenow') === ${
                Math.round(fraction * 100)
              }`,
            );
          }
        }
      },
    );
    await step(
      'Speaker selection completes without a disabled manager after admission',
      async () => {
        await a.click(
          '#now-playing button[aria-label="Manage AirPlay speakers"]',
        );
        await a.clickElement(
          `[...document.querySelectorAll('.managed-speaker')].find(el => el.textContent.includes('Proof Room 2'))?.querySelector('button.secondary-action')`,
          'Attach Proof Room 2',
        );
        await a.poll(
          `[...document.querySelectorAll('.managed-speaker')].some(el => el.textContent.includes('Proof Room 2') && [...el.querySelectorAll('button')].some(b => b.textContent.trim() === 'Detach' && !b.disabled))`,
        );
        await a.click('dialog:modal button[aria-label="Close dialog"]');
        await text(b, '.speaker-rooms', 'Proof Room 2');
      },
    );
    await step(
      'The queue reopens and moving an entry is followed by the other page',
      async () => {
        await a.click(queue);
        await openQueue(a);
        await a.click(
          '#now-playing .queue-row:last-child button[aria-label^="Queue actions for"]',
        );
        await a.click('.queue-row-menu:popover-open button', 'Move up');
        for (const page of pages) {
          await text(
            page,
            '#now-playing .queue-row:first-child',
            episodeTitle,
          );
        }
        for (const page of pages) await readyControls(page);
      },
    );
    await step(
      'Library shows its songs, player remains usable, and health answers before release',
      async () => {
        await loadSongs(a, songs);
        await a.click(queue);
        await openQueue(a);
        await readyControls(a);
        const response = await fetch(`${origin}/_/health`, {
          signal: hangGuard(),
        });
        assert(response.ok);
        assert((await response.json()).ok);
        assert(!released);
      },
    );
    await step(
      'A final Pause fixes the chosen seek for durable comparison',
      async () => {
        // Seeking intentionally starts playback. Pause again before comparing an
        // exact durable position rather than a moving wall-clock projection.
        await a.click(`${footer} button[aria-label="Pause"]`);
        for (const page of pages) {
          await page.poll(
            `!!document.querySelector(${
              q(`${footer} button[aria-label="Play"]:enabled`)
            })`,
          );
        }
      },
    );
    const latest = (await api<{ player: PlayerDetails }>(playerPath)).player;
    const latestQueue = await api<QueuePage>(`${playerPath}/queue?view=all`);
    assertEquals(
      await b.evaluate(`window.diskProof.requests.filter(r =>
        r.method !== 'GET' && new URL(r.url).pathname.includes('/players/'))`),
      [],
      'The prefixed observer did not send a command or need a visibility correction',
    );
    proof.push({
      event: 'before-release',
      latest,
      latestQueue,
      browsers: await Promise.all(
        pages.map((page) => page.evaluate('window.diskProof')),
      ),
    });
    saveProof();
    // The picker of the prefixed page was open all the time and read again after
    // each change, so this proves that the disk was really held until here.
    assertEquals(await answersWhileHeld(b, '/now-playing'), []);
    await text(b, '.household-playing', 'Loading...');
    released = true;
    proof.push({ event: 'release' });
    await server.release();
    await step('Now playing completes after release', async () => {
      await text(b, '.household-playing .household-track', created.name);
      for (const page of pages) {
        await page.poll('window.diskProof.requests.every(r => r.settled)');
        await songsShown(page, songs);
      }
    });
    const restoredState = async function restoredState() {
      for (const [index, page] of pages.entries()) {
        await navigate(page, index ? '/music' : '', created.name, true);
        if (latest.current?.kind === 'song') {
          await text(page, '.playback-title', latest.current.song.label);
          await coverFor(page, latest.current.song.id);
        }
        await page.poll(
          `+document.querySelector(${
            q(volume)
          })?.getAttribute('aria-valuenow') === ${latest.volume}`,
        );
        const currentIndex = latestQueue.items.findIndex((item) =>
          item.entryId === latest.current?.entryId
        );
        assertEquals(
          await page.evaluate(
            `[...document.querySelectorAll('#now-playing .queue-row')].map(el => el.dataset.entry)`,
          ),
          latestQueue.items.slice(currentIndex + 1).map((item) => item.entryId),
        );
        await page.poll(
          `!!document.querySelector(${
            q(`${footer} button[aria-label="Play"]:enabled`)
          })`,
        );
        await text(page, '.speaker-rooms', 'Proof Room 2');
      }
      const after = (await api<{ player: PlayerDetails }>(playerPath)).player;
      const afterQueue = await api<QueuePage>(`${playerPath}/queue?view=all`);
      assertEquals(after.volume, 71, 'Latest chosen volume, not held 32');
      assertEquals(after.current?.entryId, latest.current?.entryId);
      assertEquals(after.speakers.map((s) => s.id).sort(), speakers.toSorted());
      assertEquals(
        afterQueue.items.map((i) => i.entryId),
        latestQueue.items.map((i) => i.entryId),
      );
      assert(after.positionMs >= 40000, 'Latest chosen seek survives');
      assertEquals(after.state, 'paused');
    };
    await step(
      'Both full page reloads retain the latest choices',
      restoredState,
    );
    // Listener shutdown joins upgraded connections. Detach clients first,
    // then navigate the same pages back after the server has restarted.
    for (const page of pages) {
      await page.send('Page.navigate', { url: 'about:blank' });
    }
    await step('The server shuts down cleanly before restart', async () => {
      assert(
        await server!.shutdown(),
        'Server required forced exit after shutdown wait',
      );
    });
    server = await start();
    await step(
      'Server restart restores the latest choices, not the held snapshot',
      restoredState,
    );
    for (const page of pages) assertEquals(page.exceptions, []);
  } finally {
    if (!released) await server?.release().catch(() => {});
    proof.push({
      event: 'final-renderer-observations',
      browsers: await Promise.all(pages.map((page) =>
        page.evaluate(`({
          title: document.querySelector('.playback-title')?.textContent,
          images: [...document.querySelectorAll('#now-playing .artwork-cover')].map(el => ({
            src: el.src, complete: el.complete, width: el.naturalWidth,
            rect: el.getBoundingClientRect().toJSON()
          })),
          queue: [...document.querySelectorAll('#now-playing .queue-row')].map(el => el.textContent),
          probe: window.diskProof
        })`).catch(String)
      )),
    });
    saveProof();
    removeEventListener('unhandledrejection', observeUnhandled);
    removeEventListener('error', observeUnhandled);
    if (receipt) {
      console.log(`HELD-DISK RECEIPT ${receipt}`);
      await Deno.copyFile(`${root}/server.log`, `${receipt}.server.log`).catch(
        () => {},
      );
    }
    await cleanupBrowserFixture(
      root,
      ingress,
      () => browser?.close(),
      () => observer?.close(),
      () => server?.shutdown(),
      ...stops.reverse(),
      () => feed?.shutdown(),
    );
  }
});

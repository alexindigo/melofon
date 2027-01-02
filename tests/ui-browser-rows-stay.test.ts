import { assertEquals } from '@std/assert';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { lyricsCollectionHash } from '../src/lyrics.ts';
import { scanLibrary } from '../src/scan.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { lookupLyrics } from './helpers/lyrics-lookup.ts';
import { reservePorts } from './helpers/ports.ts';
import { tagged } from './helpers/tagged.ts';
import { videoFixture } from './helpers/video-fixture.ts';
import { hangGuard } from './helpers/http.ts';

const q = JSON.stringify;
const origin = 'http://melofon.home';
const admin = { username: 'rows-admin', password: 'rows-password' };
type Browser = Awaited<ReturnType<typeof chromium>>;

interface Case {
  /** The list, and the control in it which a person presses. */
  name: string;
  route: string;
  control: string;
  /** The answer which refreshes the list. */
  read: RegExp;
  /** Brings the control on screen. */
  open?(page: Browser): Promise<void>;
  /** Changes the data; otherwise the page only connects again. */
  change?(): Promise<void>;
}

async function send<T>(
  method: string,
  path: string,
  key: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${origin}/api/v1${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      ...(key && { Authorization: `Bearer ${key}` }),
    },
    body: body === undefined ? undefined : q(body),
    signal: hangGuard(),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text}`);
  return JSON.parse(text || 'null');
}

async function until(page: Browser, selector: string): Promise<void> {
  await page.poll(`!!document.querySelector(${q(selector)})`);
}

/** Some lists are drawn from more than one read. */
async function readsOver(page: Browser): Promise<void> {
  await page.poll(`new Promise(resolve => {
    const before = window.reads.length;
    setTimeout(() => resolve(window.reads.length === before), 300);
  })`);
}

async function showAlbums(page: Browser, view: string): Promise<void> {
  await until(page, 'select[aria-label="Sort albums"]');
  await page.evaluate(`(() => {
    const sort = document.querySelector('select[aria-label="Sort albums"]');
    sort.value = 'name';
    sort.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await page.click(`button[aria-label=${q(view)}]`);
}

/** Records what a press and its release reach. The click itself does nothing,
 * so that no case changes the data of the next one. */
const recorder = `(() => {
  const socket = window.WebSocket;
  window.sockets = [];
  window.WebSocket = class extends socket {
    constructor(...args) { super(...args); window.sockets.push(this); }
  };
  const fetch = window.fetch.bind(window);
  window.reads = [];
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const path = url.pathname.split('/api/v1')[1] ?? '';
    const response = await fetch(input, init);
    const json = response.json.bind(response);
    response.json = async () => { const value = await json(); window.reads.push(path); return value; };
    return response;
  };
  for (const type of ['pointerdown', 'pointerup', 'click']) {
    window.addEventListener(type, event => {
      if (!window.pressed) return;
      window.hits.push([type, window.pressed.contains(event.target)]);
      if (type === 'click') { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
  }
})()`;

async function pressThroughRefresh(page: Browser, test: Case) {
  await page.evaluate(`window.pressed = null; location.hash = ${q('#/')};`);
  await page.evaluate(`location.hash = ${q(test.route)}`);
  await test.open?.(page);
  await until(page, test.control);
  await readsOver(page);
  const at = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${q(test.control)});
    node.scrollIntoView({ block: 'nearest' });
    window.hits = [];
    window.reads.length = 0;
    window.box = node.getBoundingClientRect().toJSON();
    const x = Math.round(window.box.x + Math.min(window.box.width, 40) / 2);
    const y = Math.round(window.box.y + window.box.height / 2);
    if (!node.contains(document.elementFromPoint(x, y))) throw Error('not hit-testable');
    window.pressed = node;
    window.controls = [...document.querySelectorAll('a, button, input, select, option')];
    return { x, y };
  })()`);
  const mouse = (type: string, buttons: number) =>
    page.send('Input.dispatchMouseEvent', {
      ...at,
      type,
      button: 'left',
      buttons,
      clickCount: 1,
    });
  try {
    await mouse('mousePressed', 1);
    if (test.change) await test.change();
    else {
      await page.evaluate('window.sockets.forEach(socket => socket.close())');
    }
    await page.poll(
      `window.reads.some(path => new RegExp(${
        q(test.read.source)
      }).test(path))`,
    );
    await readsOver(page);
    await page.evaluate(
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    );
    const kept = await page.evaluate(`({
      sameControl: document.querySelector(${
      q(test.control)
    }) === window.pressed,
      moved: [
        Math.round(window.pressed.getBoundingClientRect().x - window.box.x),
        Math.round(window.pressed.getBoundingClientRect().y - window.box.y),
      ],
      replaced: window.controls.filter(control => !control.isConnected).map(control =>
        control.tagName + ' ' + (control.getAttribute('aria-label') || control.textContent).trim()),
    })`);
    await mouse('mouseReleased', 0);
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 50))');
    assertEquals(
      { ...kept as object, hits: await page.evaluate('window.hits') },
      {
        sameControl: true,
        moved: [0, 0],
        // Not only the pressed one: every control of the page is the same.
        replaced: [],
        hits: [['pointerdown', true], ['pointerup', true], ['click', true]],
      },
    );
  } finally {
    await page.evaluate('window.pressed = null');
  }
}

Deno.test({
  name: 'WebUI browser: a press in a list survives a refresh of the list',
  ignore: await browserTestsIgnored(),
}, async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-rows-stay-' });
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  let store!: Awaited<ReturnType<typeof openStore>>;
  try {
    for (const n of [1, 2, 3]) {
      const folder = `${root}/media/Folder ${n}`;
      await Deno.mkdir(folder, { recursive: true });
      for (const track of [1, 2]) {
        await tagged(`${folder}/${track}.mp3`, {
          TIT2: `Common song ${n}.${track}`,
          TPE1: `Artist ${n}`,
          TPE2: `Artist ${n}`,
          TALB: `Album ${n}`,
          TCON: `Genre ${n}`,
          TRCK: '1',
          TPOS: String(track),
        });
      }
    }
    await videoFixture(`${root}/media/clip.mkv`, 320, 180, 1, 25, 'h264');
    await Deno.mkdir(`${root}/more`);
    // The scan suggests to clean up both the title and the genre.
    await tagged(`${root}/more/other.mp3`, {
      TIT2: 'River Song (4K)',
      TPE1: 'The Paper Lanterns',
      TALB: 'Paper Boats',
      TCON: 'People & Blogs',
    });
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'rows-stay-test-secret',
        MELOFON_USER: admin.username,
        MELOFON_PASSWORD: admin.password,
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: origin,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
      async openStore(...args) {
        store = await openStore(...args);
        const libraries = createLibraries(store);
        await libraries.add('Music', `${root}/media`);
        await libraries.add('More', `${root}/more`);
        await scanLibrary(store);
        return store;
      },
    });
    const library = createLibrary(store);
    const songs = (await library.listSongs({ offset: 0, size: 10 }))
      .filter((song) => song.title?.startsWith('Common'));
    const [song] = songs;
    const about = {
      entityType: 'song' as const,
      entityId: song.id,
      libraryId: song.libraryId!,
      confidence: 'medium' as const,
    };
    const [lyrics] = await store.candidates.addCandidates([{
      ...about,
      kind: 'lyrics',
      source: 'fixture',
      origin: 'https://provenance.invalid/fixture',
      imageHash: await lyricsCollectionHash(lookupLyrics),
      imageExt: 'lyrics',
      details: {
        lyrics: JSON.parse(q({ origin: 'fixture', entries: lookupLyrics })),
      },
    }]);

    const connection = ingress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
    );
    await connection.start();
    const signIn = async (deviceName: string) =>
      (await send<{ key: string }>('POST', '/session', '', {
        ...admin,
        deviceName,
        use: 'bearer',
      })).key;
    const key = await signIn('First device');
    const [list] = await Promise.all(
      ['First list', 'Second list'].map(async (name) =>
        (await send<{ playlist: { id: string } }>('POST', '/playlists', key, {
          name,
          songIds: songs.map(({ id }) => id),
        })).playlist
      ),
    );

    const page = browser = await chromium();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: recorder,
    });
    await page.send('Page.navigate', { url: `${origin}/` });
    await until(page, '.sign-in');
    for (const [name, text] of Object.entries(admin)) {
      await page.click(`.sign-in [name="${name}"]`);
      await page.send('Input.insertText', { text });
    }
    await page.click('.sign-in button[type=submit]');
    await until(page, '.playback-bar');

    const main = 'main.main-region';
    const details = `${main} .song-table button[aria-label^="Details for"]`;
    const playlist = `nav[aria-label="Playlists"] a[href^="#/playlists/"]`;
    const cases: Case[] = [
      {
        name: 'devices, when another one signs in',
        route: '#/settings/sessions',
        control: 'ul[aria-label="Signed-in devices"] button',
        read: /^\/me\/sessions$/,
        change: async () => void await signIn('Another device'),
      },
      {
        name: 'users',
        route: '#/settings/users',
        control: 'section[aria-label="User accounts"] tbody a',
        read: /^\/admin\/users$/,
      },
      {
        name: 'protocol hats',
        route: '#/settings/hats',
        control: 'section[aria-label="Protocol hats"] li button:enabled',
        read: /^\/admin\/hats$/,
      },
      {
        name: 'lookup plugins',
        route: '#/settings/plugins',
        control: 'section[aria-label="Lookup plugins"] li a',
        read: /^\/admin\/plugins$/,
      },
      {
        name: 'fields of a tag fix',
        route: '#/settings/proposals?filter=tags',
        control: 'input[aria-label="Apply Title"]',
        read: /^\/admin\/proposals$/,
        open: async (page) => await page.click('.tag-fix-choose'),
      },
      {
        name: 'lyrics variants of a suggestion',
        route: `#/settings/proposals/${lyrics.id}`,
        control: '.proposal-variant input',
        read: /^\/admin\/proposals\//,
      },
      {
        name: 'playlists in the sidebar',
        route: '#/library/genres',
        control: playlist,
        read: /^\/playlists$/,
      },
      {
        name: 'playlists',
        route: '#/playlists',
        control: `${main} .collection-row a`,
        read: /^\/playlists$/,
      },
      {
        name: 'playlists to add a song to',
        route: '#/library/songs',
        control: 'dialog[open] input[name=destination]',
        read: /^\/playlists$/,
        async open(page) {
          await page.click(
            `${main} .song-table button[aria-label^="Actions for"]`,
          );
          await page.click(
            '.surface-popover:popover-open button',
            'Add to playlist...',
          );
        },
      },
      {
        name: 'genres',
        route: '#/library/genres',
        control: `${main} .catalog-directory a`,
        read: /^\/genres$/,
      },
      {
        name: 'folders',
        route: `#/library/folders?library=${song.libraryId}`,
        control: `${main} .folder-entries a`,
        read: /^\/folders$/,
      },
      {
        name: 'artists',
        route: '#/library/artists',
        control: `${main} .artist-card-link`,
        read: /^\/artists$/,
      },
      {
        name: 'albums of an artist',
        route: `#/library/artists/${song.artistId}`,
        control: `${main} .album-cover-link`,
        read: /^\/artists\/[^/]+\/albums$/,
      },
      {
        name: 'albums as covers',
        route: '#/library/albums',
        control: `${main} .album-cover-link`,
        read: /^\/albums$/,
        open: (page) => showAlbums(page, 'Artwork'),
      },
      {
        name: 'albums as a table',
        route: '#/library/albums',
        control: `${main} .album-table-main a`,
        read: /^\/albums$/,
        open: (page) => showAlbums(page, 'List'),
      },
      {
        name: 'songs',
        route: '#/library/songs',
        control: details,
        read: /^\/songs$/,
      },
      {
        name: 'search results',
        route: '#/search?q=Common',
        control: details,
        read: /^\/search$/,
      },
      {
        name: 'songs of an album',
        route: `#/library/albums/${song.albumId}`,
        control: details,
        read: /^\/albums\/[^/]+$/,
      },
      {
        name: 'songs of a playlist',
        route: `#/playlists/${list.id}`,
        control: `${main} .song-table button[aria-label^="Remove "]`,
        read: /^\/playlists\/[^/]+\/songs$/,
      },
      {
        name: 'videos',
        route: '#/videos',
        control: `${main} .video-card-link`,
        read: /^\/videos$/,
      },
    ];
    const failed: string[] = [];
    for (const test of cases) {
      const ok = await t.step(
        test.name,
        () => pressThroughRefresh(page, test),
      );
      if (!ok) failed.push(test.name);
    }
    assertEquals(failed, []);
    assertEquals(page.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      ingress,
      () => browser?.close(),
      () => server?.shutdown(),
    );
  }
});

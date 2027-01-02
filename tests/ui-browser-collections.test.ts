import { assert, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import dgram from 'node:dgram';
import { dnsQuestions } from '../src/mdns.ts';
import { startServer } from '../src/server.ts';
import type { Share } from '../web/src/protocol/types.ts';
import type {
  Episode,
  PlayerDetails,
  PlayerSummary,
  Playlist,
  Podcast,
  QueuePage,
  RadioStation,
  Song,
} from '../web/src/protocol/types.ts';
import type { VideoDiscovery } from '../web/src/protocol/video.ts';
import {
  browserCommand,
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { browserHold, waitForBrowser } from './helpers/browser-wait.ts';
import { until, wave } from './helpers/concurrent-playback.ts';
import { reservePorts } from './helpers/ports.ts';
import { startFakeRaop } from './helpers/fake-raop.ts';
import { decodeReceiverAudio } from './helpers/raop-audio-consumer.ts';
import { pcmOrigin } from '../src/pcm-origin.ts';
import { airplayAnswer } from './mdns-builder.ts';
import {
  failedProgressFloorUpperBound,
  type ProgressClockSample,
} from './helpers/podcast-progress-clock.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const prefix = '/music';
const apiRoot = `${prefix}/api/v1`;
const q = JSON.stringify;
const main = 'main.main-region';
const sidebar = 'nav[aria-label="Playlists"]';
const modal = 'dialog[open]';
const menu = '.surface-popover:popover-open';

async function capture(browser: Browser, screen: string) {
  const output = Deno.env.get('MELOFON_COLLECTION_SCREENSHOTS');
  if (!output) return;
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const dismiss = 'button[aria-label="Dismiss notice"]';
  if (await browser.evaluate(`!!document.querySelector(${q(dismiss)})`)) {
    await click(browser, dismiss);
  }
  await browser.evaluate(`new Promise(resolve => {
    document.querySelector('.catalog-scroll')?.scrollTo(0, 0);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)));
  })`);
  const png = await browser.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
  });
  await Deno.writeFile(`${output}/${screen}.png`, decodeBase64(png.data));
}

async function resize(browser: Browser, width: number, height: number) {
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await browser.poll(`innerWidth === ${width} && innerHeight === ${height}`);
}

/** Every row button must lie inside its cell and the screen, and take a click. */
async function verifySongActions(browser: Browser, table: string) {
  const results: Record<number, unknown> = {};
  const widths = [1920, 1024, 390, 320, 1440];
  for (const width of widths) {
    await resize(browser, width, 900);
    results[width] = await browser.evaluate(`(() => {
      const table = document.querySelector(${q(table)});
      const port = table.closest('.catalog-scroll').getBoundingClientRect();
      const buttons = [...table.querySelectorAll('.song-actions > button')];
      const unreachable = buttons.filter(button => {
        // Scrolling to the button itself would also scroll a cell that clips it.
        button.closest('tr').scrollIntoView({ block: 'center' });
        const box = button.getBoundingClientRect();
        const cell = button.closest('td').getBoundingClientRect();
        const inside = [cell, port].every(area =>
          box.left >= area.left - 0.5 && box.right <= area.right + 0.5);
        const hit = document.elementFromPoint(
          box.left + box.width / 2, box.top + box.height / 2);
        return !box.width || !inside || !button.contains(hit);
      }).map(button => button.getAttribute('aria-label'));
      const titles = [...table.querySelectorAll('tbody tr:first-child .line-label')]
        .filter(label => label.getClientRects().length)
        .map(label => label.closest('th, td').getBoundingClientRect().width);
      return {
        hasButtons: buttons.length > 0,
        unreachable,
        evenTitles: titles.length > 1 && titles[0] > 0 &&
          titles.every(width => Math.abs(width - titles[0]) <= 1),
      };
    })()`);
  }
  const expected = { hasButtons: true, unreachable: [], evenTitles: true };
  assertEquals(
    results,
    Object.fromEntries(widths.map((width) => [width, expected])),
    table,
  );
}

async function detailBack(browser: Browser, section: string) {
  const selector = `${main} a[href="#/${section}"]`;
  assertEquals(
    await browser.evaluate(`(() => {
    const links = document.querySelectorAll(${q(selector)});
    const link = links[0];
    const title = document.querySelector('.screen-header h1');
    const icon = link?.querySelector('svg[aria-hidden="true"]');
    if (links.length !== 1 || !icon || !title) return false;
    const back = link.getBoundingClientRect();
    const heading = title.getBoundingClientRect();
    return !!link.closest('.screen-header') &&
      Math.abs(back.left - heading.left) < 1 && back.bottom <= heading.top &&
      icon.getBoundingClientRect().left === back.left &&
      link.textContent.trim() === ${q(`All ${section}`)};
  })()`),
    true,
    `All ${section} is a chevron link above and aligned with the title`,
  );
  await click(browser, selector);
  await browser.poll(`location.hash === ${q(`#/${section}`)}`);
}

async function point(browser: Browser, selector: string) {
  return await browser.evaluate<{ x: number; y: number }>(`(() => {
    const target = document.querySelector(${q(selector)});
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const box = target.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (!target.contains(hit)) throw Error('Not hit-testable: ' + ${
    q(selector)
  } + ' at ' + x + ',' + y + '; hit=' + hit?.outerHTML.slice(0, 200)
    + '; open dialog=' + document.querySelector('dialog[open] h2')?.textContent);
    return { x, y };
  })()`);
}

async function click(browser: Browser, selector: string) {
  await browser.click(selector);
}

async function button(browser: Browser, scope: string, text: string) {
  await browser.click(`${scope} button`, text);
}

async function fill(
  browser: Browser,
  scope: string,
  name: string,
  text: string,
) {
  const field = `${scope} [name="${name}"]`;
  await click(browser, field);
  await browser.evaluate(`document.querySelector(${q(field)}).select()`);
  if (text) await browser.send('Input.insertText', { text });
  else {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await browser.send('Input.dispatchKeyEvent', {
        type,
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
    }
  }
  await browser.poll(
    `document.querySelector(${q(field)})?.value === ${q(text)}`,
  );
}

async function read<T>(
  browser: Browser,
  path: string,
  root = apiRoot,
): Promise<T> {
  return await browser.evaluate<T>(
    `fetch(${q(`${root}${path}`)}).then(async r => {
    if (!r.ok) throw Error(r.status + ' ' + ${q(path)});
    return await r.json();
  })`,
  );
}

async function waitForSavedQueue(browser: Browser, ids: string[]) {
  await browser.poll(
    `fetch(${
      q(`${apiRoot}/me/queue`)
    }).then(r => r.json()).then(d => JSON.stringify(d.queue?.songIds) === ${
      q(JSON.stringify(ids))
    })`,
  );
}

async function heading(browser: Browser, title: string) {
  await browser.poll(
    `document.getElementById('screen-heading')?.textContent === ${q(title)}`,
  );
}

async function expectOrder(
  browser: Browser,
  ids: string[],
  labels: string[],
  root = apiRoot,
) {
  await browser.poll(
    `JSON.stringify([...document.querySelectorAll('[aria-label="Playlist tracks"] tbody tr button[aria-label^="Reorder "]')].map(b => b.getAttribute('aria-label'))) === ${
      q(JSON.stringify(
        labels.map((s, i) => `Reorder ${s} at position ${i + 1}`),
      ))
    }`,
  );
  const id = await browser.evaluate<string>(
    'decodeURIComponent(location.hash.split("/").at(-1))',
  );
  assertEquals(
    (await read<{ songs: Song[] }>(
      browser,
      `/playlists/${encodeURIComponent(id)}/songs`,
      root,
    )).songs.map((s) => s.id),
    ids,
  );
}

async function seedTracks(
  root: string,
  titles = ['First Light', 'Afterglow'],
) {
  const media = `${root}/media`;
  await Deno.mkdir(media);
  for (const [index, title] of titles.entries()) {
    const result = await browserCommand('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${220 + index * 110}:duration=2`,
      '-metadata',
      'artist=Paper Observatory',
      '-metadata',
      'album=Daybreak',
      '-metadata',
      `title=${title}`,
      '-metadata',
      `track=${index + 1}`,
      `${media}/${title}.flac`,
    ], { root });
    assert(result.success, new TextDecoder().decode(result.stderr));
  }
}

async function namePlaylist(browser: Browser, name: string, comment: string) {
  await fill(browser, modal, 'name', name);
  await fill(browser, modal, 'comment', comment);
  await click(browser, `${modal} button[type=submit]`);
}

async function addToPlaylist(browser: Browser, label: string) {
  await click(browser, `${main} button[aria-label="Actions for ${label}"]`);
  await button(browser, menu, 'Add to playlist...');
  await click(browser, `${modal} input[name=destination]`);
  await click(browser, `${modal} button[type=submit]`);
  await browser.poll(`!document.querySelector(${q(modal)})`);
}

async function dragDown(browser: Browser, grip: string, target: string) {
  const start = await point(browser, grip);
  const end = await point(browser, target);
  await browser.send('Input.dispatchMouseEvent', {
    ...start,
    type: 'mousePressed',
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  try {
    for (const step of [0.2, 0.5, 0.8, 1, 1]) {
      await browser.send('Input.dispatchMouseEvent', {
        x: start.x + (end.x - start.x) * step,
        y: start.y + (end.y - start.y) * step,
        type: 'mouseMoved',
        button: 'left',
        buttons: 1,
      });
    }
  } finally {
    await browser.send('Input.dispatchMouseEvent', {
      ...end,
      type: 'mouseReleased',
      button: 'left',
      clickCount: 1,
    });
  }
}

const ignore = await browserTestsIgnored();

for (const mount of ['', '/music']) {
  Deno.test({
    name: `WebUI browser: stale playlist removal at ${mount}/`,
    ignore,
  }, async () => {
    const root = await Deno.makeTempDir({
      prefix: 'melofon-browser-playlist-conflict-',
    });
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    const api = `${mount}/api/v1`;
    const username = 'playlist-admin';
    const password = 'browser-playlist-password';
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let firstSession: Browser | undefined;
    let secondSession: Browser | undefined;
    async function signIn(browser: Browser, hash = '') {
      await browser.send('Page.navigate', { url: `${origin}${mount}/${hash}` });
      await fill(browser, '.sign-in', 'username', username);
      await fill(browser, '.sign-in', 'password', password);
      await click(browser, '.sign-in button[type=submit]');
      await browser.poll(`!!document.querySelector(${q(sidebar)})`);
    }
    try {
      await seedTracks(root);
      ports.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'browser-playlist-disposable-secret',
          MELOFON_USER: username,
          MELOFON_PASSWORD: password,
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${mount}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      const fixtureIngress = ingress = browserIngress(
        `http://127.0.0.1:${port}`,
        root,
      );
      await fixtureIngress.start();
      const a = firstSession = await chromium();
      const b = secondSession = await chromium();
      // Model delivery lag in A only. The server still processes B's write and
      // A's DELETE normally; record the real status and query from A's fetch.
      await a.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `{
        window.playlistDeletes = [];
        window.WebSocket = class extends window.WebSocket {
          constructor(...args) {
            super(...args);
            this.addEventListener('message', event => {
              if (window.holdPlaylistEvents) event.stopImmediatePropagation();
            });
          }
        };
        const fetchNative = window.fetch;
        window.fetch = async (input, options) => {
          const response = await fetchNative(input, options);
          const url = new URL(response.url);
          if (options?.method === 'DELETE' && url.searchParams.has('indexes')) {
            window.playlistDeletes.push([response.status, url.searchParams.get('expectedVersion')]);
          }
          return response;
        };
      }`,
      });
      await signIn(a);
      await write(a, '/admin/libraries', 'POST', {
        name: 'Music',
        path: `${root}/media`,
      }, api);
      await a.poll(
        `fetch(${
          q(`${api}/songs`)
        }).then(r => r.json()).then(d => d.songs?.length === 2)`,
      );
      const { songs } = await read<{ songs: Song[] }>(a, '/songs', api);
      const first = songs.find((song) => song.label === 'First Light')!;
      const second = songs.find((song) => song.label === 'Afterglow')!;
      assert(first && second);
      const { playlist } = await write<{ playlist: Playlist }>(
        a,
        '/playlists',
        'POST',
        {
          name: 'Two sessions',
          songIds: [first.id, second.id],
        },
        api,
      );
      const hash = `#/playlists/${encodeURIComponent(playlist.id)}`;
      await a.evaluate(`location.hash = ${q(hash)}`);
      await signIn(b, hash);
      await heading(a, 'Two sessions');
      await heading(b, 'Two sessions');
      await expectOrder(
        a,
        [first.id, second.id],
        [first.label, second.label],
        api,
      );
      await a.evaluate('window.holdPlaylistEvents = true');

      await click(b, 'button[aria-label="Reorder Afterglow at position 2"]');
      for (const type of ['rawKeyDown', 'keyUp']) {
        await b.send('Input.dispatchKeyEvent', {
          type,
          key: 'ArrowUp',
          code: 'ArrowUp',
          windowsVirtualKeyCode: 38,
        });
      }
      await expectOrder(
        b,
        [second.id, first.id],
        [second.label, first.label],
        api,
      );
      await click(a, 'button[aria-label="Remove First Light at position 1"]');
      await a.poll(
        `document.querySelector(${
          q(`${main} [role="alert"]`)
        })?.textContent === 'The playlist changed on another device; your change was not applied.'`,
      );
      await expectOrder(
        a,
        [second.id, first.id],
        [second.label, first.label],
        api,
      );
      assertEquals(await a.evaluate('window.playlistDeletes'), [[409, '0']]);

      await click(a, 'button[aria-label="Remove First Light at position 2"]');
      await expectOrder(a, [second.id], [second.label], api);
      assertEquals(await a.evaluate('window.playlistDeletes'), [[409, '0'], [
        204,
        '1',
      ]]);
      await button(a, main, 'Edit playlist');
      await fill(a, modal, 'name', 'My draft');
      await write(b, `/playlists/${playlist.id}`, 'PATCH', {
        name: 'Other session edit',
        expectedVersion: 2,
      }, api);
      await button(a, modal, 'Save playlist');
      await a.poll(
        `document.querySelector(${
          q(`${modal} [role="alert"]`)
        })?.textContent.includes('Close and reopen this dialog')`,
      );
      assertEquals(
        await a.evaluate(
          `document.querySelector(${q(`${modal} input[name="name"]`)}).value`,
        ),
        'My draft',
      );
      assert(
        await a.evaluate(
          `document.querySelector(${
            q(`${modal} button[type="submit"]`)
          }).disabled`,
        ),
      );
      await heading(a, 'Other session edit');
      await a.evaluate('window.confirm = () => true');
      await button(a, modal, 'Cancel');
      await button(a, main, 'Edit playlist');
      assertEquals(
        await a.evaluate(
          `document.querySelector(${q(`${modal} input[name="name"]`)}).value`,
        ),
        'Other session edit',
      );
      await fill(a, modal, 'name', 'Reviewed edit');
      await button(a, modal, 'Save playlist');
      await heading(a, 'Reviewed edit');
      assertEquals([...a.exceptions, ...b.exceptions], []);
    } finally {
      await cleanupBrowserFixture(
        root,
        ingress,
        function closeFirstChromium() {
          return firstSession?.close();
        },
        function closeSecondChromium() {
          return secondSession?.close();
        },
        function shutDownMelofon() {
          return server?.shutdown();
        },
      );
    }
  });
}

Deno.test({
  name:
    'WebUI browser: download attachments, share CRUD and plain-HTTP copy, and read-only controls',
  ignore,
}, async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-sharing-' });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let fixtureIngress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  const native = '/api/v1';
  try {
    await seedTracks(root);
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-sharing-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: origin,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const ingress = fixtureIngress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
    );
    await ingress.start();
    const page = browser = await chromium();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const signIn = async (username: string) => {
      await fill(page, '.sign-in', 'username', username);
      await fill(page, '.sign-in', 'password', 'browser-collections-password');
      await click(page, '.sign-in button[type=submit]');
    };
    await page.send('Page.navigate', { url: `${origin}/#/library/songs` });
    await signIn('collections-admin');
    await heading(page, 'Songs');
    assertEquals(await page.evaluate('isSecureContext'), false);
    await write(page, '/admin/settings', 'PATCH', {
      changes: [{ key: 'sharing.enabled', value: true }],
    }, native);
    await write(page, '/admin/libraries', 'POST', {
      name: 'Music',
      path: `${root}/media`,
    }, native);
    const actions = `${main} button[aria-label="Actions for First Light"]`;
    const download = `${menu} a[download]`;
    await click(page, actions);
    await click(page, `${menu} input[type="checkbox"]:not(:disabled)`);
    await page.poll(
      `document.querySelector(${q(download)})?.search === '?id3=v2.3'`,
    );
    await page.poll(
      `fetch('/api/v1/me/preferences').then(r => r.json()).then(d => d.preferences?.['ui.downloadId3'] === 'v2.3')`,
    );
    const attachment = async (signature: string, file: string) => {
      const proof = await page.evaluate<
        {
          url: string;
          code: number;
          signature: string;
          disposition: string;
          bytes: number;
        }
      >(`(async () => {
        const url = document.querySelector(${q(download)}).href;
        const res = await fetch(url);
          const bytes = new Uint8Array(await res.arrayBuffer());
          return {url, code: res.status, signature: String.fromCharCode(...bytes.subarray(0, 4)), disposition: res.headers.get('Content-Disposition'), bytes: bytes.length};
      })()`);
      assertEquals(proof.code, 200);
      assertEquals(proof.signature, signature);
      assert(
        proof.disposition.includes('attachment') &&
          proof.disposition.includes(file),
      );
      assert(proof.bytes > 0);
      assertEquals(new URL(proof.url).search, '?id3=v2.3');
    };
    await attachment('fLaC', 'First Light.flac');
    await button(page, menu, 'Share...');
    await fill(page, modal, 'description', 'Evening listening link');
    const select = async (name: string, value: string) => {
      const input = `document.querySelector(${
        q(`${modal} select[name="${name}"]`)
      })`;
      await page.evaluate(
        `${input}.value = ${
          q(value)
        }; ${input}.dispatchEvent(new Event('change', {bubbles: true})); ${input}.dispatchEvent(new Event('input', {bubbles: true}))`,
      );
    };
    await select('expiry', 'never');
    await select('downloadable', 'yes');
    await button(page, modal, 'Create share');
    await button(page, modal, 'Copy link');
    await page.poll(
      `document.querySelector(${
        q(`${modal} [role="status"]`)
      })?.textContent === 'Link copied.'`,
    );
    const { shares: [share] } = await read<{ shares: Share[] }>(
      page,
      '/shares',
      native,
    );
    assertEquals([
      share.kind,
      share.description,
      share.expiresAtMs,
      share.isDownloadable,
    ], ['song', 'Evening listening link', null, true]);
    await button(page, modal, 'Done');
    const searchInput = 'input[name="query"]';
    await click(page, searchInput);
    for (const type of ['rawKeyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', {
        type,
        modifiers: 2,
        key: 'v',
        code: 'KeyV',
        windowsVirtualKeyCode: 86,
      });
    }
    await page.poll(
      `document.querySelector(${q(searchInput)}).value === ${q(share.url)}`,
    );
    await click(page, `${main} a[href^="#/library/albums/"]`);
    await heading(page, 'Daybreak');
    await click(page, `${main} button[aria-label="Actions for Daybreak"]`);
    await attachment('PK\u0003\u0004', 'Daybreak.zip');

    await page.evaluate(`location.hash = '#/settings'`);
    await click(page, 'a[href="#/settings/shares"]');
    await heading(page, 'Shares');
    await click(
      page,
      `${main} button[aria-label="Actions for Evening listening link"]`,
    );
    await button(page, menu, 'Edit share');
    await fill(page, modal, 'description', 'Updated listening link');
    await select('downloadable', 'no');
    await button(page, modal, 'Save changes');
    await click(
      page,
      `${main} button[aria-label="Actions for Updated listening link"]`,
    );
    assertEquals(
      (await read<{ share: Share }>(page, `/shares/${share.id}`, native)).share
        .isDownloadable,
      false,
    );
    await page.poll(`!!document.querySelector(${q(menu)})`);
    await write(page, `/shares/${share.id}`, 'PATCH', {
      description: 'Listening link from another tab',
    }, native);
    await page.poll(
      `!!document.querySelector(${
        q(`${main} button[aria-label="Actions for Listening link from another tab"]`)
      })`,
    );
    assertEquals(
      await page.evaluate(`!!document.querySelector(${q(menu)})`),
      true,
    );
    await button(page, menu, 'Delete share');
    await button(page, modal, 'Delete share');
    await page.poll(
      `document.querySelector(${
        q(main)
      })?.textContent.includes('No shares found.')`,
    );
    assertEquals(
      (await read<{ shares: Share[] }>(page, '/shares', native)).shares,
      [],
    );

    const { songs: [song] } = await read<{ songs: Song[] }>(
      page,
      '/songs',
      native,
    );
    const { playlist } = await write<{ playlist: Playlist }>(
      page,
      '/playlists',
      'POST',
      {
        name: 'Read-only playlist',
        isPublic: true,
        songIds: [song.id],
      },
      native,
    );
    await write(page, '/admin/users', 'POST', {
      username: 'listener',
      password: 'browser-collections-password',
      role: 'user',
    }, native);
    await write(page, '/admin/settings', 'PATCH', {
      changes: [{ key: 'sharing.enabled', value: false }],
    }, native);
    await page.evaluate(`location.hash = '#/settings'`);
    await button(page, main, 'Sign out');
    // Downloads are always advertised by the current native server. Test an
    // otherwise real session whose discovery omits this optional feature.
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
      const fetchNative = window.fetch;
      window.fetch = async (...args) => {
        const res = await fetchNative(...args);
        if (res.ok && new URL(res.url).pathname === '/api/v1/server') {
          const body = await res.json();
          body.server.api.features = body.server.api.features.filter(f => f !== 'downloads');
          return new Response(JSON.stringify(body), { headers: res.headers });
        }
        return res;
      };
    }`,
    });
    await page.poll(`!!document.querySelector('.sign-in')`);
    await page.send('Page.navigate', {
      url: `${origin}/?feature-off#/playlists/${
        encodeURIComponent(playlist.id)
      }`,
    });
    await signIn('listener');
    await heading(page, 'Read-only playlist');
    const locked =
      `${main} button[aria-label^="Reorder"], ${main} button[aria-label^="Remove"], ${main} button[aria-label="Actions for Read-only playlist"]`;
    assertEquals(
      await page.evaluate(
        `!!document.querySelector(${q(locked)}) || document.querySelector(${
          q(main)
        }).textContent.includes('Edit playlist')`,
      ),
      false,
    );
    await click(page, 'a[href="#/library/songs"]');
    await click(page, actions);
    assertEquals(
      await page.evaluate(
        `!!document.querySelector(${q(download)}) || document.querySelector(${
          q(menu)
        }).textContent.includes('Share...')`,
      ),
      false,
    );
    await page.evaluate(`location.hash = '#/settings/shares'`);
    await heading(page, 'Settings');
    assertEquals(
      await page.evaluate(
        `!!document.querySelector('a[href="#/settings/shares"]')`,
      ),
      false,
    );
    assertEquals(page.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      fixtureIngress,
      function closeChromium() {
        return browser?.close();
      },
      function shutDownMelofon() {
        return server?.shutdown();
      },
    );
  }
});
Deno.test({
  name: 'WebUI browser: a playlist keeps drags, steps and removals',
  ignore,
}, async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-drag-' });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  try {
    await seedTracks(root, ['Air', 'Birch', 'Cedar', 'Dune', 'Elm']);
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-drag-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: `${origin}${prefix}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const proxy = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
    await proxy.start();
    const page = browser = await chromium();
    await resize(page, 1440, 900);
    // Holds the answers about the songs of the playlist, and its saves.
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const native = window.fetch;
        window.waiting = [];
        window.saves = 0;
        window.letGo = () => {
          window.held = '';
          for (const go of window.waiting.splice(0)) go();
        };
        window.fetch = async (input, init) => {
          const response = await native(input, init);
          if (!/playlists\\/[^/]+\\/songs$/.test(new URL(response.url).pathname) ||
            init?.other) return response;
          const kind = (init?.method ?? 'GET') === 'GET' ? 'reads' : 'saves';
          if (kind === 'saves') window.saves++;
          if (window.held === kind) {
            await new Promise(resolve => window.waiting.push(resolve));
          }
          return response;
        };
      })()`,
    });
    await page.send('Page.navigate', { url: `${origin}${prefix}/` });
    await fill(page, '.sign-in', 'username', 'collections-admin');
    await fill(page, '.sign-in', 'password', 'browser-collections-password');
    await click(page, '.sign-in button[type=submit]');
    await page.poll(`!!document.querySelector(${q(sidebar)})`);
    await write(page, '/admin/libraries', 'POST', {
      name: 'Music',
      path: `${root}/media`,
    });
    await page.poll(
      `fetch(${
        q(`${apiRoot}/songs`)
      }).then(r => r.json()).then(d => d.songs?.length === 5)`,
    );
    const { songs } = await read<{ songs: Song[] }>(page, '/songs');
    const idOf = (letter: string) =>
      songs.find(({ label }) => label.startsWith(letter))!.id;
    const { playlist } = await write<{ playlist: Playlist }>(
      page,
      '/playlists',
      'POST',
      { name: 'Trees', songIds: [...'ABCDE'].map(idOf) },
    );
    const songsPath = `${apiRoot}/playlists/${playlist.id}/songs`;
    await page.evaluate(`location.hash = ${q(`#/playlists/${playlist.id}`)}`);
    const row = (n: number, action = 'Reorder') =>
      `[aria-label="Playlist tracks"] tbody tr:nth-child(${n}) button[aria-label^="${action} "]`;
    const shows = (order: string) =>
      page.poll(
        `[...document.querySelectorAll('[aria-label="Playlist tracks"] tbody th')]
          .map(cell => cell.textContent.trim()[0]).join('') === ${q(order)}`,
      );
    const alert = `document.querySelector(${
      q(`${main} [role="alert"]`)
    })?.textContent ?? null`;
    const saved = async function saved(
      order: string,
      message: string | null = null,
    ) {
      await shows(order);
      await page.poll(
        `!window.waiting.length && fetch(${
          q(songsPath)
        }, { other: true }).then(r => r.json()).then(d =>
          JSON.stringify(d.songs.map(s => s.id)) === ${
          q(JSON.stringify([...order].map(idOf)))
        })`,
      );
      assertEquals(await page.evaluate(alert), message);
    };
    /** Another person sets this order. */
    const others = function others(order: string) {
      return page.evaluate(`fetch(${q(songsPath)}, {
        method: 'PATCH', other: true,
        headers: { 'Content-Type': 'application/json' },
        body: ${q(JSON.stringify({ songIds: [...order].map(idOf) }))}
      }).then(r => { if (!r.ok) throw Error('PATCH ' + r.status); })`);
    };
    const begin = async function begin() {
      await page.evaluate(`window.letGo()`);
      await others('BACDE');
      await shows('BACDE');
      await others('ABCDE');
      await shows('ABCDE');
      await page.evaluate('window.saves = 0');
    };
    const hold = (kind: string) => page.evaluate(`window.held = ${q(kind)}`);
    const letGo = () => page.evaluate('window.letGo()');
    const isHeld = () => page.poll('window.waiting.length > 0');
    /** The page reads the same list again, as after every playlist change. */
    const startRead = async function startRead() {
      await hold('reads');
      await write(page, '/playlists', 'POST', { name: 'Other', songIds: [] });
      await isHeld();
    };
    const finishRead = async function finishRead() {
      await letGo();
      await page.poll('!window.waiting.length');
      await page.evaluate(
        'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
      );
    };
    const key = async function key(name: string) {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await page.send('Input.dispatchKeyEvent', {
          type,
          key: name,
          code: name,
          windowsVirtualKeyCode: name === 'ArrowUp' ? 38 : 40,
        });
      }
    };
    /** Drags the first row to the third, with something at each moment. */
    const drag = async function drag(during: {
      press?(): Promise<void>;
      moving?(): Promise<void>;
      release?(): Promise<void>;
    } = {}) {
      const start = await point(page, row(1));
      const end = await point(page, row(3));
      const mouse = (type: string, part: number, buttons = 1) =>
        page.send('Input.dispatchMouseEvent', {
          x: start.x + (end.x - start.x) * part,
          y: start.y + (end.y - start.y) * part,
          type,
          button: 'left',
          buttons,
          clickCount: 1,
        });
      await mouse('mousePressed', 0);
      await during.press?.();
      for (const part of [0.1, 0.3]) await mouse('mouseMoved', part);
      await during.moving?.();
      for (const part of [0.6, 1, 1]) await mouse('mouseMoved', part);
      await during.release?.();
      await mouse('mouseReleased', 1, 0);
    };
    const scenes: Record<string, () => Promise<void>> = {
      'A nothing else happens': () => drag(),
      async 'B a read ends before the first move'() {
        await startRead();
        await drag({ press: finishRead });
      },
      async 'C a read ends during the drag'() {
        await startRead();
        await drag({ moving: finishRead });
      },
      async 'D a read ends after the drop'() {
        await startRead();
        await drag();
        assertEquals(await page.evaluate('window.saves'), 0);
        await shows('ABCDE');
        await finishRead();
      },
      'E the list is read again during the drag': () =>
        drag({
          async moving() {
            await startRead();
            await finishRead();
          },
        }),
      async 'F a read is under way at the drop'() {
        await drag({ release: startRead });
        await finishRead();
      },
    };
    for (const [name, scene] of Object.entries(scenes)) {
      await t.step(name, async () => {
        await begin();
        await scene();
        await saved('BCADE');
      });
    }
    await t.step('a drag during an own save', async () => {
      await begin();
      await hold('saves');
      await page.evaluate(`document.querySelector(${q(row(5))}).focus()`);
      await key('ArrowUp');
      await isHeld();
      await drag();
      await letGo();
      await saved('BCAED');
      assertEquals(await page.evaluate('window.saves'), 2);
    });
    for (const during of ['a save', 'nothing']) {
      await t.step(`three quick steps during ${during}`, async () => {
        await begin();
        if (during === 'a save') await hold('saves');
        await page.evaluate(`document.querySelector(${q(row(1))}).focus()`);
        for (let i = 0; i < 3; i++) await key('ArrowDown');
        if (during === 'a save') {
          await isHeld();
          assertEquals(
            await page.evaluate(
              `document.querySelector(${q(row(1))}).draggable`,
            ),
            true,
            'the handles do not blink',
          );
          await letGo();
        }
        await saved('BCDAE');
        await page.poll(
          `document.activeElement === document.querySelector(${q(row(4))})`,
        );
      });
    }
    await t.step('two removals during a save', async () => {
      await begin();
      await hold('saves');
      await click(page, row(1, 'Remove'));
      await isHeld();
      await click(page, row(3, 'Remove'));
      await letGo();
      await saved('BDE');
    });
    await t.step('somebody else changed it during the drag', async () => {
      await begin();
      await drag({
        async moving() {
          await others('EDCBA');
          await shows('EDCBA');
        },
      });
      await page.poll(`(${alert}) !== null`);
      await saved(
        'EDCBA',
        'The playlist changed on another device; your change was not applied.',
      );
      assertEquals(await page.evaluate('window.saves'), 0);
    });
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

Deno.test({
  name:
    'WebUI browser: playlists create, append, reorder, remove, export, edit, save queue and delete',
  ignore,
}, async () => {
  const root = await Deno.makeTempDir({
    prefix: 'melofon-browser-collections-',
  });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let fixtureIngress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  try {
    await seedTracks(root);
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-collections-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: `${origin}${prefix}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const ingress = fixtureIngress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
    );
    await ingress.start();
    const page = browser = await chromium();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.send('Page.navigate', { url: `${origin}${prefix}/` });
    await fill(page, '.sign-in', 'username', 'collections-admin');
    await fill(page, '.sign-in', 'password', 'browser-collections-password');
    await click(page, '.sign-in button[type=submit]');
    await click(page, `${sidebar} button[aria-label="New playlist"]`);
    await page.evaluate(
      `window.collectionConfirms = []; window.confirm = (message) => { window.collectionConfirms.push(message); return false; }`,
    );
    await namePlaylist(page, 'Evening Rounds', 'Tracks for the late drive');
    await page.poll(
      `window.collectionConfirms.length || !document.querySelector(${
        q(modal)
      }) || location.hash.startsWith('#/playlists/')`,
    );
    assertEquals(
      await page.evaluate(
        `({ confirms: window.collectionConfirms, modal: document.querySelector('dialog:modal h2')?.textContent ?? null })`,
      ),
      { confirms: [], modal: null },
    );
    await heading(page, 'Evening Rounds');
    const { playlists: [created] } = await read<{ playlists: Playlist[] }>(
      page,
      '/playlists',
    );
    assertEquals([created.name, created.comment, created.isPublic], [
      'Evening Rounds',
      'Tracks for the late drive',
      false,
    ]);

    const addLibrary = await page.evaluate<number>(
      `fetch(${q(`${apiRoot}/admin/libraries`)}, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Music', path: ${q(`${root}/media`)} }),
    }).then(r => r.status)`,
    );
    assertEquals(addLibrary, 201);
    await page.poll(
      `fetch(${
        q(`${apiRoot}/songs`)
      }).then(r => r.json()).then(d => d.songs?.length === 2)`,
    );
    const { songs } = await read<{ songs: Song[] }>(page, '/songs');
    const first = songs.find((song) => song.label === 'First Light')!;
    const second = songs.find((song) => song.label === 'Afterglow')!;
    assert(first && second);
    await click(page, 'a[href="#/library/songs"]');
    await addToPlaylist(page, first.label);
    await click(page, `${main} a[href^="#/library/albums/"]`);
    await heading(page, 'Daybreak');
    await verifySongActions(page, '.song-table[aria-label="Disc 1"]');
    await addToPlaylist(page, 'Daybreak');

    await click(
      page,
      `${sidebar} a[href="#/playlists/${encodeURIComponent(created.id)}"]`,
    );
    await expectOrder(page, [first.id, first.id, second.id], [
      first.label,
      first.label,
      second.label,
    ]);
    const lastHandle = 'button[aria-label="Reorder Afterglow at position 3"]';
    await click(page, lastHandle);
    for (const type of ['rawKeyDown', 'keyUp']) {
      await page.send('Input.dispatchKeyEvent', {
        type,
        key: 'ArrowUp',
        code: 'ArrowUp',
        windowsVirtualKeyCode: 38,
      });
    }
    await expectOrder(page, [first.id, second.id, first.id], [
      first.label,
      second.label,
      first.label,
    ]);
    await dragDown(
      page,
      'button[aria-label="Reorder First Light at position 1"]',
      'button[aria-label="Reorder First Light at position 3"]',
    );
    await expectOrder(page, [second.id, first.id, first.id], [
      second.label,
      first.label,
      first.label,
    ]);
    await click(page, 'button[aria-label="Remove First Light at position 3"]');
    await expectOrder(page, [second.id, first.id], [second.label, first.label]);
    await verifySongActions(page, '.song-table[aria-label="Playlist tracks"]');

    const exported = await page.evaluate<{ links: string[]; type: string }>(
      `(async () => {
      const url = document.querySelector('a[download][href$="/m3u"]').href;
      const response = await fetch(url);
      const links = (await response.text()).split(${
        q('\n')
      }).map(line => line.trimEnd()).filter(line => line.startsWith('http'));
      return { links, type: response.headers.get('content-type') };
    })()`,
    );
    assert(exported.type.startsWith('audio/x-mpegurl'));
    assertEquals(
      exported.links,
      [second.id, first.id].map((id) =>
        `${origin}${apiRoot}/songs/${encodeURIComponent(id)}/stream`
      ),
    );

    await button(page, main, 'Edit playlist');
    await click(page, `${modal} input[name=public]`);
    await namePlaylist(page, 'Night Drive', 'A public mix');
    await heading(page, 'Night Drive');
    const { playlist: updated } = await read<{ playlist: Playlist }>(
      page,
      `/playlists/${created.id}`,
    );
    assertEquals([updated.name, updated.comment, updated.isPublic], [
      'Night Drive',
      'A public mix',
      true,
    ]);
    await capture(page, 'playlist-detail');

    await click(page, '.playback-bar .player-picker');
    await click(page, `${menu} .picker-local button`);
    await button(page, main, 'Add to queue');
    await waitForSavedQueue(page, [second.id, first.id]);
    await click(page, '.playback-bar [aria-label="Now playing and queue"]');
    await page.poll(
      `document.querySelector('.now-playing-compact .playback-queue')?.textContent.includes('First Light')`,
    );
    await click(
      page,
      '.now-playing-compact button[aria-label="Save queue as playlist"]',
    );
    await namePlaylist(page, 'From This Browser', 'Saved in playback order');
    await page.poll(`!document.querySelector(${q(modal)})`);
    const { playlists } = await read<{ playlists: Playlist[] }>(
      page,
      '/playlists',
    );
    const saved = playlists.find((p) => p.name === 'From This Browser');
    assert(saved);
    assertEquals(
      (await read<{ songs: Song[] }>(page, `/playlists/${saved.id}/songs`))
        .songs.map((s) => s.id),
      [second.id, first.id],
    );
    await page.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });

    await button(page, main, 'Add to queue');
    await waitForSavedQueue(page, [second.id, first.id, second.id, first.id]);
    await button(page, main, 'Play now (replaces queue)');
    await waitForSavedQueue(page, [second.id, first.id]);
    await page.poll(
      `fetch(${q(`${apiRoot}/now-playing`)}).then(r => r.json()).then(d =>
        d.nowPlaying.some(row => row.playbackSource === 'app' && row.state === 'playing' && row.song?.id === ${
        q(second.id)
      }))`,
    );

    await detailBack(page, 'playlists');
    await heading(page, 'Playlists');
    await click(
      page,
      `${sidebar} a[href="#/playlists/${encodeURIComponent(created.id)}"]`,
    );
    await heading(page, 'Night Drive');
    await button(page, main, 'Delete playlist');
    await click(page, `${modal} button[type=submit]`);
    await heading(page, 'Playlists');
    assertEquals(
      (await read<{ playlists: Playlist[] }>(page, '/playlists')).playlists.map(
        (p) => p.id,
      ),
      [saved.id],
    );
    assertEquals(page.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      fixtureIngress,
      function closeChromium() {
        return browser?.close();
      },
      function shutDownMelofon() {
        return server?.shutdown();
      },
    );
  }
});

Deno.test({
  name:
    'WebUI browser: HLS video advances, changes audio and loads captions at /music/',
  ignore,
}, async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-videos-' });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let fixtureIngress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  try {
    const media = `${root}/media`;
    await Deno.mkdir(media);
    await ffmpegFixture(root, [
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=25:duration=18',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=18',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=18',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:a',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-threads:v',
      '1',
      '-g',
      '25',
      '-c:a',
      'aac',
      '-metadata',
      'title=Spectrum Session',
      '-metadata',
      'artist=Paper Observatory',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=fra',
      '-metadata:s:a:1',
      'title=Alternate mix',
      `${media}/Spectrum.mkv`,
    ]);
    await Deno.writeTextFile(
      `${media}/Spectrum.en.vtt`,
      'WEBVTT\n\n00:00:00.500 --> 00:00:17.000\nSpectrum Session (live)\n',
    );
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-videos-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: `${origin}${prefix}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const ingress = fixtureIngress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
    );
    await ingress.start();
    const page = browser = await chromium();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.send('Page.navigate', { url: `${origin}${prefix}/#/videos` });
    await fill(page, '.sign-in', 'username', 'collections-admin');
    await fill(page, '.sign-in', 'password', 'browser-collections-password');
    await click(page, '.sign-in button[type=submit]');
    await heading(page, 'Videos');
    await write(page, '/admin/libraries', 'POST', {
      name: 'Music videos',
      path: media,
    });
    const card = 'ul[aria-label="Music videos"] a';
    await click(page, card);
    await heading(page, 'Spectrum Session');
    const path = `/videos/${await page.evaluate<string>(
      'location.hash.split("/").at(-1)',
    )}`;
    const discovery = await read<VideoDiscovery>(page, `${path}/playback`);
    const alternate = discovery.audioTracks[1].index;
    const element = 'document.querySelector("video")';
    // A real media element drives the owner's play/pause events.
    await page.poll(`${element}?.controls && ${element}.readyState >= 2`);
    assert(
      await page.evaluate(`${element}.paused && ${element}.currentTime === 0`),
    );
    await capture(page, 'video-player');
    await page.evaluate(`void ${element}.play().catch(() => {})`);
    await page.poll(`${element}.currentTime > 1 && !${element}.paused`);
    await page.poll(
      `fetch(${q(`${apiRoot}/now-playing`)}).then(r => r.json()).then(d =>
      d.nowPlaying.some(row => row.playbackSource === 'app' && row.state === 'playing' && row.song?.id === ${
        q(decodeURIComponent(path.split('/').at(-1)!))
      }))`,
    );
    await page.evaluate(
      `${element}.querySelector('track').track.mode = 'showing'`,
    );
    await page.poll(
      `${element}.querySelector('track').track.cues?.[0]?.text === 'Spectrum Session (live)'`,
    );
    const select =
      'document.querySelector(\'select[aria-label="Audio track"]\')';
    const position = await page.evaluate<number>(`${element}.currentTime`);
    await page.evaluate(
      `${select}.value = '${alternate}'; ${select}.dispatchEvent(new Event('change', { bubbles: true }))`,
    );
    await page.poll(
      `${element}.controls && !${element}.paused && ${element}.currentTime > ${
        position + 0.25
      }`,
    );
    const requests = await Deno.readTextFile(`${root}/requests.log`);
    assert(
      requests.includes(
        `GET ${apiRoot}${path}/hls.m3u8?audioTrack=${alternate} 200 cookie=1`,
      ),
    );
    assert(
      requests.split('\n').some((line) =>
        line.includes(`${path}/hls/segments/`) &&
        line.includes(`audioTrack=${alternate}`) &&
        line.includes(' 200 cookie=1')
      ),
    );
    assert(
      requests.split('\n').some((line) =>
        line.includes(`${path}/captions?`) && line.includes(' 200 cookie=1')
      ),
    );
    await detailBack(page, 'videos');
    await heading(page, 'Videos');
    await page.poll(`!${element}`);
    assertEquals(page.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      fixtureIngress,
      function closeChromium() {
        return browser?.close();
      },
      function shutDownMelofon() {
        return server?.shutdown();
      },
    );
  }
});

async function write<T>(
  browser: Browser,
  path: string,
  method: string,
  data?: unknown,
  root = apiRoot,
): Promise<T> {
  const options = data === undefined ? { method } : {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: q(data),
  };
  return await browser.evaluate<T>(
    `fetch(${q(`${root}${path}`)}, ${q(options)}).then(async r => {
    const text = await r.text();
    if (!r.ok) throw Error(${q(path)} + ': ' + r.status + ' ' + text);
    return text ? JSON.parse(text) : null;
  })`,
  );
}

/** C2 shares A's real HTTP, downloaded synthetic audio and Chromium driver. */
async function progressBrowserFixture(
  mount: string,
  run: (fixture: {
    page: Browser;
    open(
      username?: string,
      absent?: boolean,
      shared?: boolean,
    ): Promise<Browser>;
    release(page: Browser): Promise<void>;
    api: string;
    podcast: Podcast;
    episodes: Episode[];
    savedQueue: unknown;
    send<T>(path: string, method: string, data?: unknown): Promise<T>;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-progress-' });
  const api = `${mount}/api/v1`;
  const pages: Browser[] = [];
  const audio = wave(44100 * 90, 1000);
  const titles = [
    'The Room Tone of Empty Stations',
    'Listening after Dark',
    'How to Mic a River',
  ];
  const cover = await Deno.readFile(
    'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
  );
  const feed = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('.wav')) {
        return new Response(audio, {
          headers: { 'Content-Type': 'audio/wav' },
        });
      }
      if (url.pathname === '/cover.jpg') {
        return new Response(cover, {
          headers: { 'Content-Type': 'image/jpeg' },
        });
      }
      return new Response(
        `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
        <title>Signal Path</title><description>Field recordings and conversations about sound.</description>
        <itunes:image href="${url.origin}/cover.jpg"/>${
          titles.map((title, id) =>
            `<item><guid isPermaLink="false">${id}</guid>
          <title>${title}</title><description>Conversations about listening and recording.</description>
          <pubDate>Sat, ${19 - id} Dec 2026 08:00:00 GMT</pubDate>
          <itunes:duration>1:30</itunes:duration>
          <enclosure url="${url.origin}/${id}.wav" type="audio/wav"/></item>`
          ).join('')
        }</channel></rss>`,
        { headers: { 'Content-Type': 'application/rss+xml' } },
      );
    },
  );
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  async function open(
    username = 'collections-admin',
    absent = false,
    shared = false,
  ) {
    const owner = pages[0];
    const page = shared
      ? {
        ...await owner.openTab(),
        close: () => Promise.resolve(),
        openTab: owner.openTab,
      }
      : await chromium();
    pages.push(page);
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
        window.progressRequests = [];
        window.progressEvents = [];
        window.progressSequence = 0;
        window.progressTrace = [];
        window.progressSockets = [];
        window.progressClockSamples = [];
        window.progressAudioStarts = [];
        window.mediaSessionHandlers = new Map();
        const registerAction = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
        navigator.mediaSession.setActionHandler = (name, callback) => {
          window.mediaSessionHandlers.set(name, callback);
          return registerAction(name, callback);
        };
        document.addEventListener('playing', event => {
          if (event.target instanceof HTMLAudioElement) {
            window.progressAudioStarts.push({
              sequence:++window.progressSequence, source:event.target.currentSrc,
              position:event.target.currentTime
            });
          }
        }, true);
        let discoverySentLower = Date.now();
        const NativeSocket = window.WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(...args) {
            super(...args);
            window.progressSockets.push(this);
            this.addEventListener('message', event => {
              if (JSON.parse(event.data).type==='hello') discoverySentLower=Date.now();
              window.progressEvents.push(event.data);
              if (event.data.includes('podcast-progress') || JSON.parse(event.data).type==='hello') {
                window.progressTrace.push({sequence:++window.progressSequence, event:event.data});
              }
            });
          }
        };
        const nativeFetch = window.fetch;
        window.fetch = async (input, options) => {
          const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
          const method = options?.method ?? 'GET';
          const receipt = {path, method, body:options?.body, keepalive:!!options?.keepalive,
            sequence:++window.progressSequence, at:Date.now()};
          const sentLower=discoverySentLower;
          window.progressRequests.push(receipt);
          if (/podcast-episodes/.test(path)) window.progressTrace.push(receipt);
          if (method === 'HEAD' && path === window.holdProgressHead) {
            window.holdProgressHead = null;
            options.signal.throwIfAborted();
            await (${browserHold})('release of episode startup HEAD',
              new Promise((resolve, reject) => {
                window.progressHeadPending = true;
                window.releaseProgressHead = resolve;
                options.signal.addEventListener('abort', () => {
                  window.progressHeadAborted = true;
                  reject(options.signal.reason);
                }, {once:true});
              }));
            if (window.transcodeProgressHead) {
              const url = new URL(input, location.href);
              url.searchParams.set('format', 'mp3');
              input = url.href;
            }
          }
          if (method === 'PUT' && path.endsWith('/progress')) {
            localStorage.setItem('progressCloseReceipts', JSON.stringify(
              [...JSON.parse(localStorage.getItem('progressCloseReceipts') ?? '[]'), receipt]));
            if (window.failProgressSave === path) {
              window.failProgressSave = null;
              receipt.failed = ++window.progressSequence;
              throw new TypeError('Failed progress save');
            }
            if (window.holdProgressPath === path) {
              window.holdProgressPath = null;
              await new Promise(resolve => window.releaseProgressSave = resolve);
            }
          }
          if (window.failProgressRead === path && method === 'GET') {
            window.failProgressRead = null;
            return new Response(JSON.stringify({code:'internal',message:'Fresh episode read failed'}),
              {status:503,headers:{'Content-Type':'application/json'}});
          }
          const response = await nativeFetch(input, options);
          receipt.status = response.status;
          receipt.acknowledged = ++window.progressSequence;
          const nativeJson = response.json.bind(response);
          response.json = async function progressConsumedJson() {
            const body = await nativeJson();
            receipt.consumed = ++window.progressSequence;
            receipt.progress = body.episode ? body.episode.progress : body.progress;
            if (body.server) window.progressClockSamples.push({
              sentLower, sent:receipt.at, received:Date.now(),
              serverAt:body.server.startedAtMs+body.server.uptimeMs});
            if (path===${q(`${api}/session`)} || path===${q(`${api}/me`)}) {
              discoverySentLower=Date.now();
            }
            return body;
          };
          if (${absent} && path === ${q(`${api}/server`)} && response.ok) {
            const body = await response.json();
            body.server.api.features = body.server.api.features.filter(f => f !== 'podcast-progress');
            return new Response(JSON.stringify(body), {headers:response.headers});
          }
          return response;
        };
      }`,
    });
    await page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });
    await resize(page, 1440, 900);
    await page.send('Page.navigate', { url: `${origin}${mount}/#/podcasts` });
    if (!shared) {
      await fill(page, '.sign-in', 'username', username);
      await fill(page, '.sign-in', 'password', 'browser-collections-password');
      await click(page, '.sign-in button[type=submit]');
    }
    await heading(page, 'Podcasts');
    return page;
  }
  async function release(page: Browser) {
    assertEquals(page.exceptions, []);
    await page.close();
    pages.splice(pages.indexOf(page), 1);
  }
  try {
    const media = `${root}/media`;
    await Deno.mkdir(media);
    await Deno.writeFile(`${media}/Queue fixture.wav`, audio);
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-progress-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: `${origin}${mount}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const proxy = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
    await proxy.start();
    const page = await open();
    const send = <T>(path: string, method: string, data?: unknown) =>
      write<T>(page, path, method, data, api);
    await send('/admin/settings', 'PATCH', {
      changes: [
        { key: 'podcasts.autoDownloadNewest', value: 0 },
        { key: 'podcasts.requestsPerMinute', value: 600000 },
      ],
    });
    await send('/admin/users', 'POST', {
      username: 'listener',
      password: 'browser-collections-password',
      role: 'user',
    });
    await send('/admin/libraries', 'POST', { name: 'Fixture', path: media });
    await page.poll(
      `fetch(${
        q(`${api}/songs`)
      }).then(r=>r.json()).then(d=>d.songs?.length===1)`,
    );
    const { songs: [song] } = await read<{ songs: Song[] }>(
      page,
      '/songs',
      api,
    );
    await send('/me/queue', 'PUT', {
      songIds: [song.id, song.id],
      currentIndex: 0,
      positionMs: 5000,
    });
    const savedQueue = await read(page, '/me/queue', api);
    const { podcast } = await send<{ podcast: Podcast }>('/podcasts', 'POST', {
      feedUrl: `${origin}:${feed.addr.port}/feed.xml`,
    });
    await page.poll(
      `fetch(${
        q(`${api}/podcasts/${podcast.id}/episodes`)
      }).then(r=>r.json()).then(d=>d.episodes?.length===3)`,
    );
    const { episodes: rows } = await read<{ episodes: Episode[] }>(
      page,
      `/podcasts/${podcast.id}/episodes`,
      api,
    );
    const episodes = titles.map((title) =>
      rows.find((row) => row.title === title)!
    );
    for (const episode of episodes) {
      await send(`/podcast-episodes/${episode.id}/download`, 'POST');
      await page.poll(
        `fetch(${
          q(`${api}/podcast-episodes/${episode.id}`)
        }).then(r=>r.json()).then(d=>d.episode.status==='completed')`,
      );
    }
    await run({
      page,
      open,
      release,
      api,
      podcast,
      episodes,
      savedQueue,
      send,
    });
    for (const page of pages) assertEquals(page.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      ingress,
      ...pages.map((page) => () => page.close()),
      () => server?.shutdown(),
      () => feed.shutdown(),
    );
  }
}

async function progressDetail(page: Browser, podcast: Podcast) {
  await page.evaluate(`location.hash=${q(`#/podcasts/${podcast.id}`)}`);
  await heading(page, podcast.title ?? 'Untitled podcast');
  await settledEpisodeList(page);
}

async function progressLocal(page: Browser) {
  await click(page, '.playback-bar .player-picker');
  await click(page, `${menu} .picker-local button`);
  await page.poll(
    `document.querySelector('.playback-bar .player-picker')?.textContent.includes('This browser')`,
  );
}

/** Plays an episode until a pause has a new place to save, which is whole
 * milliseconds. Returns where the audio started, in seconds. */
async function progressPlay(page: Browser, episode: Episode, offset: number) {
  // While it loads, the audio already reports its start position as unpaused.
  const starts = await page.evaluate<number>(
    'window.progressAudioStarts.length',
  );
  await click(page, `button[aria-label=${q(`Play ${episode.title}`)}]`);
  await page.poll(`(() => {
    const audio=document.querySelector('audio');
    const start=window.progressAudioStarts[${starts}];
    return audio && !audio.paused && audio.currentTime > ${offset} && start &&
      Math.trunc(audio.currentTime*1000) > Math.trunc(start.position*1000) &&
      document.querySelector('.playback-title')?.textContent.includes(${
    q(episode.title)
  });
  })()`);
  return await page.evaluate<number>(
    `window.progressAudioStarts[${starts}].position`,
  );
}

for (const mount of ['', prefix]) {
  Deno.test({
    name:
      `episode startup Media Session seeks start actual audio at last target on ${
        mount || '/'
      }`,
    ignore,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: () =>
      progressBrowserFixture(
        mount,
        async ({ page, api, podcast, episodes }) => {
          const episode = episodes[0];
          await progressDetail(page, podcast);
          await progressLocal(page);
          await page.evaluate(`(() => {
          window.holdProgressHead=${
            q(`${api}/podcast-episodes/${episode.id}/stream`)
          };
          window.transcodeProgressHead=${mount === prefix};
        })()`);
          await click(page, `button[aria-label=${q(`Play ${episode.title}`)}]`);
          await page.poll(
            `window.progressHeadPending && !!window.mediaSessionHandlers.get('seekto')`,
          );
          await page.evaluate(`(() => {
          const seek=window.mediaSessionHandlers.get('seekto');
          seek({action:'seekto',seekTime:12.75});
          seek({action:'seekto',seekTime:23.75});
          window.releaseProgressHead();
        })()`);
          await page.poll(`(() => {
          const audio=document.querySelector('audio');
          return audio && !audio.paused && audio.currentTime > 0 &&
            window.progressAudioStarts.length > 0 &&
            !!document.querySelector('.playback-bar button[aria-label="Pause"]:enabled');
        })()`);
          assertEquals(
            await page.evaluate(`(() => {
            const first=window.progressAudioStarts[0];
            if (!first || window.progressHeadAborted) return false;
            const url=new URL(first.source);
            const position=first.position*1000 + +(url.searchParams.get('startMs') ?? 0);
            return url.pathname===${
              q(`${api}/podcast-episodes/${episode.id}/stream`)
            } &&
              position >= ${
              mount === prefix ? 23000 : 23750
            } && position < 25000;
          })()`),
            true,
            JSON.stringify(
              await page.evaluate('window.progressAudioStarts'),
            ),
          );
          // It may have played a moment when it is saved.
          await page.poll(
            `window.progressRequests.some(r=>r.path===${
              q(`${api}/podcast-episodes/${episode.id}/progress`)
            } && r.method==='PUT' && Math.floor((JSON.parse(r.body).positionMs - ${
              mount === prefix ? 23000 : 23750
            }) / 1000)===0)`,
          );
        },
      ),
  });
  Deno.test(
    {
      name:
        `WebUI browser: C3 held episode removal disables row Play at ${mount}/`,
      ignore,
    },
    () =>
      progressBrowserFixture(
        mount,
        async ({ page, api, podcast, episodes }) => {
          await progressDetail(page, podcast);
          for (const [index, target] of ['household', 'local'].entries()) {
            const episode = episodes[index];
            const row = `.episode-row:has(button[aria-label=${
              q(`Play ${episode.title}`)
            }])`;
            const play = `${row} button[aria-label=${
              q(`Play ${episode.title}`)
            }]`;
            const other = `button[aria-label=${
              q(`Play ${episodes[2].title}`)
            }]`;
            const path = `${api}/podcast-episodes/${episode.id}`;
            await page.evaluate(`{
          const nativeFetch=window.fetch;
          window.removalHeld=false;
          window.fetch=async function heldEpisodeRemoval(input,options) {
            const path=new URL(typeof input==='string'?input:input.url,location.href).pathname;
            if (path===${q(`${path}/download`)} && options?.method==='DELETE') {
              window.removalHeld=true;
              await new Promise(resolve=>window.releaseRemoval=resolve);
            }
            return nativeFetch(input,options);
          };
        }`);
            try {
              await button(page, row, 'Remove download');
              await page.poll('window.removalHeld');
              assertEquals(
                await page.evaluate(`({
              play:document.querySelector(${q(play)})?.disabled,
              remove:[...document.querySelectorAll(${q(`${row} button`)})]
                .find(b=>b.textContent.trim()==='Remove download')?.disabled,
              other:document.querySelector(${q(other)})?.disabled
            })`),
                { play: true, remove: true, other: false },
                `${target} held DELETE gates only its row`,
              );
            } finally {
              await page.evaluate('window.releaseRemoval?.()');
            }
            await page.poll(
              `fetch(${
                q(path)
              }).then(r=>r.json()).then(d=>d.episode.status==='deleted')`,
            );
            await page.poll(
              `document.querySelector(${q(play)})?.disabled===false &&
          [...document.querySelectorAll(${q(`${row} button`)})]
            .some(b=>b.textContent.trim()==='Download' && !b.disabled)`,
            );
            if (target === 'household') await progressLocal(page);
            await progressPlay(page, episode, 0);
            await page.poll(
              `fetch(${
                q(path)
              }).then(r=>r.json()).then(d=>d.episode.status==='completed')`,
            );
            await progressPause(page);
          }
          console.log(
            'C3 consumer: held DELETE disables own Play/removal for both targets, unrelated row stays enabled, real download-first audio resumes',
            mount || '/',
          );
        },
      ),
  );
}

async function progressPause(page: Browser) {
  await click(page, '.playback-bar button[aria-label="Pause"]');
  await page.poll(`document.querySelector('audio')?.paused`);
  return await page.evaluate<number>(
    `Math.round(document.querySelector('audio').currentTime*1000)`,
  );
}

async function progressFailedPause(
  page: Browser,
  episode: Episode,
  api: string,
) {
  await progressPlay(page, episode, 0);
  await progressFrame(page, 10);
  const path = `${api}/podcast-episodes/${episode.id}/progress`;
  await page.evaluate(
    `window.progressRequests=[]; window.failProgressSave=${q(path)}`,
  );
  assertEquals(await progressPause(page), 10000);
  await page.poll(
    `window.progressRequests.some(r=>r.path===${
      q(path)
    } && r.method==='PUT' && r.failed)`,
  );
  assertEquals(
    await page.evaluate(
      `window.progressRequests.filter(r=>r.path===${
        q(path)
      } && r.method==='PUT').map(r=>({body:r.body,failed:!!r.failed,status:r.status??null}))`,
    ),
    [{ body: '{"positionMs":10000}', failed: true, status: null }],
  );
  await page.evaluate(
    `window.lastFailedProgressPause=window.progressRequests.find(r=>r.failed)`,
  );
}

async function progressDisconnect(page: Browser) {
  await page.poll(
    `window.progressSockets.some(socket=>socket.readyState===WebSocket.OPEN) &&
      window.progressEvents.some(event=>JSON.parse(event).type==='hello')`,
  );
  await page.evaluate(`(async function disconnectProgressSocket() {
    const socket=window.progressSockets.find(socket=>socket.readyState===WebSocket.OPEN);
    window.progressRequests=[]; window.progressEvents=[]; window.progressTrace=[];
    await new Promise(resolve=>{
      socket.addEventListener('close',resolve,{once:true});
      socket.close();
    });
  })()`);
}

async function progressWriteNewer(
  failedPage: Browser,
  other: Browser,
  episode: Episode,
  api: string,
) {
  const recorded = await failedPage.evaluate<{
    failedAt: number;
    samples: ProgressClockSample[];
  }>(`({
    failedAt:window.lastFailedProgressPause.at,
    samples:window.progressClockSamples
  })`);
  const floorUpperBound = failedProgressFloorUpperBound(
    recorded.samples,
    recorded.failedAt,
  );
  // Request order and position40s alone do not prove a newer server timestamp.
  await other.poll(
    `fetch(${q(`${api}/server`)}).then(r=>r.json()).then(({server})=>
      server.startedAtMs+server.uptimeMs>${floorUpperBound})`,
  );
  const { progress } = await write<
    { progress: NonNullable<Episode['progress']> }
  >(
    other,
    `/podcast-episodes/${episode.id}/progress`,
    'PUT',
    { positionMs: 40000 },
    api,
  );
  assert(
    progress.changedAtMs > floorUpperBound,
    'Competing PUT must be strictly later than the captured floor upper bound',
  );
  console.log('C2 newer-server precondition', {
    api,
    id: episode.id,
    floorUpperBound,
    changedAtMs: progress.changedAtMs,
  });
  return progress;
}

Deno.test({
  name: 'WebUI browser: C2 idle offline tab close preserves newer place at /',
  ignore,
}, async function idleOfflineClose() {
  await progressBrowserFixture('', async function idleOfflineFixture(
    { page, open, api, podcast, episodes },
  ) {
    const [episode, alternate] = episodes;
    const path = `/podcast-episodes/${episode.id}`;
    const savePath = q(api + path + '/progress');
    const other = await open();
    const idle = await open('collections-admin', false, true);
    await write(other, path + '/progress', 'PUT', { positionMs: 6000 }, api);
    await progressDetail(idle, podcast);
    await progressLocal(idle);
    await idle.send('Page.bringToFront');
    await progressPlay(idle, episode, 6);
    await idle.poll(
      `window.progressSockets.some(s=>s.readyState===WebSocket.OPEN) &&
      window.progressEvents.some(e=>JSON.parse(e).type==='hello')`,
    );
    await idle.evaluate(`(function observeOfflinePause() {
      const nativeFetch=window.fetch;
      window.fetch=async function recordOfflinePause(input,options) {
        const pathname=new URL(typeof input==='string'?input:input.url,location.href).pathname;
        if (pathname!==${savePath} || options?.method!=='PUT') {
          return nativeFetch(input,options);
        }
        const pending=nativeFetch(input,options);
        const receipt=window.progressRequests.at(-1);
        try {return await pending;} catch(error) {
          receipt.failed=++window.progressSequence; receipt.error=String(error);
          window.lastFailedProgressPause=receipt;
          throw error;
        }
      };
    })()`);
    await idle.send('Network.enable');
    async function setOffline(offline: boolean) {
      await idle.send('Network.emulateNetworkConditions', {
        offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
    }
    let closed = false;
    try {
      await setOffline(true);
      const offlineAt = await idle.evaluate<number>(
        `document.querySelector('audio').currentTime`,
      );
      await idle.evaluate(`(async function closeOfflineSockets() {
        await Promise.all(window.progressSockets.map(socket=>{
          if (socket.readyState===WebSocket.CLOSED) return;
          return new Promise(resolve=>{
            socket.addEventListener('close',resolve,{once:true}); socket.close();
          });
        }));
      })()`);
      await idle.poll(`!document.querySelector('audio').paused &&
        document.querySelector('audio').currentTime>${offlineAt}`);
      await idle.evaluate(`window.progressRequests=[]`);
      const pauseMs = await progressPause(idle);
      await idle.poll(`!!window.lastFailedProgressPause?.failed`);
      const newer = await progressWriteNewer(idle, other, episode, api);
      await idle.evaluate(
        `window.progressRequests=[];window.progressEvents=[];window.progressTrace=[]`,
      );
      await setOffline(false);
      const expected = q(q(newer));
      await idle.poll(
        `window.progressTrace.some(r=>r.event && JSON.parse(r.event).type==='hello') &&
        window.progressRequests.some(r=>r.path===${q(api + path)} &&
          r.method==='GET' && r.consumed && JSON.stringify(r.progress)===${expected})`,
      );
      const row = `.episode-row:has(button[aria-label=${
        q(`Play ${episode.title}`)
      }])`;
      await idle.poll(
        `document.querySelector(${q(row)})?.textContent.includes('0:50 left')`,
      );
      assertEquals(
        await idle.evaluate(`document.querySelector('audio').paused`),
        true,
      );
      console.log('C2 idle native movement', { offlineAt, pauseMs });
      console.log(
        'C2 idle offline reconnect',
        await idle.evaluate(`({
          failed:window.lastFailedProgressPause, requests:window.progressRequests,
          native:document.querySelector('audio').currentTime,
          events:window.progressTrace, clocks:window.progressClockSamples})`),
      );
      await page.evaluate(`localStorage.setItem('progressCloseReceipts','[]')`);
      await progressClose(page, idle);
      closed = true;
      const fencePath = `/podcast-episodes/${alternate.id}/progress`;
      const input = { positionMs: 12000 };
      const fence = await write(page, fencePath, 'PUT', input, api);
      assert(fence, 'Answered other-episode private save after close');
      const final =
        (await read<{ episode: Episode }>(page, path, api)).episode.progress;
      const close = await page.evaluate<{ all: unknown; stale: unknown[] }>(
        `(function closeAttempts() {
          const all=JSON.parse(localStorage.getItem('progressCloseReceipts'));
          return {all,stale:all.filter(r=>r.path===${savePath} && r.method==='PUT')};
        })()`,
      );
      console.log('C2 idle close', { newer, final, close, fence });
      assertEquals(final, newer, 'Close preserves whole row and changedAtMs');
      assertEquals(close.stale, [], 'No stale original close PUT');
    } finally {
      if (!closed) await setOffline(false);
    }
  });
});

for (const mount of ['', prefix]) {
  Deno.test({
    name:
      `WebUI browser: C2 failed place recovery respects newer server at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async ({ page, open, api, podcast, episodes, savedQueue }) => {
        const [closingEpisode, newerEpisode, retryEpisode] = episodes;
        const detail = (episode: Episode) => `/podcast-episodes/${episode.id}`;
        const other = await open();
        const closing = await open('collections-admin', false, true);
        await progressDetail(closing, podcast);
        await progressLocal(closing);
        await closing.send('Page.bringToFront');
        await progressFailedPause(closing, closingEpisode, api);
        assertEquals(
          (await read<{ episode: Episode }>(
            page,
            detail(closingEpisode),
            api,
          )).episode.progress,
          null,
        );
        // Close the actual socket first so the paused tab has not learned the
        // competing row when its actual target is closed.
        await progressDisconnect(closing);
        const closingWrite = await progressWriteNewer(
          closing,
          other,
          closingEpisode,
          api,
        );
        const closeNewer = (await read<{ episode: Episode }>(
          page,
          detail(closingEpisode),
          api,
        )).episode.progress;
        assertEquals(closeNewer?.positionMs, 40000);
        assertEquals(closeNewer, closingWrite);
        await page.evaluate(
          `localStorage.setItem('progressCloseReceipts','[]')`,
        );
        await progressClose(page, closing);
        assertEquals(
          await page.evaluate(
            `JSON.parse(localStorage.getItem('progressCloseReceipts'))`,
          ),
          [],
        );
        assertEquals(
          (await read<{ episode: Episode }>(
            page,
            detail(closingEpisode),
            api,
          )).episode.progress,
          closeNewer,
          'Actual close preserves the newer position and changedAtMs',
        );

        const recovering = await open('collections-admin', false, true);
        await progressDetail(recovering, podcast);
        await progressLocal(recovering);
        await recovering.send('Page.bringToFront');
        for (
          const [episode, newer] of [
            [newerEpisode, true],
            [retryEpisode, false],
          ] as const
        ) {
          await progressFailedPause(recovering, episode, api);
          // Recovery must work without visible episode point-read interest.
          await recovering.evaluate(`location.hash='#/podcasts'`);
          await heading(recovering, 'Podcasts');
          await progressDisconnect(recovering);
          if (newer) {
            await progressWriteNewer(
              recovering,
              other,
              episode,
              api,
            );
          }
          const before = (await read<{ episode: Episode }>(
            page,
            detail(episode),
            api,
          )).episode.progress;
          if (newer) assertEquals(before?.positionMs, 40000);
          else assertEquals(before, null);
          const path = api + detail(episode);
          await recovering.poll(
            `window.progressEvents.some(event=>JSON.parse(event).type==='hello') &&
              window.progressRequests.some(r=>r.path===${
              q(path)
            } && r.method==='GET' && r.consumed)`,
          );
          if (!newer) {
            await recovering.poll(
              `window.progressRequests.some(r=>r.path===${
                q(`${path}/progress`)
              } && r.method==='PUT' && r.status===200 && r.consumed)`,
            );
          }
          const trace = await recovering.evaluate<{
            hello: number;
            reads: { sequence: number; consumed: number; progress: unknown }[];
            writes: { sequence: number; body: string; status: number }[];
          }>(`({
            hello:window.progressTrace.find(r=>r.event && JSON.parse(r.event).type==='hello').sequence,
            reads:window.progressRequests.filter(r=>r.path===${
            q(path)
          } && r.method==='GET'),
            writes:window.progressRequests.filter(r=>r.path===${
            q(`${path}/progress`)
          } && r.method==='PUT')
          })`);
          assertEquals(trace.reads.length, 1, 'One reconnect validation GET');
          assert(trace.hello < trace.reads[0].sequence);
          assertEquals(trace.reads[0].progress, before);
          if (newer) {
            console.log(
              'C2 recovery freshness boundary',
              mount || '/',
              await recovering.evaluate(`JSON.stringify({
                trace:window.progressTrace, failed:window.lastFailedProgressPause,
                clock:window.progressClockSamples
              })`),
            );
            assertEquals(
              trace.writes,
              [],
              'Newer server place retires failure',
            );
            assertEquals(
              (await read<{ episode: Episode }>(page, detail(episode), api))
                .episode.progress,
              before,
            );
            await progressDetail(recovering, podcast);
          } else {
            assertEquals(trace.writes.length, 1);
            assert(trace.reads[0].consumed < trace.writes[0].sequence);
            assertEquals(trace.writes[0].body, '{"positionMs":10000}');
            assertEquals(trace.writes[0].status, 200);
            assertEquals(
              (await read<{ episode: Episode }>(page, detail(episode), api))
                .episode.progress?.positionMs,
              10000,
            );
          }
        }
        const preserved = (await read<{ episode: Episode }>(
          page,
          detail(newerEpisode),
          api,
        )).episode.progress;
        await progressClose(page, recovering);
        assertEquals(
          (await read<{ episode: Episode }>(
            page,
            detail(newerEpisode),
            api,
          )).episode.progress,
          preserved,
          'Close after reconnect cannot revive the retired failed place',
        );
        assertEquals(await read(page, '/me/queue', api), savedQueue);
        console.log(
          'C2 recovery consumer: failed pause10s, other-context40s survives actual close and socket reconnect; no-newer reconnect reads before original10s delivery',
          mount || '/',
        );
      },
    );
  });
}

async function progressCapture(
  page: Browser,
  mount: string,
  state: string,
  trigger?: string,
) {
  const output = Deno.env.get('MELOFON_PROGRESS_CAPTURES');
  if (!output) return;
  await Deno.mkdir(output, { recursive: true });
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await resize(page, width, height);
    await settledEpisodeList(page);
    if (width === 390 && state.startsWith('list')) {
      const index = state === 'list-played' ? 2 : state === 'list-none' ? 3 : 1;
      await page.evaluate(
        `document.querySelector('.episode-row:nth-child(${index})').scrollIntoView({block:'start'})`,
      );
    }
    if (trigger) {
      await page.evaluate(`document.querySelector(${q(menu)})?.hidePopover()`);
      await click(page, trigger);
      await page.poll(`!!document.querySelector(${q(menu)})`);
    }
    await page.evaluate(
      `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`,
    );
    const geometry = await page.evaluate(`(() => {
      const failures=[];
      for (const row of document.querySelectorAll('.episode-row')) {
        const facts=row.querySelector('.collection-row-facts');
        const children=[...facts.children].map(e=>e.getBoundingClientRect());
        if (children.some(box=>Math.abs(box.left-children[0].left)>0.5)) failures.push('facts left edges');
        const meta=[...row.querySelector('.episode-meta').children].map(e=>e.getBoundingClientRect());
        const center=box=>(box.top+box.bottom)/2;
        if (meta.some(box=>Math.abs(center(box)-center(meta[0]))>0.5)) failures.push('metadata centerline');
      }
      const box=document.querySelector(${q(menu)})?.getBoundingClientRect();
      if (box && (box.left<0 || box.right>innerWidth || box.top<0 || box.bottom>innerHeight)) failures.push('menu outside viewport');
      return failures;
    })()`);
    assertEquals(geometry, [], `C2 geometry ${state} ${width}x${height}`);
    const png = await page.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    await Deno.writeFile(
      `${output}/${Deno.env.get('MELOFON_CAPTURE_STAMP')}-${
        mount ? 'music' : 'root'
      }-${state}-${width}x${height}.png`,
      decodeBase64(png.data),
    );
  }
  await resize(page, 1440, 900);
}

for (const mount of ['', prefix]) {
  Deno.test({
    name: `WebUI browser: C2 resume mark named event and privacy at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async (
        { page, open, release, api, podcast, episodes, send, savedQueue },
      ) => {
        const [episode, played] = episodes;
        const path = `/podcast-episodes/${episode.id}`;
        const row = '.episode-row:first-child';
        const actions = `${row} button[aria-label^="Actions for"]`;
        await send(`${path}/progress`, 'PUT', { positionMs: 22000 });
        await send(`/podcast-episodes/${played.id}/progress`, 'PUT', {
          isPlayed: true,
        });
        await progressDetail(page, podcast);
        await progressLocal(page);
        await verifyEpisodeActions(page);
        await page.poll(
          `document.querySelector(${
            q(row)
          })?.textContent.includes('1:08 left')`,
        );
        await progressCapture(page, mount, 'list');
        for (const state of ['list-played', 'list-none']) {
          await progressCapture(page, mount, state);
        }
        await progressCapture(page, mount, 'row-menu', actions);
        await page.evaluate(
          `document.querySelector(${q(menu)})?.hidePopover()`,
        );
        await page.evaluate('window.progressRequests=[]');
        await progressPlay(page, episode, 22);
        assert(
          await page.evaluate(
            `window.progressRequests.some(r=>r.method==='GET' && r.path===${
              q(api + path)
            })`,
          ),
        );
        // The real slider seeks, then Pause saves the actual media time.
        await click(
          page,
          '.playback-bar [role="slider"][aria-label="Track progress"]',
        );
        await page.poll(`document.querySelector('audio').currentTime >= 40`);
        const paused = await progressPause(page);
        await page.poll(
          `fetch(${
            q(`${api}${path}`)
          }).then(r=>r.json()).then(d=>Math.abs(d.episode.progress.positionMs-${paused})<200)`,
        ).catch(async (error) => {
          console.log('C2 pause boundary', {
            paused,
            episode: (await read<{ episode: Episode }>(page, path, api)).episode
              .progress,
            requests: await page.evaluate(
              `window.progressRequests.filter(r=>r.path.endsWith('/progress'))`,
            ),
            audio: await page.evaluate(
              `({src:document.querySelector('audio').currentSrc,time:document.querySelector('audio').currentTime,paused:document.querySelector('audio').paused})`,
            ),
          });
          throw error;
        });
        assertEquals(await read(page, '/me/queue', api), savedQueue);
        await page.send('Page.reload');
        await heading(page, 'Signal Path');
        await settledEpisodeList(page);
        // Output kind is intentionally page-local; choose This browser again.
        await progressLocal(page);
        await progressPlay(page, episode, (paused - 200) / 1000);
        await progressPause(page);
        // A separate same-person browser advances the server while this audio is paused.
        const other = await open();
        await progressDetail(other, podcast);
        await write(
          other,
          `${path}/progress`,
          'PUT',
          { positionMs: 65000 },
          api,
        );
        const newer =
          (await read<{ episode: Episode }>(other, path, api)).episode.progress;
        await page.evaluate(
          `window.progressRequests=[]; window.progressEvents=[]`,
        );
        await page.evaluate(
          `document.dispatchEvent(new Event('visibilitychange'))`,
        );
        assertEquals(
          (await read<{ episode: Episode }>(other, path, api)).episode.progress,
          newer,
        );
        const stillPaused = await page.evaluate<number>(
          `document.querySelector('audio').currentTime`,
        );
        await click(page, '.playback-bar button[aria-label="Play"]');
        await page.poll(
          `!document.querySelector('audio').paused && document.querySelector('audio').currentTime > ${stillPaused}`,
        );
        assert(
          await page.evaluate(
            `document.querySelector('audio').currentTime < 65`,
          ),
          'Same-tab Play resumes paused audio, not the newer server place',
        );
        await progressPause(page);
        // Mark mutates only the flag; active audio keeps its source and advances.
        await click(page, '.playback-bar button[aria-label="Play"]');
        await page.poll(`!document.querySelector('audio').paused`);
        const before = await page.evaluate<{ src: string; time: number }>(
          `({src:document.querySelector('audio').currentSrc,time:document.querySelector('audio').currentTime})`,
        );
        await click(page, actions);
        await button(page, menu, 'Mark as played');
        await page.poll(
          `document.querySelector(${q(row)})?.textContent.includes('Played')`,
        );
        await click(page, actions);
        await page.poll(
          `document.querySelector(${
            q(menu)
          })?.textContent.includes('Mark as not played')`,
        );
        await button(page, menu, 'Mark as not played');
        await page.poll(
          `document.querySelector(${q(row)})?.textContent.includes('left')`,
        );
        await page.poll(
          `document.querySelector('audio').currentTime>${before.time}`,
        );
        assertEquals(
          await page.evaluate(
            `({src:document.querySelector('audio').currentSrc,paused:document.querySelector('audio').paused})`,
          ),
          { src: before.src, paused: false },
        );
        await progressPause(page);
        console.log(
          'C2 prior pause/event sequence',
          mount || '/',
          await page.evaluate(
            `JSON.stringify(window.progressTrace.slice(-12))`,
          ),
        );
        // Audio pause is not a save/event barrier. Event frames carry only ids,
        // so a fresh subscriber after all write ACKs isolates the one named event.
        await page.poll(`window.progressRequests
          .filter(r=>r.method==='PUT' && r.path.endsWith('/progress'))
          .every(r=>r.status===200 && r.consumed)`);
        const named = await open();
        await progressDetail(named, podcast);
        assertEquals(
          await named.evaluate('document.visibilityState'),
          'visible',
        );
        // Retain the exact point-read, node, focus, scroll and busy assertions.
        await click(named, actions);
        await named.evaluate(`(() => {
        window.progressRequests=[];
        window.progressIdentity={row:document.querySelector(${
          q(row)
        }),menu:document.querySelector(${q(menu)}),
          focus:document.activeElement,scroll:document.querySelector('.catalog-scroll').scrollTop};
        window.progressBusy=false;
        window.progressObserver=new MutationObserver(()=>{
          if ([...document.querySelectorAll('.results-status')].some(e=>e.textContent.includes('Loading episodes'))) window.progressBusy=true;
        });
        window.progressObserver.observe(document.querySelector('.detail-body'),{subtree:true,childList:true,characterData:true});
      })()`);
        await write(
          other,
          `${path}/progress`,
          'PUT',
          { positionMs: 30000 },
          api,
        );
        await named.poll(
          `document.querySelector(${
            q(row)
          })?.textContent.includes('1:00 left')`,
        );
        console.log(
          'C2 after named-event consumer',
          mount || '/',
          await named.evaluate(
            `JSON.stringify(window.progressTrace.slice(-4))`,
          ),
        );
        assertEquals(
          await named.evaluate(`({
        row:window.progressIdentity.row===document.querySelector(${q(row)}),
        menu:window.progressIdentity.menu===document.querySelector(${q(menu)}),
        focus:window.progressIdentity.focus===document.activeElement,
        scroll:window.progressIdentity.scroll===document.querySelector('.catalog-scroll').scrollTop,
        busy:window.progressBusy,
        reads:window.progressRequests.filter(r=>r.method==='GET' && /podcast/.test(r.path)).map(r=>r.path)
      })`),
          {
            row: true,
            menu: true,
            focus: true,
            scroll: true,
            busy: false,
            reads: [api + path],
          },
        );
        await named.evaluate(
          `window.progressObserver.disconnect(); document.querySelector(${
            q(menu)
          })?.hidePopover()`,
        );
        await release(named);
        // Two people have separate detail payloads, rows and progress events.
        const listener = await open('listener');
        await progressDetail(listener, podcast);
        assertEquals(
          (await read<{ episode: Episode }>(listener, path, api)).episode
            .progress,
          null,
        );
        await listener.evaluate('window.progressEvents=[]');
        await send(`${path}/progress`, 'PUT', { positionMs: 31000 });
        await page.poll(
          `document.querySelector(${q(row)})?.textContent.includes('59 left')`,
        );
        assertEquals(
          await listener.evaluate(`({
        progress:document.querySelector(${
            q(row)
          }).textContent.includes('left') || document.querySelector(${
            q(row)
          }).textContent.includes('Played'),
        events:window.progressEvents.filter(e=>e.includes('podcast-progress'))
      })`),
          { progress: false, events: [] },
        );
        await click(page, '.playback-bar [aria-label="Now playing and queue"]');
        await page.poll(`!!document.querySelector('.now-playing-compact')`);
        await progressCapture(
          page,
          mount,
          'compact-menu',
          '.now-playing-compact button[aria-label^="Actions for"]',
        );
        await page.evaluate(
          `document.querySelector(${q(menu)})?.hidePopover()`,
        );
        await click(page, 'button[aria-label="Expand now playing"]');
        await progressCapture(
          page,
          mount,
          'expanded-menu',
          '.now-playing-expanded button[aria-label^="Actions for"]',
        );
        console.log(
          'C2 consumer: fresh resume/reload, same-tab pause, mark flags, named point-only identity, private person and saved queue proven',
          mount || '/',
        );
      },
    );
  });
}

for (const mount of ['', prefix]) {
  Deno.test({
    name: `WebUI browser: C2 fractional media place saves at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async ({ page, api, podcast, episodes }) => {
        const [episode] = episodes;
        const path = `/podcast-episodes/${episode.id}`;
        await progressDetail(page, podcast);
        await progressLocal(page);
        await progressPlay(page, episode, 0);
        // HTMLMediaElement time is fractional seconds, not integer milliseconds.
        // Hold a real seeked frame to make that media-domain boundary deterministic.
        await page.evaluate(`(() => {
        const audio=document.querySelector('audio');
        audio.playbackRate=0;
        audio.currentTime=40.123456;
      })()`);
        await page.poll(
          `!document.querySelector('audio').seeking && document.querySelector('audio').currentTime===40.123456`,
        );
        await page.evaluate('window.progressRequests=[]');
        await progressPause(page);
        await page.poll(
          `window.progressRequests.some(r=>r.path.endsWith('/progress') && r.status)`,
        );
        const requests = await page.evaluate<
          { body: string; status: number }[]
        >(
          `window.progressRequests.filter(r=>r.path.endsWith('/progress'))`,
        );
        const progress =
          (await read<{ episode: Episode }>(page, path, api)).episode.progress;
        console.log('C2 fractional position boundary', { requests, progress });
        assertEquals(requests.map(({ body, status }) => ({ body, status })), [{
          body: '{"positionMs":40123}',
          status: 200,
        }]);
        assertEquals(progress?.positionMs, 40123);
      },
    );
  });

  Deno.test({
    name:
      `WebUI browser: C2 fresh read failure and absent feature at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async ({ page, open, api, podcast, episodes, send, savedQueue }) => {
        const [episode] = episodes;
        const path = `/podcast-episodes/${episode.id}`;
        await send(`${path}/progress`, 'PUT', { positionMs: 22000 });
        await progressDetail(page, podcast);
        await progressLocal(page);
        const saved =
          (await read<{ episode: Episode }>(page, path, api)).episode.progress;
        await page.evaluate(
          `window.progressRequests=[]; window.failProgressRead=${
            q(api + path)
          }`,
        );
        await click(page, `button[aria-label=${q(`Play ${episode.title}`)}]`);
        await page.poll(
          `document.querySelector('.toast-host')?.textContent.includes('Fresh episode read failed')`,
        );
        assertEquals(
          await page.evaluate(`({
        paused:document.querySelector('audio').paused,
        source:document.querySelector('audio').getAttribute('src'),
        puts:window.progressRequests.filter(r=>r.method==='PUT' && r.path.endsWith('/progress')),
        gets:window.progressRequests.filter(r=>r.method==='GET' && r.path===${
            q(api + path)
          }).length
      })`),
          { paused: true, source: null, puts: [], gets: 1 },
        );
        assertEquals(
          (await read<{ episode: Episode }>(page, path, api)).episode.progress,
          saved,
        );
        // Discovery removes only podcast-progress; real part-A audio still plays.
        const absent = await open('collections-admin', true);
        await progressDetail(absent, podcast);
        await progressLocal(absent);
        await absent.evaluate('window.progressRequests=[]');
        assertEquals(
          await absent.evaluate(`({
        menus:!!document.querySelector('.episode-row button[aria-label^="Actions for"]'),
        copy:/\\bleft\\b|Played/.test(document.querySelector('ul[aria-label="Podcast episodes"]').textContent)
      })`),
          { menus: false, copy: false },
        );
        await progressPlay(absent, episode, 0);
        await progressPause(absent);
        assertEquals(
          await absent.evaluate(
            `window.progressRequests.filter(r=>r.path.endsWith('/progress') || r.path===${
              q(api + path)
            })`,
          ),
          [],
        );
        await absent.send('Page.navigate', { url: 'about:blank' });
        assertEquals(
          (await read<{ episode: Episode }>(page, path, api)).episode.progress,
          saved,
        );
        assertEquals(await read(page, '/me/queue', api), savedQueue);
        console.log(
          'C2 consumer: failed fresh GET leaves audio unset and progress unchanged; absent feature retains part-A playback without copy/menu/save',
          mount || '/',
        );
      },
    );
  });

  Deno.test({
    name: `WebUI browser: C2 current and noncurrent Start over at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async ({ page, api, podcast, episodes, send }) => {
        const [episode, other] = episodes;
        const path = `/podcast-episodes/${episode.id}`;
        await send(`${path}/progress`, 'PUT', { positionMs: 22000 });
        await send(`/podcast-episodes/${other.id}/progress`, 'PUT', {
          positionMs: 35000,
        });
        await progressDetail(page, podcast);
        await progressLocal(page);
        await progressPlay(page, episode, 22);
        await progressPause(page);
        await click(
          page,
          '.episode-row:first-child button[aria-label^="Actions for"]',
        );
        await button(page, menu, 'Start over');
        await page.poll(`(() => {
        const audio=document.querySelector('audio');
        return !audio.paused && audio.currentTime>0 && audio.currentTime<2;
      })()`);
        await progressPause(page);
        await page.evaluate('window.progressRequests=[]');
        await click(
          page,
          '.episode-row:nth-child(2) button[aria-label^="Actions for"]',
        );
        await button(page, menu, 'Start over');
        await progressPlayResult(page, other, 0);
        assert(
          await page.evaluate(`document.querySelector('audio').currentTime<2`),
        );
        assertEquals(
          await page.evaluate(`window.progressRequests
        .filter(r=>r.path.startsWith(${
            q(`${api}/podcast-episodes/${other.id}`)
          }))
        .map(r=>({method:r.method,path:r.path,body:r.body??null})).slice(0,2)`),
          [{
            method: 'PUT',
            path: `${api}/podcast-episodes/${other.id}/progress`,
            body: '{"positionMs":0}',
          }, {
            method: 'GET',
            path: `${api}/podcast-episodes/${other.id}`,
            body: null,
          }],
        );
        // A held zero followed by a newer Pause must not start the older episode.
        await page.evaluate(
          `window.holdProgressPath=${
            q(`${api}/podcast-episodes/${episode.id}/progress`)
          }; window.releaseProgressSave=null; window.progressAudioStarts=[]; window.progressRequests=[]`,
        );
        await click(
          page,
          '.episode-row:first-child button[aria-label^="Actions for"]',
        );
        await button(page, menu, 'Start over');
        await page.poll(`typeof window.releaseProgressSave==='function'`);
        await click(page, '.playback-bar button[aria-label="Pause"]');
        await page.evaluate('window.releaseProgressSave()');
        await page.poll(`window.progressRequests.some(r=>r.method==='PUT' &&
          r.path===${q(`${api}/podcast-episodes/${episode.id}/progress`)} &&
          r.body==='{"positionMs":0}' && r.consumed)`);
        assertEquals(
          await page.evaluate(`({
          paused:document.querySelector('audio').paused,
          title:document.querySelector('.playback-title').textContent,
          starts:window.progressAudioStarts.length
        })`),
          { paused: true, title: other.title, starts: 0 },
        );
        console.log(
          'C2 consumer: current Start over preserves occurrence; noncurrent zero precedes real audio; newer Pause withdraws held zero',
          mount || '/',
        );
      },
    );
  });
}

async function progressPlayResult(
  page: Browser,
  episode: Episode,
  offset: number,
) {
  await page.poll(`(() => {
    const audio=document.querySelector('audio');
    return audio && !audio.paused && audio.currentTime>${offset} &&
      document.querySelector('.playback-title')?.textContent.includes(${
    q(episode.title)
  });
  })()`);
}

/** Holds the audio at one place while it plays. A pause would count as Pause. */
async function progressFrame(page: Browser, seconds: number) {
  await page.evaluate(`(() => {
    const audio=document.querySelector('audio');
    audio.playbackRate=0;
    audio.currentTime=${seconds};
  })()`);
  await page.poll(
    `!document.querySelector('audio').seeking && Math.trunc(document.querySelector('audio').currentTime*1000)===${
      Math.trunc(seconds * 1000)
    }`,
  );
}

Deno.test({
  name: 'WebUI browser: a pause from outside counts as Pause',
  ignore,
}, async () => {
  await progressBrowserFixture('', async ({ page, api, podcast, episodes }) => {
    const [a, b] = episodes;
    const element = `document.querySelector('audio')`;
    function shows(label: 'Play' | 'Pause') {
      return page.poll(`!!document.querySelector(
        '.playback-bar button[aria-label="${label}"]:enabled') &&
        navigator.mediaSession.playbackState===${
        q(label === 'Play' ? 'paused' : 'playing')
      }`);
    }
    const place = () =>
      page.evaluate<number>(`Math.trunc(${element}.currentTime*1000)`);
    await progressDetail(page, podcast);
    await progressLocal(page);
    await progressPlay(page, a, 0);
    await shows('Pause');
    await page.evaluate(`window.progressRequests=[]; ${element}.pause()`);
    await shows('Play');
    await page.poll(
      `window.progressRequests.some(r=>r.method==='PUT' && r.status===200)`,
    );
    const paused = await place();
    assertEquals(
      (await read<{ episode: Episode }>(
        page,
        `/podcast-episodes/${a.id}`,
        api,
      )).episode.progress?.positionMs,
      paused,
    );
    // The system goes on by itself.
    await page.evaluate(`void ${element}.play()`);
    await shows('Pause');
    await page.poll(`${element}.currentTime*1000>${paused}`);
    await page.evaluate(`${element}.pause()`);
    await shows('Play');
    const again = await place();
    await click(page, '.playback-bar button[aria-label="Play"]');
    await shows('Pause');
    await page.poll(
      `!${element}.paused && ${element}.currentTime*1000>${again}`,
    );

    // Something pauses the next audio while it starts.
    await page.evaluate(`(() => {
      const play=HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play=function () {
        HTMLMediaElement.prototype.play=play;
        const started=play.call(this);
        started.catch(error => window.outsideFailure=error.name);
        this.pause();
        return started;
      };
    })()`);
    await click(page, `button[aria-label=${q(`Play ${b.title}`)}]`);
    await page.poll(`window.outsideFailure==='AbortError'`);
    await shows('Play');
    assertEquals(
      await page.evaluate(`({
        title:document.querySelector('.playback-title')?.textContent.includes(${
        q(b.title)
      }),
        notice:document.querySelector('.toast-host')?.textContent ?? ''
      })`),
      { title: true, notice: '' },
    );
    await click(page, '.playback-bar button[aria-label="Play"]');
    await shows('Pause');
    await page.poll(`!${element}.paused && ${element}.currentTime>0`);
  });
});

for (const mount of ['', prefix]) {
  Deno.test({
    name: `WebUI browser: C2 pending browser place Start over at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async ({ page, api, podcast, episodes, send }) => {
        const [a, b] = episodes;
        const path = `${api}/podcast-episodes/${a.id}`;
        await send(`/podcast-episodes/${a.id}/progress`, 'PUT', {
          positionMs: 10000,
        });
        await progressDetail(page, podcast);
        await progressLocal(page);
        await progressPlay(page, a, 10);
        await page.evaluate(`window.holdProgressPath=${q(path + '/progress')}`);
        await progressFrame(page, 22.123456);
        await progressPlay(page, b, 0);
        await page.poll(`typeof window.releaseProgressSave==='function'`);
        await progressFrame(page, 33.123456);
        await progressPlay(page, a, 22.123);
        await progressFrame(page, 24.123456);
        await progressPlay(page, b, 33.123);
        await page.evaluate(
          `window.progressRequests=[]; window.progressAudioStarts=[];
          window.olderStartOverRead=fetch(${q(path)}).then(r=>r.json())`,
        );
        await page.evaluate('window.olderStartOverRead');
        await click(
          page,
          '.episode-row:first-child button[aria-label^="Actions for"]',
        );
        await button(page, menu, 'Start over');
        assertEquals(
          await page.evaluate(
            `window.progressRequests.filter(r=>r.method==='PUT' &&
              r.path===${q(path + '/progress')})`,
          ),
          [],
          'manual zero waits behind the held write; Play cannot race its receipt',
        );
        assertEquals(
          await page.evaluate(`({
            source:new URL(document.querySelector('audio').currentSrc).pathname,
            probed:window.progressRequests.some(r=>r.method==='HEAD' &&
              r.path===${q(path + '/stream')})
          })`),
          { source: `${api}/podcast-episodes/${b.id}/stream`, probed: false },
          'the held zero has not handed the older episode to actual audio',
        );
        await page.evaluate('window.releaseProgressSave()');
        await progressPlayResult(page, a, 0);
        assert(
          await page.evaluate(`document.querySelector('audio').currentTime<2`),
        );
        const causal = await page.evaluate<{
          zero: { consumed: number; progress: { changedAtMs: number } };
          read: {
            sequence: number;
            consumed: number;
            progress: { changedAtMs: number; positionMs: number };
          };
          head: { sequence: number };
          audio: { sequence: number; position: number };
          older: { sequence: number };
        }>(`(() => {
          const requests=window.progressRequests;
          const zero=requests.find(r=>r.path===${q(path + '/progress')} &&
            r.method==='PUT' && r.body==='{"positionMs":0}' && r.status===200 && r.consumed);
          const audio=window.progressAudioStarts.find(r=>new URL(r.source).pathname===${
          q(path + '/stream')
        });
          const head=requests.find(r=>r.path===${q(path + '/stream')} &&
            r.method==='HEAD' && r.sequence>zero.consumed && r.sequence<audio.sequence);
          const read=requests.filter(r=>r.path===${
          q(path)
        } && r.method==='GET' &&
            r.consumed<head.sequence).at(-1);
          return {zero, read, head, audio, older:requests.find(r=>r.path===${
          q(path)
        } && r.method==='GET')};
        })()`);
        assert(causal.older.sequence < causal.zero.consumed);
        assert(causal.zero.consumed < causal.read.sequence);
        assert(causal.read.consumed < causal.head.sequence);
        assert(causal.head.sequence < causal.audio.sequence);
        assert(
          causal.read.progress.changedAtMs >= causal.zero.progress.changedAtMs,
        );
        assertEquals(causal.read.progress.positionMs, 0);
        assert(causal.audio.position < 2);
        await progressPause(page);
        console.log(
          'C2 pending Start over consumer: old held and waiting browser places superseded by acknowledged PUT0 before fresh Play and real audio zero',
          mount || '/',
        );
      },
    );
  });
}

async function progressClose(observer: Browser, closing: Browser) {
  const { targetInfo } = await closing.send<{
    targetInfo: { targetId: string };
  }>('Target.getTargetInfo');
  const { success } = await observer.send<{ success: boolean }>(
    'Target.closeTarget',
    { targetId: targetInfo.targetId },
  );
  assertEquals(success, true);
  await until(async () => {
    const { targetInfos } = await observer.send<{
      targetInfos: { targetId: string }[];
    }>('Target.getTargets');
    return targetInfos.every(({ targetId }) =>
      targetId !== targetInfo.targetId
    );
  });
}

async function progressReceiverOffset(
  receiver: Awaited<ReturnType<typeof radioReceiver>>,
  offsetMs: number,
  before = new Map(
    receiver.sessions.map((session) => [session, session.audioPayloads.length]),
  ),
) {
  const frame = Number(pcmOrigin({ startMs: offsetMs }));
  const expected = wave(frame + 128, 1000).subarray(44 + frame * 4);
  let consumed = false;
  await until(() => {
    for (const session of receiver.sessions) {
      const payloads = session.audioPayloads.slice(before.get(session) ?? 0);
      if (payloads.length < 4) continue;
      const pcm = decodeReceiverAudio(session.sdp, payloads);
      let first = 0;
      while (
        first + 4 <= pcm.length &&
        pcm.subarray(first, first + 4).every((value) => value === 0)
      ) first += 4;
      if (first + expected.length > pcm.length) continue;
      assertEquals(
        pcm.subarray(first, first + expected.length),
        expected,
        `first receiver sound is the selected ${offsetMs}ms origin`,
      );
      consumed = true;
      return true;
    }
    return false;
  });
  assert(consumed, `receiver decoded 128 exact frames from ${offsetMs}ms`);
  console.log('C2 receiver decoded offset', { offsetMs, frame, frames: 128 });
}

/** Only this Pause's consumed canonical receipt can select the receiver origin. */
async function progressReceiverPauseReceipt(
  page: Browser,
  path: string,
  boundary: number,
  signal: AbortSignal,
) {
  let receipt: {
    sequence: number;
    acknowledged: number;
    consumed: number;
    progress: { positionMs: number };
  } | undefined;
  await until(async () => {
    if (signal.aborted) return true;
    receipt = await page.evaluate(`(() => {
      window.receiverPauseWaitObserved=++window.progressSequence;
      const receipt=window.progressRequests.find(r=>r.method==='PUT' &&
        r.path===${q(path)} && r.sequence>${boundary} && r.status===200 &&
        r.consumed && Number.isInteger(r.progress?.positionMs));
      if (receipt) window.receiverPauseWaitCompleted=++window.progressSequence;
      return receipt;
    })()`);
    return !!receipt;
  });
  signal.throwIfAborted();
  assert(receipt);
  return receipt;
}

for (const mount of ['', prefix]) {
  Deno.test({
    name:
      `WebUI browser: C2 receiver round trip and household Start over at ${mount}/`,
    ignore,
  }, async () => {
    const receiver = await radioReceiver();
    try {
      await progressBrowserFixture(
        mount,
        async ({ page, open, api, podcast, episodes, send, savedQueue }) => {
          const [episode, other] = episodes;
          const path = `/podcast-episodes/${episode.id}`;
          await send(`${path}/progress`, 'PUT', { positionMs: 22000 });
          await progressDetail(page, podcast);
          await progressLocal(page);
          await progressPlay(page, episode, 22);
          const movingPosition = await page.poll<number>(
            `(() => {
              const position=Math.trunc(document.querySelector('audio').currentTime*1000);
              return position>22000 && position;
            })()`,
          );
          const progressPath = api + path + '/progress';
          const boundary = await page.evaluate<number>(`(() => {
            window.holdProgressPath=${q(progressPath)};
            window.receiverPauseWaitObserved=0;
            window.receiverPauseWaitCompleted=0;
            return window.progressSequence;
          })()`);
          const controller = new AbortController();
          let waiter:
            | ReturnType<typeof progressReceiverPauseReceipt>
            | undefined;
          let browserPlace: number;
          try {
            await progressPause(page);
            await page.poll(
              `typeof window.releaseProgressSave==='function' &&
               window.progressRequests.some(r=>r.method==='PUT' &&
                 r.path===${q(progressPath)} &&
                 r.sequence>${boundary} && !r.status)`,
            );
            assert(
              await page.evaluate(
                `window.progressRequests.some(r=>r.method==='PUT' &&
                  r.path===${q(progressPath)} &&
                  r.sequence<=${boundary} && r.status===200)`,
              ),
              'the successful seed remains present while Pause is held',
            );
            assertEquals(
              (await read<{ episode: Episode }>(page, path, api)).episode
                .progress!.positionMs,
              22000,
              'the before-send hold leaves the seed on the server',
            );
            waiter = progressReceiverPauseReceipt(
              page,
              progressPath,
              boundary,
              controller.signal,
            );
            await page.poll(`window.receiverPauseWaitObserved>${boundary}`);
            console.log(
              'C2 receiver held Pause',
              await page.evaluate(`({
                mount:${q(mount || '/')}, boundary:${boundary},
                movingPosition:${movingPosition},
                observed:window.receiverPauseWaitObserved,
                completed:window.receiverPauseWaitCompleted,
                writes:window.progressRequests.filter(r=>r.method==='PUT' &&
                  r.path===${q(progressPath)})
              })`),
            );
            assertEquals(
              await page.evaluate('window.receiverPauseWaitCompleted'),
              0,
              'the receipt waiter cannot complete from the older seed',
            );
            await page.evaluate('window.releaseProgressSave()');
            const pause = await waiter;
            browserPlace = pause.progress.positionMs;
            assert(pause.sequence > boundary);
            assert(pause.acknowledged > pause.sequence);
            assert(pause.consumed > pause.acknowledged);
            assert(browserPlace > 22000);
            assertEquals(
              (await read<{ episode: Episode }>(page, path, api)).episode
                .progress!.positionMs,
              browserPlace,
              'the server place equals Pause own consumed canonical receipt',
            );
            console.log('C2 receiver Pause receipt', {
              mount: mount || '/',
              boundary,
              pause,
            });
          } finally {
            const drained = waiter?.catch(() => {});
            controller.abort();
            try {
              await page.evaluate(`window.holdProgressPath=null;
                window.releaseProgressSave?.(); delete window.releaseProgressSave`);
            } finally {
              await drained;
              await page.evaluate(`delete window.receiverPauseWaitObserved;
                delete window.receiverPauseWaitCompleted`);
            }
          }
          const { players } = await read<{ players: PlayerSummary[] }>(
            page,
            '/players',
            api,
          );
          const target = players.find((row) => row.isDefault)!;
          const player = `/players/${encodeURIComponent(target.id)}`;
          const { speaker } = await send<{ speaker: { id: string } }>(
            '/speakers',
            'POST',
            {
              protocol: 'airplay',
              address: '127.0.0.1',
              port: receiver.port,
              name: 'Study',
            },
          );
          await send(
            `${player}/speakers/${encodeURIComponent(speaker.id)}`,
            'PUT',
            {},
          );
          await click(page, '.playback-bar .player-picker');
          await click(page, `${menu} [aria-label="Household players"] button`);
          const first = new Map(
            receiver.sessions.map((s) => [s, s.audioPayloads.length]),
          );
          await click(page, `button[aria-label=${q(`Play ${episode.title}`)}]`);
          await page.poll(
            `fetch(${q(api + player)}).then(r=>r.json()).then(d=>
              d.player.state==='playing' && d.player.current?.episode?.id===${
              q(episode.id)
            } && d.player.positionMs>${browserPlace + 500})`,
          );
          await progressReceiverOffset(receiver, browserPlace, first);
          await click(page, '.playback-bar button[aria-label="Pause"]');
          await page.poll(
            `fetch(${
              q(api + path)
            }).then(r=>r.json()).then(d=>d.episode.progress?.positionMs>${
              browserPlace + 500
            })`,
          );
          const speakerPlace =
            (await read<{ episode: Episode }>(page, path, api)).episode
              .progress!
              .positionMs;
          const fresh = await open();
          await progressDetail(fresh, podcast);
          await progressLocal(fresh);
          await fresh.evaluate('window.progressRequests=[]');
          assert(
            await progressPlay(fresh, episode, speakerPlace / 1000) <
              speakerPlace / 1000 + 2,
          );
          assert(
            await fresh.evaluate(
              `window.progressRequests.some(r=>r.method==='GET' && r.path===${
                q(api + path)
              })`,
            ),
          );
          await progressPause(fresh);
          // Current household entry: seek zero and Play, never a fresh selection.
          const current = new Map(
            receiver.sessions.map((s) => [s, s.audioPayloads.length]),
          );
          await click(
            page,
            '.episode-row:first-child button[aria-label^="Actions for"]',
          );
          await button(page, menu, 'Start over');
          await progressReceiverOffset(receiver, 0, current);
          await page.poll(
            `fetch(${q(api + player)}).then(r=>r.json()).then(d=>
              d.player.state==='playing' && d.player.current?.episode?.id===${
              q(episode.id)
            } && d.player.positionMs<5000)`,
          );
          await click(page, '.playback-bar button[aria-label="Pause"]');
          // Noncurrent household entry: acknowledged PUT0, then normal Play.
          await send(`/podcast-episodes/${other.id}/progress`, 'PUT', {
            positionMs: 35000,
          });
          const noncurrent = new Map(
            receiver.sessions.map((s) => [s, s.audioPayloads.length]),
          );
          await page.evaluate('window.progressRequests=[]');
          await click(
            page,
            '.episode-row:nth-child(2) button[aria-label^="Actions for"]',
          );
          await button(page, menu, 'Start over');
          await page.poll(
            `fetch(${q(api + player)}).then(r=>r.json()).then(d=>
              d.player.state==='playing' && d.player.current?.episode?.id===${
              q(other.id)
            } && d.player.positionMs<5000)`,
          );
          await progressReceiverOffset(receiver, 0, noncurrent);
          const writes = await page.evaluate<{ path: string; body: string }[]>(
            `window.progressRequests.filter(r=>r.method==='PUT' || r.method==='POST')`,
          );
          assertEquals(
            writes[0].path,
            `${api}/podcast-episodes/${other.id}/progress`,
          );
          assertEquals(writes[0].body, '{"positionMs":0}');
          assertEquals(writes[1].path, `${api}${player}/queue/items`);
          await click(page, '.playback-bar button[aria-label="Pause"]');
          assertEquals(await read(page, '/me/queue', api), savedQueue);
          console.log(
            'C2 receiver consumer: browser saved place decoded on receiver, speaker saved place freshly resumed in new browser, current and noncurrent household Start over decoded at zero, saved queue unchanged',
            { mount: mount || '/', browserPlace, speakerPlace },
          );
        },
      );
    } finally {
      receiver.close();
    }
  });
}

for (const mount of ['', prefix]) {
  Deno.test({
    name:
      `WebUI browser: C2 actual hidden close and waiting places at ${mount}/`,
    ignore,
  }, async () => {
    await progressBrowserFixture(
      mount,
      async ({ page, open, api, podcast, episodes, send }) => {
        const path = (episode: Episode) =>
          `/podcast-episodes/${episode.id}/progress`;
        const detail = (episode: Episode) => `/podcast-episodes/${episode.id}`;
        const [a, b, c] = episodes;
        const playing = await open('collections-admin', false, true);
        await progressDetail(playing, podcast);
        await progressLocal(playing);
        await playing.send('Page.bringToFront');
        await progressPlay(playing, a, 0);
        await progressFrame(playing, 20.123456);
        await playing.evaluate('window.progressRequests=[]');
        await page.send('Page.bringToFront');
        await playing.poll(`document.visibilityState==='hidden'`);
        await page.poll(
          `fetch(${
            q(api + detail(a))
          }).then(r=>r.json()).then(d=>d.episode.progress?.positionMs===20123)`,
        );
        assertEquals(
          await playing.evaluate(
            `window.progressRequests.filter(r=>r.method==='PUT' && r.path.endsWith('/progress')).map(r=>({body:r.body,keepalive:r.keepalive,status:r.status}))`,
          ),
          [{ body: '{"positionMs":20123}', keepalive: true, status: 200 }],
        );
        await playing.send('Page.bringToFront');
        if (
          await playing.evaluate(
            `!!document.querySelector('.playback-bar button[aria-label="Pause"]')`,
          )
        ) await progressPause(playing);
        // The paused occurrence must not overwrite another device on real close.
        await send(path(a), 'PUT', { positionMs: 65000 });
        const newer =
          (await read<{ episode: Episode }>(page, detail(a), api)).episode
            .progress;
        await page.evaluate(
          `localStorage.setItem('progressCloseReceipts','[]')`,
        );
        await progressClose(page, playing);
        assertEquals(
          await page.evaluate(
            `JSON.parse(localStorage.getItem('progressCloseReceipts'))`,
          ),
          [],
        );
        assertEquals(
          (await read<{ episode: Episode }>(page, detail(a), api)).episode
            .progress,
          newer,
        );
        // Hold one normal save before fetch. Later facts for A, B and C must
        // all dispatch on actual target closure, independently of that request.
        const closing = await open('collections-admin', false, true);
        await progressDetail(closing, podcast);
        await progressLocal(closing);
        await closing.send('Page.bringToFront');
        await progressPlay(closing, a, 65);
        await closing.evaluate(
          `window.holdProgressPath=${
            q(api + path(a))
          }; localStorage.setItem('progressCloseReceipts','[]')`,
        );
        await progressFrame(closing, 22.123456);
        await progressPlay(closing, b, 0);
        await closing.poll(`typeof window.releaseProgressSave==='function'`);
        await progressFrame(closing, 33.123456);
        await progressPlay(closing, c, 0);
        await progressFrame(closing, 44.123456);
        await progressPlay(closing, a, 22.123);
        await progressFrame(closing, 23.123456);
        await progressClose(page, closing);
        for (
          const [episode, value] of [[a, 23123], [b, 33123], [
            c,
            44123,
          ]] as const
        ) {
          await page.poll(
            `fetch(${
              q(api + detail(episode))
            }).then(r=>r.json()).then(d=>d.episode.progress?.positionMs===${value})`,
          );
        }
        assertEquals(
          await page.evaluate(
            `JSON.parse(localStorage.getItem('progressCloseReceipts')).filter(r=>r.keepalive).map(r=>({path:r.path,body:r.body})).sort((a,b)=>a.path.localeCompare(b.path))`,
          ),
          [[a, 23123], [b, 33123], [c, 44123]].map(([episode, value]) => ({
            path: api + path(episode as Episode),
            body: JSON.stringify({ positionMs: value }),
          })).sort((a, b) => a.path.localeCompare(b.path)),
        );
        const resumed = await open();
        await progressDetail(resumed, podcast);
        await progressLocal(resumed);
        assert(await progressPlay(resumed, c, 44.123) < 46);
        await progressPause(resumed);
        const finalPath = api + path(c);
        await resumed.poll(
          `window.progressRequests.some(r=>r.method==='PUT' &&
            r.path===${q(finalPath)} && r.consumed>r.acknowledged)`,
        );
        const beforeSignOut =
          (await read<{ episode: Episode }>(page, detail(c), api)).episode
            .progress!;
        await progressPlay(resumed, c, 44.123);
        await resumed.evaluate(`location.hash='#/settings'`);
        await heading(resumed, 'Settings');
        await progressFrame(resumed, 55.123456);
        assert(beforeSignOut.positionMs < 55123);
        await resumed.evaluate(
          `window.progressRequests=[]; window.holdProgressPath=${q(finalPath)}`,
        );
        try {
          await button(resumed, main, 'Sign out');
          await resumed.poll(`typeof window.releaseProgressSave==='function'`);
          assertEquals(
            await resumed.evaluate(
              `window.progressRequests.filter(r=>r.method==='PUT' &&
                r.path===${q(finalPath)}).map(r=>({
                  body:r.body,acknowledged:r.acknowledged,consumed:r.consumed
                }))`,
            ),
            [{ body: '{"positionMs":55123}' }],
            'final native movement is held before its canonical receipt',
          );
          assertEquals(
            await resumed.evaluate(
              `window.progressRequests.filter(r=>r.method==='DELETE' &&
                r.path===${q(api + '/session')}).length`,
            ),
            0,
            'session DELETE cannot start while the final progress PUT is held',
          );
        } finally {
          await resumed.evaluate(
            `window.holdProgressPath=null; window.releaseProgressSave?.()`,
          );
        }
        await resumed.poll(`!!document.querySelector('.sign-in')`);
        const signOut = await resumed.evaluate<{
          saved: {
            sequence: number;
            acknowledged: number;
            consumed: number;
            status: number;
            progress: NonNullable<Episode['progress']>;
          };
          deleted: { sequence: number; status: number };
        }>(`({
          saved:window.progressRequests.find(r=>r.method==='PUT' &&
            r.path===${q(finalPath)}),
          deleted:window.progressRequests.find(r=>r.method==='DELETE' &&
            r.path===${q(api + '/session')})
        })`);
        assertEquals(signOut.saved.status, 200);
        assert(signOut.saved.acknowledged > signOut.saved.sequence);
        assert(signOut.saved.consumed > signOut.saved.acknowledged);
        assert(signOut.deleted.sequence > signOut.saved.consumed);
        assertEquals(signOut.deleted.status, 204);
        assertEquals(signOut.saved.progress.positionMs, 55123);
        assertEquals(
          (await read<{ episode: Episode }>(page, detail(c), api)).episode
            .progress,
          signOut.saved.progress,
          'authenticated observer sees the whole final canonical row and timestamp',
        );
        assert(
          await resumed.evaluate(
            `document.querySelector('audio').paused &&
              !document.querySelector('audio').getAttribute('src')`,
          ),
          'sign-out stops and releases native audio',
        );
        console.log(
          'C2 lifecycle consumer: real hidden keepalive, idle paused actual tab close retains newer row/timestamp, held lane flushes every waiting episode on actual tab close, new context resumes final place, settings sign-out consumes final native place before DELETE with durable whole row and stopped audio',
          { mount: mount || '/', signOut },
        );
      },
    );
  });
}

async function radioReceiver() {
  const receiver = await startFakeRaop({ captureAudio: true });
  const dns = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  try {
    await waitForBrowser(
      'radio receiver DNS bind at 127.0.0.1:5353',
      new Promise<void>((done, reject) => {
        dns.once('error', reject);
        dns.bind(5353, '127.0.0.1', done);
      }),
    );
    dns.on('message', (message, peer) => {
      const questions = dnsQuestions(message);
      if (!questions || (message[2] & 0x80) !== 0) return;
      dns.send(
        airplayAnswer({
          instance: '001122334455@Radio Room._raop._tcp.local',
          host: 'radio-room.local',
          address: [127, 0, 0, 1],
          port: receiver.port,
          txt: ['tp=UDP', 'am=AppleTV3,1', 'sr=44100', 'ss=16', 'ch=2'],
          id: message.readUInt16BE(0),
          questions,
        }),
        peer.port,
        peer.address,
      );
    });
  } catch (error) {
    receiver.close();
    dns.close();
    throw error;
  }
  return {
    port: receiver.port,
    sessions: receiver.sessions,
    close() {
      receiver.close();
      dns.close();
    },
  };
}

async function ffmpegFixture(root: string, args: string[]) {
  const result = await browserCommand('ffmpeg', ['-v', 'error', ...args], {
    root,
  });
  assert(result.success, new TextDecoder().decode(result.stderr));
}

/** Working proof captures, deliberately not selected final user screenshots. */
async function verifyEpisodeActions(browser: Browser) {
  const list = 'ul[aria-label="Podcast episodes"]';
  let desktopMetrics: unknown;
  for (const width of [1440, 390, 320]) {
    await resize(browser, width, width === 1440 ? 900 : 844);
    await browser.evaluate(
      `new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`,
    );
    const geometry = await browser.evaluate<{
      overflow: boolean;
      outside: unknown[];
      failures: string[];
      metrics: unknown;
      scrollbar: number;
      available: number;
    }>(`(() => {
      const list = document.querySelector(${q(list)});
      const port = list.closest('.catalog-scroll');
      port.scrollLeft = 0;
      const outside = [];
      const failures = [];
      const metrics = [];
      const scrollbar = port.offsetWidth - port.clientWidth -
        parseFloat(getComputedStyle(port).borderLeftWidth) -
        parseFloat(getComputedStyle(port).borderRightWidth);
      if (${width} === 390 && (port.scrollHeight <= port.clientHeight || scrollbar <= 0)) {
        failures.push('390 requires actual vertical overflow and visible scrollbar');
      }
      for (const row of list.querySelectorAll('.episode-row')) {
        row.scrollIntoView({block:'center', inline:'nearest'});
        const areas = [row, list, port].map(el => el.getBoundingClientRect());
        const actions = row.querySelector('.collection-actions');
        const buttons = [...actions.querySelectorAll(':scope > button')];
        const boxes = buttons.map(button => button.getBoundingClientRect());
        const actionBox = actions.getBoundingClientRect();
        const facts = row.querySelector('.collection-row-facts').getBoundingClientRect();
        const center = box => (box.top + box.bottom) / 2;
        if (getComputedStyle(actions).gap !== '8px') failures.push('action gap changed');
        if (${width} === 390 && (boxes.some(box => Math.abs(center(box) - center(boxes[0])) > 0.5) ||
            Math.abs(boxes[0].left - facts.left) > 0.5)) {
          failures.push('390 Play, Remove download and dots must share one left-aligned line');
        }
        if (${width} === 320) {
          for (const [index, box] of boxes.entries()) {
            if ((index === 0 || Math.abs(center(box) - center(boxes[index - 1])) > 0.5) &&
                Math.abs(box.left - actionBox.left) > 0.5) {
              failures.push('320 wrapped line must start at actions left edge');
            }
          }
        }
        if (${width} === 1440 && (getComputedStyle(actions).justifyContent !== 'flex-end' ||
            boxes.some(box => Math.abs(center(box) - center(boxes[0])) > 0.5))) {
          failures.push('desktop alignment changed');
        }
        metrics.push(buttons.map((button, index) => {
          const style = getComputedStyle(button);
          if (${width} === 1440 && button.classList.contains('secondary-action') &&
              style.paddingInlineStart !== (button.classList.contains('station-play') ? '12px' : '24px')) {
            failures.push('desktop inline padding changed');
          }
          return {
            height: boxes[index].height, font: style.font,
            paddingBlock: style.paddingBlock, minHeight: style.minHeight,
            iconWidth: button.classList.contains('icon-button') ? boxes[index].width : null,
          };
        }));
        for (const button of buttons) {
          const box = button.getBoundingClientRect();
          const [rowBox] = areas;
          if (areas.some(area => box.left < area.left - 0.5 ||
              box.right > area.right + 0.5) ||
              box.top < rowBox.top - 0.5 || box.bottom > rowBox.bottom + 0.5 ||
              box.left < 0 || box.right > innerWidth) {
            outside.push({
              episode: row.querySelector('strong').textContent,
              status: row.querySelector('.episode-status').textContent,
              button: button.textContent || button.getAttribute('aria-label'),
              box: box.toJSON(), areas: areas.map(area => area.toJSON()),
            });
          }
        }
      }
      return {
        overflow: list.scrollWidth > list.clientWidth ||
          port.scrollWidth > port.clientWidth ||
          document.documentElement.scrollWidth > innerWidth,
        outside, failures, metrics, scrollbar,
        available: list.querySelector('.collection-actions').getBoundingClientRect().width,
        ...(port.scrollWidth > port.clientWidth ? {
          overflowSources: [...port.querySelectorAll('*')].filter(el => {
            const box = el.getBoundingClientRect();
            return box.width && box.right > port.getBoundingClientRect().right + 0.5;
          }).map(el => ({
            tag: el.tagName, class: el.className,
            width: el.clientWidth, scrollWidth: el.scrollWidth,
          })),
        } : {}),
      };
    })()`);
    console.log('Episode action geometry', width, JSON.stringify(geometry));
    assertEquals(geometry.overflow, false, `Episode overflow at ${width}px`);
    assertEquals(geometry.outside, [], `Episode bounds at ${width}px`);
    assertEquals(geometry.failures, [], `Episode alignment at ${width}px`);
    if (width === 1440) desktopMetrics = geometry.metrics;
    else {
      assertEquals(
        geometry.metrics,
        desktopMetrics,
        `Episode heights, fonts, block padding and icon size at ${width}px`,
      );
    }
  }
  await resize(browser, 1440, 900);
}

async function settledEpisodeList(browser: Browser) {
  await browser.poll(
    `!!document.querySelector('ul[aria-label="Podcast episodes"]') &&
    ![...document.querySelectorAll('.detail-body .results-status')]
      .some(status => /Loading (episodes|podcast)\\.\\.\\./.test(status.textContent))`,
  );
}

async function captureEpisodeStates(
  browser: Browser,
  state: string,
  mount: string,
) {
  const output = Deno.env.get('MELOFON_EPISODE_CAPTURES');
  if (!output) return;
  await Deno.mkdir(output, { recursive: true });
  const openMenu = await browser.evaluate<string | null>(`(() => {
    const id = document.querySelector(${q(menu)})?.id;
    return id ? document.querySelector('button[aria-controls="' + id + '"]')?.getAttribute('aria-label') : null;
  })()`);
  for (
    const [size, width, height] of [
      ['desktop', 1440, 900],
      ['phone', 390, 844],
      ...(state === 'list' && !mount ? [['narrow', 320, 844] as const] : []),
    ] as const
  ) {
    await resize(browser, width, height);
    await browser.evaluate(`new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))))`);
    await settledEpisodeList(browser);
    const row = size === 'narrow'
      ? 2
      : state === 'list'
      ? 1
      : state === 'list-downloaded'
      ? 2
      : state === 'list-new'
      ? 3
      : state === 'list-error' || state === 'failed'
      ? 4
      : null;
    if (row) {
      await browser.evaluate(
        `document.querySelector('.episode-row:nth-child(${row})')?.scrollIntoView({block:'start'})`,
      );
    }
    if (size === 'phone' && state === 'queued-expanded') {
      await browser.evaluate(`(() => {
        const episode = [...document.querySelectorAll('.now-playing-expanded .queue-row')]
          .find(row => row.textContent.includes('Listening after Dark'));
        episode?.scrollIntoView({block:'center'});
      })()`);
    }
    if (openMenu) {
      await browser.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await click(browser, `button[aria-label=${q(openMenu)}]`);
      await browser.poll(`!!document.querySelector(${q(menu)})`);
    }
    await browser.evaluate(`new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))))`);
    const png = await browser.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    await Deno.writeFile(
      `${output}/${mount ? 'music' : 'root'}-${state}-${size}.png`,
      decodeBase64(png.data),
    );
  }
  await resize(browser, 1440, 900);
  await browser.evaluate(`new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))))`);
  if (
    openMenu && !await browser.evaluate(`!!document.querySelector(${q(menu)})`)
  ) {
    await click(browser, `button[aria-label=${q(openMenu)}]`);
  }
}

for (const mount of ['', prefix]) {
  Deno.test({
    name:
      `WebUI browser: episode Play downloads, cancels and plays locally and on speakers at ${mount}/`,
    ignore,
  }, async () => {
    const root = await Deno.makeTempDir({
      prefix: 'melofon-browser-episode-play-',
    });
    const native = `${mount}/api/v1`;
    const audio = wave(44100 * 90, 1000);
    const cover = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    const titles = [
      'The Room Tone of Empty Stations',
      'Listening after Dark',
      'How to Mic a River',
      'The Last Tape Doctor',
      'Foghorns, Ranked',
    ];
    const gates = new Map<
      number,
      ReturnType<typeof Promise.withResolvers<void>>
    >();
    function hold(id: number) {
      const gate = Promise.withResolvers<void>();
      gates.set(id, gate);
      return gate;
    }
    let fail = true;
    const feed = Deno.serve(
      { hostname: '0.0.0.0', port: 0, onListen() {} },
      async (request) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('.wav')) {
          const id = Number(url.pathname.slice(1, -4));
          const gate = gates.get(id);
          if (gate) {
            await waitForBrowser(
              'release episode download',
              gate.promise,
              120_000,
            );
          }
          return id === 3 && fail
            ? new Response(null, { status: 404 })
            : new Response(audio, { headers: { 'Content-Type': 'audio/wav' } });
        }
        if (url.pathname === '/cover.jpg') {
          return new Response(cover, {
            headers: { 'Content-Type': 'image/jpeg' },
          });
        }
        return new Response(
          `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
          <title>Signal Path</title><description>Field recordings and conversations about sound. New episode every Saturday.</description>
          <itunes:image href="${url.origin}/cover.jpg"/>${
            titles.map((title, id) =>
              `<item><guid isPermaLink="false">${id}</guid>
              <title>${title}</title><description>Conversations about listening and recording.</description>
              <pubDate>Sat, ${19 - id} Dec 2026 08:00:00 GMT</pubDate>
              <itunes:duration>1:30</itunes:duration>
              <enclosure url="${url.origin}/${id}.wav" type="audio/wav"/></item>`
            ).join('')
          }</channel></rss>`,
          { headers: { 'Content-Type': 'application/rss+xml' } },
        );
      },
    );
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let browser: Browser | undefined;
    let receiver: Awaited<ReturnType<typeof radioReceiver>> | undefined;
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    try {
      const media = `${root}/media`;
      await Deno.mkdir(media);
      await Deno.writeFile(`${media}/Queue fixture.wav`, audio);
      receiver = await radioReceiver();
      ports.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'browser-episode-play-disposable-secret',
          MELOFON_USER: 'collections-admin',
          MELOFON_PASSWORD: 'browser-collections-password',
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${mount}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      const proxy = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
      await proxy.start();
      const page = browser = await chromium();
      await page.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'light' }],
      });
      await page.send('Page.navigate', { url: `${origin}${mount}/#/podcasts` });
      await resize(page, 1440, 900);
      await fill(page, '.sign-in', 'username', 'collections-admin');
      await fill(page, '.sign-in', 'password', 'browser-collections-password');
      await click(page, '.sign-in button[type=submit]');
      await heading(page, 'Podcasts');
      assertEquals(await page.evaluate('isSecureContext'), false);
      const send = <T>(path: string, method: string, data?: unknown) =>
        write<T>(page, path, method, data, native);
      await send('/admin/settings', 'PATCH', {
        changes: [
          { key: 'podcasts.autoDownloadNewest', value: 0 },
          { key: 'podcasts.requestsPerMinute', value: 600000 },
        ],
      });
      await send('/admin/libraries', 'POST', { name: 'Fixture', path: media });
      await page.poll(
        `fetch(${
          q(`${native}/songs`)
        }).then(r => r.json()).then(d => d.songs?.length === 1)`,
      );
      const { songs: [song] } = await read<{ songs: Song[] }>(
        page,
        '/songs',
        native,
      );
      await send('/me/queue', 'PUT', {
        songIds: [song.id, song.id],
        currentIndex: 0,
        positionMs: 5000,
      });
      const savedQueue = await read(page, '/me/queue', native);
      const { podcast } = await send<{ podcast: Podcast }>(
        '/podcasts',
        'POST',
        {
          feedUrl: `${origin}:${feed.addr.port}/feed.xml`,
        },
      );
      await page.poll(
        `fetch(${
          q(`${native}/podcasts/${podcast.id}/episodes`)
        }).then(r => r.json()).then(d => d.episodes?.length === 5)`,
      );
      const { episodes } = await read<{ episodes: Episode[] }>(
        page,
        `/podcasts/${podcast.id}/episodes`,
        native,
      );
      const episode = (i: number) =>
        episodes.find((row) => row.title === titles[i])!;
      const path = (i: number) =>
        `/podcast-episodes/${encodeURIComponent(episode(i).id)}`;
      const status = (i: number, value: string) =>
        page.poll(
          `fetch(${
            q(`${native}${path(i)}`)
          }).then(r => r.json()).then(d => d.episode.status === ${q(value)})`,
        );
      for (const i of [1, 4, 3]) {
        await send(`${path(i)}/download`, 'POST');
        await status(i, i === 3 ? 'error' : 'completed');
      }
      await click(page, `a[href="#/podcasts/${podcast.id}"]`);
      await heading(page, 'Signal Path');
      const list = 'ul[aria-label="Podcast episodes"]';
      const row = (i: number) => `${list} > li:nth-child(${i + 1})`;
      const play = (i: number) => `button[aria-label="Play ${titles[i]}"]`;
      const pending = (i: number, yes: boolean) =>
        page.poll(
          `document.querySelector(${
            q(row(i))
          })?.textContent.includes('Downloading, then playing') === ${yes}`,
        );
      const picker = '.playback-bar .player-picker';
      await settledEpisodeList(page);
      await verifyEpisodeActions(page);
      await click(page, picker);
      await click(page, `${menu} .picker-local button`);
      await page.poll(
        `document.querySelector(${
          q(picker)
        })?.getAttribute('aria-label') === 'Playback player: This browser'`,
      );
      await click(page, `button[aria-label="Actions for ${titles[0]}"]`);
      await page.poll(
        `[...document.querySelectorAll(${q(`${menu} .menu-action`)})]
          .some(action => /^Mark as (played|not played)$/.test(action.textContent.trim()))`,
      );
      assertEquals(
        await page.evaluate(
          `[...document.querySelectorAll(${q(`${menu} .menu-action`)})]
            .map(action => action.textContent.trim())
            .filter(label => label === 'Play next' || label === 'Add to queue')`,
        ),
        [],
      );
      await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });

      // All four list states, including download-first.
      let first = hold(0);
      await click(page, play(0));
      await pending(0, true);
      await settledEpisodeList(page);
      await verifyEpisodeActions(page);
      await captureEpisodeStates(page, 'list', mount);
      for (
        const [state, i] of [['downloaded', 1], ['new', 2], [
          'error',
          3,
        ]] as const
      ) {
        await page.evaluate(
          `document.querySelector(${
            q(row(i))
          })?.scrollIntoView({block:'center'})`,
        );
        await captureEpisodeStates(page, `list-${state}`, mount);
      }
      assertEquals(
        await page.evaluate(
          `document.querySelector(${
            q(list)
          }).textContent.includes('31:07 left')`,
        ),
        false,
      );
      await button(page, row(0), 'Cancel download');
      first.resolve();
      await status(0, 'deleted');
      await page.poll(
        `document.querySelector(${
          q(row(0))
        })?.textContent.includes('Download removed')`,
      );
      await settledEpisodeList(page);
      await verifyEpisodeActions(page);
      assertEquals(
        await page.evaluate(`document.querySelector('audio')?.paused ?? true`),
        true,
      );

      // Last Play wins, while the superseded download continues normally.
      first = hold(0);
      const second = hold(2);
      await click(page, play(0));
      await pending(0, true);
      await click(page, play(2));
      await pending(2, true);
      await pending(0, false);
      await settledEpisodeList(page);
      await verifyEpisodeActions(page);
      first.resolve();
      await status(0, 'completed');
      assertEquals(
        await page.evaluate(`document.querySelector('audio')?.paused ?? true`),
        true,
      );
      second.resolve();
      const audioElement = 'document.querySelector("audio")';
      const playing = (i: number) =>
        page.poll(
          `${audioElement}?.currentTime > 0 && !${audioElement}.paused && document.querySelector('.playback-title')?.textContent.includes(${
            q(titles[i])
          })`,
        );
      await playing(2);
      await send(`${path(0)}/download`, 'DELETE');
      await page.poll(
        `document.querySelector(${
          q(row(0))
        })?.textContent.includes('Download removed')`,
      );
      const pausedDownload = hold(0);
      await click(page, play(0));
      await pending(0, true);
      await click(page, '.playback-bar button[aria-label="Pause"]');
      await pending(0, false);
      pausedDownload.resolve();
      await status(0, 'completed');
      assertEquals(await page.evaluate(`${audioElement}.paused`), true);

      // Model a phone revoking the tap's activation while downloading.
      // Use a separate episode from the cancellation/requeue scenarios above.
      await send(`${path(4)}/download`, 'DELETE');
      await page.poll(
        `document.querySelector(${
          q(row(4))
        })?.textContent.includes('Download removed')`,
      );
      const blockedDownload = hold(4);
      await click(page, play(4));
      try {
        await pending(4, true);
      } catch (error) {
        console.log(
          'blocked Play admission',
          await read(page, path(4), native),
        );
        console.log(
          'blocked Play row',
          await page.evaluate(
            `document.querySelector(${q(row(4))})?.textContent`,
          ),
        );
        console.log(
          'blocked Play notice',
          await page.evaluate(
            `document.querySelector('.toast-host')?.textContent`,
          ),
        );
        throw error;
      }
      await page.evaluate(`(() => {
        const original = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function() {
          HTMLMediaElement.prototype.play = original;
          return Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
        };
      })()`);
      blockedDownload.resolve();
      await page.poll(
        `document.querySelector('.toast-host')?.textContent.includes('The episode is ready. Press Play to start it in this browser.')`,
      );
      await pending(4, false);
      await status(4, 'completed');
      await click(page, 'button[aria-label="Dismiss notice"]');
      await click(page, play(4));
      await playing(4);
      await click(page, '.playback-bar button[aria-label="Pause"]');

      // A failed Play leaves retry controls, never an autoplay intent.
      await click(page, play(3));
      await status(3, 'error');
      await pending(3, false);
      await page.poll(
        `document.querySelector('.toast-host')?.textContent.includes('The episode download failed.')`,
      );
      await click(page, 'button[aria-label="Dismiss notice"]');
      await captureEpisodeStates(page, 'failed', mount);

      // Downloaded Play, pause/resume, both local layouts and real seeking.
      await click(page, play(1));
      await playing(1);
      await click(page, '.playback-bar [aria-label="Now playing and queue"]');
      await page.poll(
        `document.querySelector('.now-playing-compact .playback-queue')?.textContent.includes('Nothing queued.')`,
      );
      await captureEpisodeStates(page, 'browser-compact', mount);
      await click(page, 'button[aria-label="Expand now playing"]');
      await page.poll(`!!document.querySelector('.now-playing-expanded')`);
      assertEquals(
        await page.evaluate(
          `['Shuffle', 'Previous', 'Next', 'Repeat: off'].every(label =>
        document.querySelector('.now-playing-expanded button[aria-label="' + label + '"]')?.disabled)`,
        ),
        true,
      );
      await click(
        page,
        '.now-playing-expanded [role="slider"][aria-label="Track progress"]',
      );
      await page.poll(`${audioElement}.currentTime >= 40`);
      await captureEpisodeStates(page, 'browser-expanded', mount);
      await click(page, '.now-playing-expanded button[aria-label="Pause"]');
      await page.poll(`${audioElement}.paused`);
      const paused = await page.evaluate<number>(`${audioElement}.currentTime`);
      await click(page, '.now-playing-expanded button[aria-label="Play"]');
      await page.poll(
        `${audioElement}.currentTime > ${paused} && !${audioElement}.paused`,
      );
      await page.evaluate(
        `${audioElement}.currentTime = ${audioElement}.duration - 0.1`,
      );
      await page.poll(
        `document.querySelector('.now-playing-expanded .playback-queue')?.textContent.includes(${
          q(song.label)
        })`,
      );
      assertEquals(await read(page, '/me/queue', native), savedQueue);
      await click(page, 'button[aria-label="Collapse now playing"]');
      await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });

      // Reload drops pending intent even if the download succeeds afterwards.
      await send(`${path(0)}/download`, 'DELETE');
      await page.poll(
        `document.querySelector(${
          q(row(0))
        })?.textContent.includes('Download removed')`,
      );
      const reload = hold(0);
      await click(page, play(0));
      await pending(0, true);
      await page.send('Page.reload');
      await heading(page, 'Signal Path');
      await pending(0, false);
      reload.resolve();
      await status(0, 'completed');
      assertEquals(
        await page.evaluate(`document.querySelector('audio')?.paused ?? true`),
        true,
      );

      // Household Play uses station placement; menu actions don't clear/start.
      const { players } = await read<{ players: PlayerSummary[] }>(
        page,
        '/players',
        native,
      );
      const target = players.find((row) => row.isDefault)!;
      const player = `/players/${encodeURIComponent(target.id)}`;
      const { speaker } = await send<{ speaker: { id: string } }>(
        '/speakers',
        'POST',
        {
          protocol: 'airplay',
          address: '127.0.0.1',
          port: receiver.port,
          name: 'Study',
        },
      );
      await send(
        `${player}/speakers/${encodeURIComponent(speaker.id)}`,
        'PUT',
        {},
      );
      const undownloaded = hold(3);
      fail = false;
      await click(page, picker);
      await click(page, `${menu} [aria-label="Household players"] button`);
      await page.poll(
        `document.querySelector(${q(picker)})?.getAttribute('aria-label') === ${
          q(`Playback player: ${target.name}`)
        }`,
      );
      await click(page, `button[aria-label="Actions for ${titles[3]}"]`);
      await page.poll(
        `[...document.querySelectorAll(${q(`${menu} .menu-action`)})]
          .some(action => /^Mark as (played|not played)$/.test(action.textContent.trim()))`,
      );
      assertEquals(
        await page.evaluate(
          `[...document.querySelectorAll(${q(`${menu} .menu-action`)})]
            .map(action => action.textContent.trim())
            .filter(label => label === 'Play next' || label === 'Add to queue')`,
        ),
        [],
      );
      await page.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await click(page, play(3));
      await pending(3, true);
      undownloaded.resolve();
      await page.poll(
        `fetch(${
          q(`${native}${player}`)
        }).then(r => r.json()).then(d => d.player.state === 'playing' && d.player.current?.episode?.id === ${
          q(episode(3).id)
        })`,
      );
      await until(() =>
        receiver!.sessions.some((session) => session.audioPackets > 0)
      );
      await send(`${player}/pause`, 'POST');
      const beforeClear = await read<QueuePage>(
        page,
        `${player}/queue`,
        native,
      );
      await send(
        `${player}/queue?expectedVersion=${beforeClear.version}`,
        'DELETE',
      );
      await send(`${player}/queue/items`, 'POST', {
        references: [{ kind: 'song', id: song.id }, {
          kind: 'song',
          id: song.id,
        }],
      });
      await click(page, `button[aria-label="Actions for ${titles[1]}"]`);
      await page.poll(`!!document.querySelector(${q(menu)})`);
      await captureEpisodeStates(page, 'list-menu', mount);
      await button(page, menu, 'Add to queue');
      await page.poll(
        `fetch(${
          q(`${native}${player}/queue?view=all&limit=100`)
        }).then(r => r.json()).then(d => d.items.length === 3)`,
      );
      await click(page, play(1));
      try {
        await page.poll(
          `fetch(${
            q(`${native}${player}`)
          }).then(r => r.json()).then(d => d.player.state === 'playing' && d.player.current?.episode?.id === ${
            q(episode(1).id)
          })`,
        );
      } catch (error) {
        console.log(
          'episode playback consumer',
          await read(page, player, native),
        );
        console.log(
          'episode playback notice',
          await page.evaluate(
            `document.querySelector('.toast-host')?.textContent`,
          ),
        );
        throw error;
      }
      const queue = await read<QueuePage>(
        page,
        `${player}/queue?view=all&limit=100`,
        native,
      );
      assertEquals(
        queue.items.filter((item) => item.kind === 'song').length,
        2,
      );
      assertEquals(
        queue.items.filter((item) => item.kind === 'episode').length,
        2,
      );
      await click(page, '.playback-bar [aria-label="Now playing and queue"]');
      await captureEpisodeStates(page, 'queued-compact', mount);
      await click(page, 'button[aria-label="Expand now playing"]');
      await captureEpisodeStates(page, 'speaker', mount);
      await send(`${player}/next`, 'POST');
      await page.poll(
        `document.querySelector('.now-playing-expanded .expanded-track')?.textContent.includes(${
          q(song.label)
        })`,
      );
      await captureEpisodeStates(page, 'queued-expanded', mount);
      await click(page, 'button[aria-label="Collapse now playing"]');
      await captureEpisodeStates(page, 'queued-compact', mount);
      const requests = await Deno.readTextFile(`${root}/requests.log`);
      assert(
        !requests.includes(`POST ${native}/me/playback `),
        'Episodes never report as songs',
      );
      assertEquals(page.exceptions, []);
    } finally {
      for (const gate of gates.values()) gate.resolve();
      await cleanupBrowserFixture(
        root,
        ingress,
        () => browser?.close(),
        () => server?.shutdown(),
        () => receiver?.close(),
        () => feed.shutdown(),
      );
    }
  });
}

Deno.test({
  name: 'WebUI browser: radio CRUD, raw artwork and household playback',
  ignore,
}, async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-radio-' });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let fixtureIngress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  let receiver: Awaited<ReturnType<typeof radioReceiver>> | undefined;
  let stream: Deno.HttpServer | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  try {
    const image = `${root}/station.png`;
    const audio = `${root}/station.mp3`;
    await ffmpegFixture(root, [
      '-f',
      'lavfi',
      '-i',
      'color=c=royalblue:s=96x96',
      '-frames:v',
      '1',
      '-threads',
      '1',
      image,
    ]);
    await ffmpegFixture(root, [
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=10',
      audio,
    ]);
    const bytes = await Deno.readFile(audio);
    stream = Deno.serve(
      { hostname: '0.0.0.0', port: 0, onListen() {} },
      (request) =>
        new URL(request.url).pathname === '/live'
          ? new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg' } })
          : new Response(null, { status: 404 }),
    );
    assert(stream.addr.transport === 'tcp');
    const streamUrl = `${origin}:${stream.addr.port}/live`;
    receiver = await radioReceiver();
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-radio-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: `${origin}${prefix}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const ingress = fixtureIngress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
    );
    await ingress.start();
    const page = browser = await chromium();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page.send('Page.navigate', { url: `${origin}${prefix}/#/radio` });
    await fill(page, '.sign-in', 'username', 'collections-admin');
    await fill(page, '.sign-in', 'password', 'browser-collections-password');
    await click(page, '.sign-in button[type=submit]');
    await heading(page, 'Radio');
    const { speaker } = await write<{ speaker: { id: string } }>(
      page,
      '/speakers',
      'POST',
      {
        protocol: 'airplay',
        address: '127.0.0.1',
        port: receiver.port,
        name: 'Radio Room',
      },
    );
    await write(
      page,
      `/players/1/speakers/${encodeURIComponent(speaker.id)}`,
      'PUT',
    );
    const list = 'ul[aria-label="Radio stations"]';
    const play = `${list} button[aria-label="Play Night Signal"]`;
    const actions = `${list} button[aria-label="Actions for Night Signal"]`;
    await button(page, main, 'New station');
    await fill(page, modal, 'name', 'Night Signal');
    await fill(page, modal, 'streamUrl', streamUrl);
    await fill(page, modal, 'homePageUrl', 'https://example.org/station');
    await button(page, modal, 'Create station');
    await page.poll(
      `!document.querySelector(${q(modal)}) && !!document.querySelector(${
        q(play)
      })`,
    );
    const { radioStations: [station] } = await read<
      { radioStations: RadioStation[] }
    >(page, '/radio-stations');
    assertEquals([station.name, station.streamUrl, station.homePageUrl], [
      'Night Signal',
      streamUrl,
      'https://example.org/station',
    ]);
    assertEquals(
      await page.evaluate(
        `${q('https://example.org/station')} === document.querySelector(${
          q(`${list} a`)
        }).href`,
      ),
      true,
    );
    await click(page, 'button[aria-label="List"]:not(:disabled)');
    await page.poll(
      `!document.querySelector(${
        q(list)
      }).classList.contains('collection-grid')`,
    );
    await click(page, actions);
    await button(page, menu, 'Edit station');
    await fill(page, modal, 'homePageUrl', '');
    await button(page, modal, 'Save changes');
    await page.poll(
      `!document.querySelector(${q(modal)}) && !document.querySelector(${
        q(`${list} a`)
      })`,
    );
    const detail = () =>
      read<{ radioStation: RadioStation }>(
        page,
        `/radio-stations/${station.id}`,
      );
    // Preview facts are filled by the artwork worker asynchronously. Compare
    // fully enriched fallback descriptors, not two unrelated worker states.
    const fallbackArtwork = async () => {
      await page.poll(
        `fetch(${
          q(`${apiRoot}/radio-stations/${station.id}`)
        }, {cache: 'no-store'})
        .then(r => r.json()).then(({radioStation}) => {
          const art = radioStation.artwork;
          return art?.version === ${
          q(station.artwork?.version)
        } && !!art.thumbHash && !!art.dominantColor;
        })`,
      );
      return (await detail()).radioStation.artwork;
    };
    const original = await fallbackArtwork();
    assertEquals((await detail()).radioStation.homePageUrl, null);
    await click(page, actions);
    await button(page, menu, 'Upload artwork');
    const { root: dom } = await page.send<{ root: { nodeId: number } }>(
      'DOM.getDocument',
    );
    const { nodeId } = await page.send<{ nodeId: number }>(
      'DOM.querySelector',
      { nodeId: dom.nodeId, selector: `${modal} input[type=file]` },
    );
    await page.send('DOM.setFileInputFiles', { nodeId, files: [image] });
    await button(page, modal, 'Upload artwork');
    await page.poll(
      `!document.querySelector(${q(modal)}) && (document.querySelector(${
        q(`${list} .artwork-cover`)
      })?.naturalWidth > 0)`,
    );
    const uploaded = (await detail()).radioStation.artwork;
    assert(uploaded);
    assert(uploaded.version !== station.artwork?.version);
    if (Deno.env.get('MELOFON_COLLECTION_SCREENSHOTS')) {
      await click(page, 'button[aria-label="Artwork"]:not(:disabled)');
      await page.poll(
        `document.querySelector(${
          q(list)
        }).classList.contains('collection-grid')`,
      );
      await capture(page, 'radio');
      await click(page, 'button[aria-label="List"]:not(:disabled)');
    }

    const queued = async (count: number) => {
      const queuePath = '/players/1/queue?view=all';
      await page.poll(
        `fetch(${
          q(apiRoot + queuePath)
        }).then(r => r.json()).then(d => d.items?.length === ${count})`,
      );
      const queue = await read<QueuePage>(page, queuePath);
      assertEquals(
        queue.items.map((item) => item.reference),
        Array.from(
          { length: count },
          () => ({ kind: 'station' as const, id: station.id }),
        ),
      );
    };
    const picker = '.playback-bar .player-picker';
    await page.poll(
      `document.querySelector(${q(picker)})?.textContent.includes('1 speaker')`,
    );
    await button(page, list, 'Play');
    await queued(1);
    await click(page, picker);
    await click(page, `${menu} .picker-local button`);
    await page.poll(
      `document.querySelector(${
        q(picker)
      })?.getAttribute('aria-label') === 'Playback player: This browser'`,
    );

    await click(page, actions);
    await button(page, menu, 'Remove uploaded artwork');
    await button(page, modal, 'Remove artwork');
    await page.poll(`!document.querySelector(${q(modal)})`);
    assertEquals(await fallbackArtwork(), original);
    await click(page, actions);
    await page.poll(`!!document.querySelector(${q(menu)})`);
    // An edit from another client invalidates the list while Actions is open.
    // Observe the new facts before clicking; do not reopen the menu.
    const updatedWebsite = 'https://example.org/updated';
    await write(page, `/radio-stations/${station.id}`, 'PATCH', {
      homePageUrl: updatedWebsite,
    });
    await page.poll(
      `document.querySelector(${q(`${list} a`)})?.href === ${
        q(updatedWebsite)
      }`,
    );
    await button(page, menu, 'Delete station');
    await button(page, modal, 'Delete station');
    await page.poll(
      `!document.querySelector(${q(modal)}) && !document.querySelector(${
        q(play)
      })`,
    );
    assertEquals(
      (await read<{ radioStations: RadioStation[] }>(page, '/radio-stations'))
        .radioStations,
      [],
    );
    assertEquals(page.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      fixtureIngress,
      function closeChromium() {
        return browser?.close();
      },
      function shutDownMelofon() {
        return server?.shutdown();
      },
      function closeRadioReceiver() {
        return receiver?.close();
      },
      function shutDownRadioStream() {
        return stream?.shutdown();
      },
    );
  }
});

for (const mount of ['', prefix]) {
  Deno.test({
    name: `WebUI browser: live radio on This browser at ${mount}/`,
    ignore,
  }, async () => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-live-' });
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let browser: Browser | undefined;
    let stream: Deno.HttpServer | undefined;
    const clients = new Map<number, () => void>();
    const hlsReply = Promise.withResolvers<void>();
    let connections = 0;
    let upstreamAvailable = true;
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    try {
      const audio = `${root}/station.mp3`;
      await ffmpegFixture(root, [
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-write_xing',
        '0',
        '-id3v2_version',
        '0',
        audio,
      ]);
      const bytes = await Deno.readFile(audio);
      stream = Deno.serve(
        { hostname: '0.0.0.0', port: 0, onListen() {} },
        async (request) => {
          const { pathname } = new URL(request.url);
          if (pathname === '/hls') {
            await waitForBrowser(
              'release of radio HLS reply',
              hlsReply.promise,
              60_000,
            );
            return new Response(
              '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.ts\n',
              {
                headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
              },
            );
          }
          if (pathname !== '/live') return new Response(null, { status: 404 });
          if (!upstreamAvailable) return new Response(null, { status: 503 });
          const headers = { 'Content-Type': 'audio/mpeg' };
          if (request.method === 'HEAD') return new Response(null, { headers });
          const id = ++connections;
          let tick: ReturnType<typeof setInterval> | undefined;
          function release() {
            clearInterval(tick);
            clients.delete(id);
          }
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              clients.set(id, () => {
                release();
                controller.error(new Error('Fixture stream disconnected'));
              });
              controller.enqueue(bytes);
              tick = setInterval(() => {
                if ((controller.desiredSize ?? 0) > 0) {
                  controller.enqueue(bytes);
                }
              }, 500);
            },
            cancel: release,
          });
          return new Response(body, { headers });
        },
      );
      assert(stream.addr.transport === 'tcp');
      const source = `${origin}:${stream.addr.port}`;
      ports.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'browser-live-disposable-secret',
          MELOFON_USER: 'collections-admin',
          MELOFON_PASSWORD: 'browser-collections-password',
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${mount}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      const proxy = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
      await proxy.start();
      const page = browser = await chromium();
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.send('Page.navigate', { url: `${origin}${mount}/#/radio` });
      await fill(page, '.sign-in', 'username', 'collections-admin');
      await fill(page, '.sign-in', 'password', 'browser-collections-password');
      await click(page, '.sign-in button[type=submit]');
      await heading(page, 'Radio');
      assertEquals(await page.evaluate('isSecureContext'), false);
      const api = `${mount}/api/v1`;
      const { radioStation } = await write<{ radioStation: RadioStation }>(
        page,
        '/radio-stations',
        'POST',
        { name: 'Night Signal', streamUrl: `${source}/live` },
        api,
      );
      const picker = '.playback-bar .player-picker';
      await click(page, picker);
      await click(page, `${menu} .picker-local button`);
      await page.poll(
        `document.querySelector(${
          q(picker)
        })?.getAttribute('aria-label') === 'Playback player: This browser'`,
      );
      const initialQueue = await read(page, '/me/queue', api);
      const relay = `${origin}${api}/radio-stations/${radioStation.id}/stream`;
      const audioElement = `document.querySelector('audio')`;
      const pause = '.playback-bar .transport button[aria-label="Pause"]';
      const resume = '.playback-bar .transport button[aria-label="Play"]';
      const waitForPlaying = async () => {
        await page.poll(`(() => {
          const audio = ${audioElement};
          return audio?.currentSrc === ${
          q(relay)
        } && !audio.paused && audio.currentTime > 0.1;
        })()`);
        assert(clients.size > 0, 'Upstream is open during live playback');
      };
      const pauseAndJoin = async () => {
        await click(page, pause);
        await page.poll(`!${audioElement}?.hasAttribute('src')`);
        // The browser, relay and upstream are independent HTTP consumers.
        const deadline = AbortSignal.timeout(5000);
        while (clients.size) {
          assert(
            !deadline.aborted,
            'Browser timeout waiting for live radio upstream to close',
          );
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      if (mount === prefix) {
        await page.poll(
          `!!document.querySelector('button[aria-label="Play Night Signal"]')`,
        );
        await capture(page, 'radio-browser-idle');
      }
      await click(page, 'button[aria-label="Play Night Signal"]');
      await waitForPlaying();
      assertEquals(
        await page.evaluate(`[
        document.querySelector('.playback-bar .timeline-live')?.textContent,
        !!document.querySelector('.playback-bar [aria-label="Track progress"]'),
        navigator.mediaSession.metadata?.title,
      ]`),
        ['Live', false, 'Night Signal'],
      );
      if (mount === prefix) await capture(page, 'radio-browser');
      const transport = (scope: string) =>
        page.evaluate(
          `Array.from(document.querySelectorAll(${
            q(`${scope} .transport button`)
          }), button => [button.getAttribute('aria-label'), button.disabled])`,
        );
      const barControls = await transport('.playback-bar');
      await click(page, '.playback-title');
      await click(
        page,
        '.now-playing-compact [aria-label="Expand now playing"]',
      );
      await page.poll(
        `!!document.querySelector('.now-playing-expanded .transport')`,
      );
      if (mount === prefix) await capture(page, 'radio-browser-expanded');
      const expandedControls = await transport('.now-playing-expanded');
      const liveControls = [
        ['Shuffle', true],
        ['Previous', true],
        ['Pause', false],
        ['Next', true],
        ['Repeat: off', true],
      ];
      assertEquals(barControls, liveControls, 'Live playback bar controls');
      assertEquals(expandedControls, liveControls, 'Live expanded controls');
      const looks: Record<number, unknown> = {};
      for (const width of [390, 1440]) {
        await resize(page, width, 900);
        looks[width] = await page.evaluate(
          `Object.fromEntries(['Lyrics', 'Next', 'Pause'].map(label => {
            const button = document.querySelector(
              '.now-playing-expanded button[aria-label="' + label + '"]');
            return [label, [button.disabled, getComputedStyle(button).opacity]];
          }))`,
        );
      }
      const look = {
        Lyrics: [true, '0.55'],
        Next: [true, '0.55'],
        Pause: [false, '1'],
      };
      assertEquals(looks, { 390: look, 1440: look }, 'Disabled Lyrics look');
      await click(page, '.expanded-library');
      const droppedConnections = connections;
      const drop = clients.get(droppedConnections);
      assert(drop, 'The active upstream can be disconnected');
      // Keep the upstream down until the interruption is visible: Chromium
      // can make its own recovery request before surfacing a media error.
      upstreamAvailable = false;
      drop();
      await page.poll(
        `!${audioElement}?.hasAttribute('src') && document.querySelector('.toast-host')?.textContent.includes('The radio stream stopped.')`,
      );
      upstreamAvailable = true;
      await button(page, '.toast-host', 'Retry');
      await waitForPlaying();
      assert(connections > droppedConnections, 'Retry opens a fresh relay');
      assertEquals(
        await page.evaluate(`!!document.querySelector('.toast')`),
        false,
      );
      await pauseAndJoin();
      const pausedConnections = connections;
      await click(page, resume);
      await waitForPlaying();
      assert(connections > pausedConnections, 'Resume opens a fresh relay');
      await pauseAndJoin();
      await write(page, '/radio-stations', 'POST', {
        name: 'HLS Signal',
        streamUrl: `${source}/hls`,
      }, api);
      await click(page, 'button[aria-label="Play HLS Signal"]');
      await page.poll(
        `document.querySelector('button[aria-label="Play Night Signal"]')?.disabled === true`,
      );
      hlsReply.resolve();
      await page.poll(
        `document.querySelector('.toast-host')?.textContent.includes("This station can't play in the browser.")`,
      );
      assertEquals(
        await page.evaluate(
          `!!document.querySelector('.toast .secondary-action')`,
        ),
        false,
      );
      assertEquals(
        await page.evaluate(`${audioElement}.hasAttribute('src')`),
        false,
      );
      assertEquals(await read(page, '/me/queue', api), initialQueue);
      const requests = await Deno.readTextFile(`${root}/requests.log`);
      assert(
        !requests.includes(`POST ${api}/me/playback `),
        'No local catalog reports for live radio',
      );
      assertEquals(page.exceptions, []);
    } finally {
      hlsReply.resolve();
      await cleanupBrowserFixture(
        root,
        ingress,
        function closeChromium() {
          return browser?.close();
        },
        function shutDownMelofon() {
          return server?.shutdown();
        },
        function shutDownRadioStream() {
          return stream?.shutdown();
        },
      );
    }
  });
}

Deno.test({
  name:
    'WebUI browser: subscribe, refresh, queue and cancel an episode, then delete the podcast at /',
  ignore,
}, async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-browser-podcasts-' });
  const native = '/api/v1';
  let feedTitle = 'Signal Path';
  const enclosureRequested = Promise.withResolvers<void>();
  const releaseEnclosure = Promise.withResolvers<void>();
  const feed = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/episode.mp3') {
        enclosureRequested.resolve();
        await waitForBrowser(
          'release of podcast enclosure response',
          releaseEnclosure.promise,
          60_000,
        );
        return new Response(null, { status: 404 });
      }
      return new Response(
        `<rss version="2.0"><channel><title>${feedTitle}</title>
      <description>Field recordings and conversations about sound.</description>
      <item><guid isPermaLink="false">one</guid><title>Listening after dark</title>
      <description>What changes when the city goes quiet?</description>
      <pubDate>Sat, 19 Dec 2026 08:00:00 GMT</pubDate>
      <enclosure url="${url.origin}/episode.mp3" type="audio/mpeg"/>
      </item></channel></rss>`,
        { headers: { 'Content-Type': 'application/rss+xml' } },
      );
    },
  );
  const feedUrl = `${origin}:${feed.addr.port}/feed.xml`;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let fixtureIngress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  try {
    ports.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'browser-podcast-disposable-secret',
        MELOFON_USER: 'collections-admin',
        MELOFON_PASSWORD: 'browser-collections-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: origin,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
    });
    const ingress = fixtureIngress = browserIngress(
      `http://127.0.0.1:${port}`,
      root,
    );
    await ingress.start();
    const page = browser = await chromium();
    await page.send('Page.navigate', { url: `${origin}/#/podcasts` });
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await fill(page, '.sign-in', 'username', 'collections-admin');
    await fill(page, '.sign-in', 'password', 'browser-collections-password');
    await click(page, '.sign-in button[type=submit]');
    await heading(page, 'Podcasts');
    assertEquals(await page.evaluate('location.pathname'), '/');
    await write(page, '/admin/settings', 'PATCH', {
      changes: [
        { key: 'podcasts.autoDownloadNewest', value: 0 },
        { key: 'podcasts.requestsPerMinute', value: 600000 },
      ],
    }, native);
    await button(page, main, 'Subscribe');
    await fill(page, modal, 'feedUrl', feedUrl);
    await button(page, modal, 'Subscribe');
    await heading(page, feedTitle);
    const { podcasts: [podcast] } = await read<{ podcasts: Podcast[] }>(
      page,
      '/podcasts',
      native,
    );
    assertEquals(podcast.feedUrl, feedUrl);
    assertEquals(podcast.status, 'completed');
    const episodePath = `/podcasts/${encodeURIComponent(podcast.id)}/episodes`;
    const { episodes: [episode] } = await read<{ episodes: Episode[] }>(
      page,
      episodePath,
      native,
    );
    const rows = 'ul[aria-label="Podcast episodes"]';
    const badge = (status: Episode['status']) =>
      page.poll(
        `!!document.querySelector(${q(`${rows} [data-status="${status}"]`)})`,
      );
    await badge('new');
    assertEquals(
      await page.evaluate(
        `document.querySelector(${
          q(rows)
        }).textContent.includes('Listening after dark')`,
      ),
      true,
    );
    assertEquals(
      await page.evaluate(
        `!!document.querySelector('button[aria-label="Play Listening after dark"]')`,
      ),
      true,
    );

    feedTitle = 'Signal Path: Field Notes';
    await button(page, main, 'Refresh podcast');
    await heading(page, feedTitle);
    await button(page, rows, 'Download');
    await badge('downloading');
    await waitForBrowser(
      'GET /episode.mp3 to reach the fixture',
      enclosureRequested.promise,
    );
    assert(
      await page.evaluate(`(() => {
      const row = document.querySelector('.episode-row');
      const badge = row.querySelector('.episode-status').getBoundingClientRect();
      const cancel = row.querySelector('button').getBoundingClientRect();
      return cancel.left - badge.right >= 8 &&
        Math.abs((badge.top + badge.bottom) - (cancel.top + cancel.bottom)) < 1;
    })()`),
      'The status badge and the cancel action have separate visual bounds',
    );
    await capture(page, 'podcasts');
    await button(page, rows, 'Cancel download');
    releaseEnclosure.resolve();
    await badge('deleted');
    assertEquals(
      (await read<{ episode: Episode }>(
        page,
        `/podcast-episodes/${encodeURIComponent(episode.id)}`,
        native,
      )).episode.status,
      'deleted',
    );

    await detailBack(page, 'podcasts');
    await heading(page, 'Podcasts');
    const link = 'ul[aria-label="Podcast channels"] a';
    feedTitle = 'Signal Path';
    await button(page, main, 'Refresh all');
    await page.poll(
      `document.querySelector(${q(link)})?.textContent.trim() === ${
        q(feedTitle)
      }`,
    );
    await click(page, link);
    await heading(page, feedTitle);
    await button(page, main, 'Delete podcast');
    await button(page, modal, 'Delete podcast');
    await heading(page, 'Podcasts');
    assertEquals(
      (await read<{ podcasts: Podcast[] }>(page, '/podcasts', native)).podcasts,
      [],
    );
    assertEquals(page.exceptions, []);
  } finally {
    releaseEnclosure.resolve();
    await cleanupBrowserFixture(
      root,
      fixtureIngress,
      function closeChromium() {
        return browser?.close();
      },
      function shutDownMelofon() {
        return server?.shutdown();
      },
      function shutDownPodcastFeed() {
        return feed.shutdown();
      },
    );
  }
});

for (const mount of ['', prefix]) {
  Deno.test({
    name:
      `WebUI browser: a downloaded episode in the household queue at ${mount}/`,
    ignore,
  }, async () => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-episode-' });
    const native = `${mount}/api/v1`;
    const cover = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    const audio = wave(44100 * 60, 1000);
    const feed = Deno.serve(
      { hostname: '0.0.0.0', port: 0, onListen() {} },
      (request) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('.wav')) {
          return new Response(audio, {
            headers: { 'Content-Type': 'audio/wav' },
          });
        }
        if (url.pathname === '/cover.jpg') {
          return new Response(cover, {
            headers: { 'Content-Type': 'image/jpeg' },
          });
        }
        return new Response(
          `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Signal Path</title>
        <itunes:image href="${url.origin}/cover.jpg"/>${
            ['Listening after dark', 'Before the rain'].map((title, i) =>
              `<item><guid isPermaLink="false">${i}</guid><title>${title}</title>
        <pubDate>Sat, ${19 - i} Dec 2026 08:00:00 GMT</pubDate>
        <enclosure url="${url.origin}/${i}.wav" type="audio/wav"/></item>`
            ).join('')
          }</channel></rss>`,
          { headers: { 'Content-Type': 'application/rss+xml' } },
        );
      },
    );
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let browser: Browser | undefined;
    let receiver: Awaited<ReturnType<typeof radioReceiver>> | undefined;
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    try {
      receiver = await radioReceiver();
      ports.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'browser-episode-disposable-secret',
          MELOFON_USER: 'collections-admin',
          MELOFON_PASSWORD: 'browser-collections-password',
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${mount}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      const proxy = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
      await proxy.start();
      const page = browser = await chromium();
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const original = window.fetch;
          window.mediaLookups = [];
          window.heldEpisodePath = null;
          window.episodeReplyGates = [];
          window.fetch = async function trackMediaLookup(input, init) {
            const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
            const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
            if (method.toUpperCase() === 'GET' &&
                /\\/(radio-stations|songs|podcast-episodes)\\/./.test(pathname)) {
              window.mediaLookups.push(pathname);
              if (pathname === window.heldEpisodePath) {
                const response = await original(input, init);
                await new Promise(resolve => window.episodeReplyGates.push(resolve));
                return response;
              }
            }
            return original(input, init);
          };
        })()`,
      });
      await page.send('Page.navigate', { url: `${origin}${mount}/#/podcasts` });
      await fill(page, '.sign-in', 'username', 'collections-admin');
      await fill(page, '.sign-in', 'password', 'browser-collections-password');
      await click(page, '.sign-in button[type=submit]');
      await heading(page, 'Podcasts');
      const send = <T>(path: string, method: string, data?: unknown) =>
        write<T>(page, path, method, data, native);
      await send('/admin/settings', 'PATCH', {
        changes: [
          { key: 'podcasts.autoDownloadNewest', value: 0 },
          { key: 'podcasts.requestsPerMinute', value: 600000 },
        ],
      });
      const { podcast } = await send<{ podcast: Podcast }>(
        '/podcasts',
        'POST',
        { feedUrl: `${origin}:${feed.addr.port}/feed.xml` },
      );
      const { episodes } = await read<{ episodes: Episode[] }>(
        page,
        `/podcasts/${encodeURIComponent(podcast.id)}/episodes`,
        native,
      );
      assertEquals(episodes.length, 2);
      for (const { id } of episodes) {
        const path = `/podcast-episodes/${encodeURIComponent(id)}`;
        await send(`${path}/download`, 'POST');
        await page.poll(
          `fetch(${q(`${native}${path}`)}).then(r => r.json()).then(r =>
            r.episode.status === 'completed')`,
        );
      }
      const { players } = await read<{ players: PlayerSummary[] }>(
        page,
        '/players',
        native,
      );
      const active = players.find((player) => player.isDefault)!;
      const player = `/players/${encodeURIComponent(active.id)}`;
      const { speaker } = await send<{ speaker: { id: string } }>(
        '/speakers',
        'POST',
        {
          protocol: 'airplay',
          address: '127.0.0.1',
          port: receiver.port,
          name: 'Study',
        },
      );
      await send(
        `${player}/speakers/${encodeURIComponent(speaker.id)}`,
        'PUT',
        {},
      );
      const currentPath = `${native}/podcast-episodes/${
        encodeURIComponent(episodes[0].id)
      }`;
      await page.evaluate(
        `window.mediaLookups.length = 0; window.heldEpisodePath = ${
          q(currentPath)
        }`,
      );
      await send(`${player}/queue/items`, 'POST', {
        references: episodes.map(({ id }) => ({ kind: 'episode', id })),
        startPlaying: true,
      });
      const shows = (selector: string, wanted: string) =>
        page.poll(
          `document.querySelector(${q(selector)})?.textContent.includes(${
            q(wanted)
          })`,
        );
      const coverLoaded = (selector: string) =>
        page.poll(`(() => {
          const image = document.querySelector(${q(selector)});
          return image?.naturalWidth > 0 &&
            new URL(image.src).pathname.startsWith(${
          q(`${native}/artwork/podcast%3A`)
        });
        })()`);
      await shows('.playback-title', 'Listening after dark');
      await click(page, '.playback-bar [aria-label="Now playing and queue"]');
      const compact = '#now-playing';
      await shows(`${compact} .now-playing-track`, 'Listening after dark');
      await shows(`${compact} .now-playing-track`, 'Signal Path');
      await coverLoaded(`${compact} .now-playing-track .artwork-cover`);
      await shows(`${compact} .queue-row`, 'Before the rain');
      await shows(`${compact} .queue-row`, 'Signal Path');
      await shows(`${compact} .queue-row .queue-duration`, '1:00');
      await coverLoaded(`${compact} .queue-row .artwork-cover`);
      await page.poll('window.episodeReplyGates.length === 1');
      assertEquals(
        await page.evaluate('window.mediaLookups'),
        [currentPath],
        'public queue titles and covers render with the personal reply held',
      );
      await page.evaluate(
        'window.heldEpisodePath = null; window.episodeReplyGates.splice(0).forEach(resolve => resolve())',
      );
      const assertPersonalMenu = async function assertPersonalMenu(
        selector: string,
      ) {
        await click(
          page,
          `${selector} button[aria-label="Actions for Listening after dark"]`,
        );
        await page.poll(
          `[...document.querySelectorAll('.surface-popover:popover-open .menu-action')]
            .some(action => /^Mark as (played|not played)$/.test(action.textContent.trim()))`,
        );
        await page.send('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
        });
      };
      await assertPersonalMenu(`${compact} .now-playing-track`);
      await capture(page, `episode-queue${mount.replace('/', '-')}`);
      await click(page, 'button[aria-label="Expand now playing"]');
      const expanded = '.now-playing-expanded';
      await shows(expanded, 'Listening after dark');
      await shows(expanded, 'Signal Path');
      await coverLoaded(`${expanded} .artwork-cover`);
      await assertPersonalMenu(expanded);
      await capture(page, `episode-expanded${mount.replace('/', '-')}`);
      await click(page, 'button[aria-label="Collapse now playing"]');
      await shows(`${compact} .now-playing-track`, 'Listening after dark');
      await assertPersonalMenu(`${compact} .now-playing-track`);
      await click(page, 'button[aria-label="Expand now playing"]');
      await shows(expanded, 'Listening after dark');
      await assertPersonalMenu(expanded);
      assertEquals(
        await page.evaluate('window.mediaLookups'),
        [currentPath],
        'live layout changes share one personal read; queue metadata needs no lookup',
      );
      const { player: playing } = await read<{ player: PlayerDetails }>(
        page,
        player,
        native,
      );
      assertEquals([playing.state, playing.current?.kind], [
        'playing',
        'episode',
      ]);
      assertEquals(page.exceptions, []);
    } finally {
      await cleanupBrowserFixture(
        root,
        ingress,
        function closeChromium() {
          return browser?.close();
        },
        function shutDownMelofon() {
          return server?.shutdown();
        },
        function shutDownReceiver() {
          return Promise.resolve(receiver?.close());
        },
        function shutDownPodcastFeed() {
          return feed.shutdown();
        },
      );
    }
  });
}

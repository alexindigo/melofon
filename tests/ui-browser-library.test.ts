import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import dgram from 'node:dgram';
import { parseLyrics, serializeLyrics } from '../src/lyrics.ts';
import { dnsQuestions } from '../src/mdns.ts';
import { startServer } from '../src/server.ts';
import type {
  Album,
  Bookmark,
  PlayerDetails,
  PlayerSummary,
  QueuePage,
  Song,
} from '../web/src/protocol/types.ts';
import {
  browserCommand,
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { browserHold, waitForBrowser } from './helpers/browser-wait.ts';
import { startFakeRaop } from './helpers/fake-raop.ts';
import {
  verifyAttachRecovery,
  verifyManagementPlaybackError,
  verifyManagePlayers,
  verifySpeakerManagement,
} from './helpers/browser-management.ts';
import { reservePorts } from './helpers/ports.ts';
import { airplayAnswer } from './mdns-builder.ts';
import {
  captureCompact,
  verifyCompact,
  verifyExpanded,
  verifyPlaybackBar,
  waitForQueueCovers,
} from './helpers/browser-playback.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
type BrowserPage = Pick<Browser, 'send' | 'evaluate' | 'poll' | 'click'>;
const origin = 'http://melofon.home';
const username = 'library-admin';
const password = 'browser-library-password';
const q = JSON.stringify;
const albumTitle = '01 - Aperture';
const firstSong = 'Light through glass';
const secondSong = 'Afterimage';
const artistName = 'Paper Observatory';
const albumCount = 54;
const sortSelect = 'select[aria-label="Sort albums"]';
const grid = '.virtual-scrollport[aria-label="Album artwork"]';
const list = '.virtual-scrollport[aria-label="Album list"]';
const panel = '.surface-popover:popover-open';
const opener = `button[aria-label="Actions for ${albumTitle}"]`;
const favorite = `${panel} button[aria-label="Favorite"]`;
const elapsed = '.timeline [aria-label="Elapsed time"]';
const transport = '.playback-bar .transport-play';
const picker = '.playback-bar .player-picker';
const openCompact = '.playback-bar [aria-label="Now playing and queue"]';

async function advertiseSink(port: number, second = false) {
  // Manual speaker registration uses legacy unicast DNS-SD before RTSP.
  // Match the existing native consumer fixture, confined to this container.
  const dns = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const address = second ? '127.0.0.2' : '127.0.0.1';
  try {
    await waitForBrowser(
      `AirPlay advertisement DNS bind at ${address}:5353`,
      new Promise<void>((resolve, reject) => {
        dns.once('error', reject);
        dns.bind(5353, address, resolve);
      }),
    );
  } catch (error) {
    dns.close();
    throw error;
  }
  dns.on('message', (message, peer) => {
    const questions = dnsQuestions(message);
    if (!questions || (message[2] & 0x80) !== 0) return;
    dns.send(
      airplayAnswer({
        instance: second
          ? '001122334466@Test Kitchen._raop._tcp.local'
          : '001122334455@Test Speaker._raop._tcp.local',
        host: second ? 'kitchen-sink.local' : 'library-sink.local',
        address: [127, 0, 0, second ? 2 : 1],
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
  return () =>
    waitForBrowser(
      `AirPlay advertisement DNS close at ${address}:5353`,
      new Promise<void>((resolve) => dns.close(resolve)),
    );
}

async function makeCover(directory: string, index: number): Promise<string> {
  const palette = [
    '0x123352',
    '0x5c426f',
    '0x234d40',
    '0x9b513d',
    '0x526f91',
    '0x226d71',
    '0x403c58',
    '0x877257',
  ];
  const ink = [
    '0x8cc8e5',
    '0xdab1cb',
    '0xafd1a3',
    '0xf8c783',
    '0xd8c1a5',
    '0x9fd4c9',
    '0xcac4df',
    '0xefe7b4',
  ];
  const path = `${directory}/cover-${index}.jpg`;
  const canvas = `color=c=${palette[index]}:s=320x320,drawgrid=w=${
    30 + index * 3
  }:h=${35 + index * 2}:t=1:c=white@0.13,drawbox=x=${28 + index * 13}:y=${
    30 + (index % 4) * 43
  }:w=${188 - index * 13}:h=${170 - index * 14}:c=${
    ink[index]
  }:t=fill,drawbox=x=32:y=260:w=${174 + index * 6}:h=3:c=${ink[index]}:t=fill`;
  const result = await browserCommand('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    canvas,
    '-frames:v',
    '1',
    '-threads',
    '1',
    path,
  ], { root: directory });
  assert(result.success, new TextDecoder().decode(result.stderr));
  return path;
}

function hasSeedCover(albumNumber: number): boolean {
  return albumNumber % 8 !== 0;
}

async function seedMusic(root: string): Promise<void> {
  // Join every encoder before teardown can remove their output directory.
  const coverResults = await Promise.allSettled(
    Array.from({ length: 8 }, (_, index) => makeCover(root, index)),
  );
  const covers = coverResults.map(function coverPath(result) {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  const titles = [
    'Aperture',
    'Blue Hour',
    'Coastline',
    'Daybreak',
    'Echoes',
    'Field Notes',
    'Glasshouse',
    'Half Light',
    'Intervals',
    'June Air',
    'Kite String',
    'Low Tide',
  ];
  for (let i = 0; i < albumCount; i++) {
    const title = `${String(i + 1).padStart(2, '0')} - ${
      titles[i % titles.length]
    }`;
    const artist = i < 2
      ? artistName
      : ['North Window', 'Cloud Atlas', 'Soft Signal'][i % 3]!;
    const directory = `${root}/media/${artist}/${title}`;
    await Deno.mkdir(directory, { recursive: true });
    for (
      const [track, song]
        of (i === 0 ? [firstSong, secondSong] : [`Movement ${i + 1}`]).entries()
    ) {
      const tone = 215 + i * 13 + track * 7;
      const process = await browserCommand('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=${tone}:duration=${i === 0 ? 140 : 3}`,
        '-metadata',
        `title=${song}`,
        '-metadata',
        `artist=${artist}`,
        '-metadata',
        `album_artist=${artist}`,
        '-metadata',
        `album=${title}`,
        '-metadata',
        'genre=Ambient',
        '-metadata',
        `date=${1990 + i % 30}`,
        '-metadata',
        `track=${track + 1}`,
        '-c:a',
        'libmp3lame',
        '-q:a',
        '8',
        `${directory}/${track + 1}.mp3`,
      ], { root });
      assert(process.success, new TextDecoder().decode(process.stderr));
    }
    // Use the committed catalog cover and deliberately keep some missing covers.
    if (hasSeedCover(i + 1)) {
      await Deno.copyFile(covers[i % covers.length]!, `${directory}/cover.jpg`);
    }
    if (i === 0) {
      const lyrics = parseLyrics(
        '[00:00.000]The prism opens\n' +
          '[bg: <00:01.000>Echo<00:02.000>]\n' +
          '[00:40.000]\n' +
          '[bg: <00:40.000>Oh<00:55.000>]\n' +
          '[01:00.000]<01:00.000>The light bends<01:30.000>\n' +
          '[bg: <01:01.000>Again<01:02.000>]\n' +
          '[02:00.000]After the last reflection\n',
        true,
        'eng',
        true,
      );
      assert(lyrics);
      // Exact local variants preserve vocal layers independently of API mode.
      await Deno.writeTextFile(`${directory}/1.lrc`, serializeLyrics(lyrics));
    }
  }
}

async function resize(browser: BrowserPage, width: number, height: number) {
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await browser.poll(`innerWidth === ${width} && innerHeight === ${height}`);
}

async function point(browser: BrowserPage, selector: string) {
  return await browser.poll<{ x: number; y: number }>(`(() => {
    const target = document.querySelector(${q(selector)});
    if (!target?.getBoundingClientRect().width) return false;
    target.scrollIntoView({block: 'nearest', inline: 'nearest'});
    const r = target.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    return target.contains(document.elementFromPoint(x, y)) && {x, y};
  })()`);
}

async function click(browser: BrowserPage, selector: string) {
  await browser.click(selector);
}

async function key(
  browser: BrowserPage,
  key: 'Tab' | 'Escape' | 'Enter' | 'ArrowUp' | 'ArrowDown' | 'End',
  modifiers = 0,
) {
  const virtual =
    { Tab: 9, Escape: 27, Enter: 13, ArrowUp: 38, ArrowDown: 40, End: 35 }[key];
  for (const type of [key === 'Enter' ? 'keyDown' : 'rawKeyDown', 'keyUp']) {
    await browser.send('Input.dispatchKeyEvent', {
      type,
      key,
      code: key,
      modifiers,
      windowsVirtualKeyCode: virtual,
      ...(key === 'Enter' && type === 'keyDown'
        ? { text: '\r', unmodifiedText: '\r' }
        : {}),
    });
  }
}

async function verifyDrawerFocus(browser: BrowserPage) {
  const toggle = 'button[aria-label="Toggle navigation"]';
  const close = 'button[aria-label="Close navigation"]';
  const last = '#app-navigation a[href="#/settings"]';
  const search = 'input[name="query"]';
  function focused(selector: string) {
    return browser.poll(`document.activeElement.matches(${q(selector)})`);
  }

  await resize(browser, 640, 800);
  await click(browser, toggle);
  await focused(close);
  await key(browser, 'Tab', 8); // Shift+Tab wraps to the last drawer control.
  await focused(last);
  await key(browser, 'Tab');
  await focused(close);
  await browser.evaluate(`document.querySelector(${q(search)}).focus()`);
  await focused(close);

  await key(browser, 'Escape');
  await focused(toggle);
  await click(browser, toggle);
  await focused(close);
  await resize(browser, 1920, 1200);
  await browser.poll(
    `document.querySelector(${
      q(toggle)
    }).getAttribute('aria-expanded') === 'false'`,
  );
  await focused('.top-bar a[aria-current="page"]');
  await click(browser, search);
  await focused(search);
  await resize(browser, 640, 800);
  await click(browser, search); // Narrow again without reopening the drawer.
  await focused(search);
  await resize(browser, 1920, 1200);
}

async function fill(browser: Browser, selector: string, text: string) {
  await click(browser, selector);
  await browser.send('Input.insertText', { text });
  await browser.poll(
    `document.querySelector(${q(selector)}).value === ${q(text)}`,
  );
}

async function text(browser: BrowserPage, selector: string, wanted: string) {
  await browser.poll(
    `document.querySelector(${q(selector)})?.textContent.includes(${
      q(wanted)
    })`,
  );
}

async function assertSongRowBackgrounds(browser: Browser, playing: string) {
  const table = '.song-table tbody';
  const active = `${table} tr.is-playing .song-title`;
  await text(browser, active, playing);
  const rows = await browser.evaluate(`(() => {
    const color = document.createElement('span').style;
    return [...document.querySelectorAll(${q(`${table} tr`)})].map(row => {
      const style = getComputedStyle(row);
      color.color = style.getPropertyValue('--bg-row-active').trim();
      const active = color.color;
      color.color = style.getPropertyValue('--bg-row-alt').trim();
      return {
        song: row.querySelector('.song-title [title]').title,
        background: style.backgroundColor === active ? 'active' :
          style.backgroundColor === color.color ? 'stripe' : style.backgroundColor,
      };
    });
  })()`);
  assertEquals(rows, [
    {
      song: firstSong,
      background: playing === firstSong ? 'active' : 'rgba(0, 0, 0, 0)',
    },
    {
      song: secondSong,
      background: playing === secondSong ? 'active' : 'stripe',
    },
  ]);
}

async function assertButtonName(
  browser: BrowserPage,
  selector: string,
  expected: string,
) {
  await browser.poll(`!!document.querySelector(${q(selector)})`);
  const { root } = await browser.send<{ root: { nodeId: number } }>(
    'DOM.getDocument',
    { depth: 0 },
  );
  const { nodeId } = await browser.send<{ nodeId: number }>(
    'DOM.querySelector',
    { nodeId: root.nodeId, selector },
  );
  const { nodes } = await browser.send<{
    nodes: {
      ignored: boolean;
      role?: { value: string };
      name?: { value: string };
    }[];
  }>('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
  const button = nodes.find((node) =>
    !node.ignored && node.role?.value === 'button'
  );
  assertEquals(
    button?.name?.value,
    expected,
    `Accessible name for ${selector}`,
  );
}

function api(prefix: string, client: Deno.HttpClient, token?: string) {
  async function request(
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<unknown> {
    const response = await fetch(`${origin}${prefix}/api/v1${path}`, {
      client,
      method,
      headers: {
        Origin: origin,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const source = await response.text();
    assert(
      response.ok,
      `${method} ${path} returned ${response.status}: ${source}`,
    );
    return source ? JSON.parse(source) : undefined;
  }
  return request as <T = void>(
    path: string,
    method?: string,
    body?: unknown,
  ) => Promise<T>;
}

async function capture(
  browser: BrowserPage,
  fixture: string,
  name: string,
  phase = 'p1',
) {
  const directory = Deno.env.get('TMPDIR');
  assert(directory?.startsWith('/app/.test-tmp/'));
  await browser.evaluate(`document.fonts.ready.then(() => true)`);
  const png = await browser.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
  });
  await Deno.writeFile(
    `${directory}/${phase}-${fixture}-${name}.png`,
    decodeBase64(png.data),
  );
}

async function waitForVisibleCovers(browser: Browser, scroll: string) {
  const missing = Array.from({ length: albumCount }, (_, i) => i + 1)
    .filter((number) => !hasSeedCover(number));
  await browser.poll(`(() => {
    const port = document.querySelector(${q(scroll)});
    if (!port?.clientHeight) return false;
    const clip = port.getBoundingClientRect();
    const visible = [...port.querySelectorAll('.artwork-image')].filter(art => {
      const r = art.getBoundingClientRect();
      return r.bottom > clip.top && r.top < clip.bottom &&
        r.right > clip.left && r.left < clip.right;
    });
    // Start from each visible artwork slot, not just existing cover images:
    // an image hidden after an error must not make the assertion pass.
    return visible.length > 0 && visible.every(art => {
      const album = Number(art.closest('.album-card, .album-table-row')
        ?.querySelector('a[href^="#/library/albums/"]')?.title.split(' - ')[0]);
      const cover = art.querySelector('.artwork-cover');
      return album > 0 && (${q(missing)}.includes(album) ? !cover : !!cover) &&
        [...art.querySelectorAll('img')].every(img => img.complete && img.naturalWidth > 0);
    });
  })()`);
}

async function verifyElapsedClock(browser: Browser, playerApiPath: string) {
  const elapsedText = `document.querySelector(${q(elapsed)})?.textContent`;
  const value =
    `(${elapsedText} ?? '').split(':').reduce((s, n) => s * 60 + Number(n), 0)`;
  const before = await browser.evaluate<number>(value);
  await browser.poll(
    `document.querySelector(${
      q(transport)
    })?.ariaLabel === 'Pause' && (${value}) > ${before}`,
    5_000,
  );
  await click(browser, `${transport}[aria-label="Pause"]:enabled`);
  await browser.poll(
    `document.querySelector(${
      q(transport)
    })?.matches('[aria-label="Play"]:enabled')`,
  );
  await browser.poll(
    `fetch(${
      q(playerApiPath)
    }).then(r => r.json()).then(r => r.player.state === 'paused')`,
  );
  // Sample the entire window (> one displayed second), not just its end.
  const frozen = await browser.evaluate<boolean>(`new Promise(resolve => {
    const initial = ${elapsedText};
    const end = performance.now() + 1200;
    function sample() {
      if (!initial || ${elapsedText} !== initial) resolve(false);
      else if (performance.now() >= end) resolve(true);
      else requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  })`);
  assert(frozen, 'Displayed elapsed time stays fixed while paused');
}

function visibleAlbumAtTop(scroll: string): string {
  return `(() => {
    const port = document.querySelector(${q(scroll)});
    if (!port || !port.clientHeight) return '';
    const scanline = port.getBoundingClientRect().top + 1;
    const first = [...port.querySelectorAll('.virtual-row')].find(row => {
      const bounds = row.getBoundingClientRect();
      return bounds.top <= scanline && scanline < bounds.bottom;
    });
    return first?.querySelector('a[href^="#/library/albums/"]')?.getAttribute('href') ?? '';
  })()`;
}

async function scrollEvidence(browser: Browser, selector: string) {
  return await browser.evaluate(`(() => {
    const port = document.querySelector(${q(selector)});
    const top = port.getBoundingClientRect().top;
    const first = [...port.querySelectorAll('.virtual-row')].find(row => row.getBoundingClientRect().bottom > top + 1);
    const row = port.querySelector('.virtual-row');
    return {top: port.scrollTop, height: row?.getBoundingClientRect().height, first: first?.querySelector('a[href^="#/library/albums/"]')?.title, before: row?.previousElementSibling?.getBoundingClientRect().height, count: first?.children[0]?.children.length };
  })()`);
}

async function pref(browser: Browser, prefix: string, mode: 'list' | 'grid') {
  await browser.poll(
    `fetch(${
      q(`${prefix}/api/v1/me/preferences`)
    }).then(r => r.json()).then(r => r.preferences.viewMode === ${q(mode)})`,
  );
}

async function probeGeometry(browser: Browser) {
  const labels =
    '.nav-label, .select-label > span, .album-card-caption .line-label, .player-badge';
  const measured = await browser.evaluate<
    { chevrons: number[][]; wrapped: string[] }
  >(`(() => {
    const chevrons = [...document.querySelectorAll('.select-chevron svg')].map(icon => {
      const control = icon.closest('.select-control').getBoundingClientRect();
      const r = icon.getBoundingClientRect();
      return r.width ? [r.top-control.top, control.right-r.right, control.bottom-r.bottom] : [];
    }).filter(gaps => gaps.length);
    const wrapped = [...document.querySelectorAll(${
    q(labels)
  })].filter(label => {
      if (!label.getBoundingClientRect().width) return false;
      const range = document.createRange();
      range.selectNodeContents(label);
      return new Set([...range.getClientRects()].filter(r => r.width).map(r => Math.round(r.top))).size > 1;
    }).map(label => label.textContent);
    return {chevrons, wrapped};
  })()`);
  assert(measured.chevrons.length > 0);
  for (const gaps of measured.chevrons) {
    assert(
      Math.max(...gaps) - Math.min(...gaps) <= 1 && Math.min(...gaps) > 0,
      `Chevron gaps: ${gaps}`,
    );
  }
  assertEquals(
    measured.wrapped,
    [],
    'Rendered control and catalog labels each occupy one line',
  );
  const segment = 'button[aria-label="Artwork"]';
  for (const hover of [false, true]) {
    await browser.send('Input.dispatchMouseEvent', {
      ...(hover ? await point(browser, segment) : { x: 0, y: 0 }),
      type: 'mouseMoved',
    });
    await browser.poll(
      `document.querySelector(${q(segment)}).matches(':hover') === ${hover}`,
    );
    const gaps = await browser.evaluate<number[]>(`(() => {
      const control = document.querySelector(${
      q(segment)
    }).getBoundingClientRect();
      const icon = document.querySelector(${
      q(`${segment} svg`)
    }).getBoundingClientRect();
      return [icon.left-control.left, control.right-icon.right, icon.top-control.top, control.bottom-icon.bottom];
    })()`);
    const [left, right, top, bottom] = gaps as [number, number, number, number];
    assert(
      Math.abs(left - right) <= 1 && Math.abs(top - bottom) <= 1,
      `Button gaps at hover=${hover}: ${gaps}`,
    );
    assert(Math.min(...gaps) >= 4, `Icon needs breathing room: ${gaps}`);
  }
}

async function sortByName(browser: BrowserPage) {
  await browser.poll(
    `document.querySelector(${q(sortSelect)})?.matches(':enabled')`,
  );
  // Select is native; exercising its change callback does not depend on the
  // browser's platform-specific picker (outside the page's CDP coordinates).
  await browser.evaluate(`(() => {
    const select = document.querySelector(${q(sortSelect)});
    select.value = 'name';
    select.dispatchEvent(new Event('change', {bubbles: true}));
  })()`);
}

async function verifySortAppearance(browser: Browser, fixture: string) {
  const style = `(() => {
    const control = document.querySelector(${
    q(sortSelect)
  }).closest('.select-control');
    const s = getComputedStyle(control);
    return {background: s.backgroundColor, shadow: s.boxShadow, outline: s.outlineStyle,
      weight: getComputedStyle(control.querySelector('.select-label > :last-child')).fontWeight};
  })()`;
  await browser.send('Input.dispatchMouseEvent', {
    x: 0,
    y: 0,
    type: 'mouseMoved',
  });
  const rest = {
    background: 'rgba(0, 0, 0, 0)',
    shadow: 'none',
    weight: '400',
  };
  assertEquals(await browser.evaluate(style), { ...rest, outline: 'none' });
  await browser.send('Input.dispatchMouseEvent', {
    ...await point(browser, sortSelect),
    type: 'mouseMoved',
  });
  await browser.poll(
    `document.querySelector(${q(sortSelect)}).matches(':hover')`,
  );
  const hover = await browser.evaluate<{ background: string }>(style);
  assertNotEquals(hover.background, rest.background);
  await capture(browser, fixture, 'sort-hover');
  await browser.send('Input.dispatchMouseEvent', {
    x: 0,
    y: 0,
    type: 'mouseMoved',
  });
  await key(browser, 'Tab');
  await browser.evaluate(`document.querySelector(${q(sortSelect)}).focus()`);
  await browser.poll(
    `document.querySelector(${q(sortSelect)}).matches(':focus-visible')`,
  );
  assertEquals(await browser.evaluate(style), { ...rest, outline: 'solid' });
  await capture(browser, fixture, 'sort-focus');
  await browser.evaluate(`document.querySelector(${q(sortSelect)}).blur()`);
}

async function probeButtonPadding(browser: Browser, selector: string) {
  for (const hover of [false, true]) {
    await browser.send('Input.dispatchMouseEvent', {
      ...await point(browser, hover ? selector : '#screen-heading'),
      type: 'mouseMoved',
    });
    await browser.poll(
      `document.querySelector(${q(selector)}).matches(':hover') === ${hover}`,
    );
    const [left, right, top, bottom] = await browser.evaluate<number[]>(
      `(() => {
      const button = document.querySelector(${q(selector)});
      const outer = button.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(button);
      const inner = text.getBoundingClientRect();
      return [inner.left - outer.left, outer.right - inner.right, inner.top - outer.top, outer.bottom - inner.bottom];
    })()`,
    );
    assert(
      Math.abs(left! - right!) <= 1,
      `Text button left/right gaps differ: ${left}/${right}, hover=${hover}`,
    );
    assert(
      Math.min(left!, right!, top!, bottom!) >= 4,
      `Text button needs breathing room, hover=${hover}`,
    );
  }
}

async function verifyModes(browser: Browser, prefix: string) {
  await text(browser, grid, albumTitle);
  await browser.poll(
    `window.albumReads.some(url => new URL(url).searchParams.get('sort') === 'name')`,
  );
  const loadMore = `${grid} .page-footer button`;
  await probeButtonPadding(browser, loadMore);
  await click(browser, loadMore);
  await text(browser, grid, '54 - Field Notes');
  const count = await browser.evaluate<number>('window.albumReads.length');
  await browser.evaluate(`(() => {
    const port = document.querySelector(${q(grid)});
    port.scrollTop = port.querySelector('.virtual-row').getBoundingClientRect().height * 2;
  })()`);
  await browser.poll(
    `document.querySelector(${q(grid)}).scrollTop > 0 && !!${
      visibleAlbumAtTop(grid)
    }`,
  );
  const before = await browser.evaluate<string>(visibleAlbumAtTop(grid));
  const outgoing = await scrollEvidence(browser, grid);
  assert(
    before &&
      before !==
        await browser.evaluate(
          `document.querySelector('.album-cover-link[title=${
            q(albumTitle)
          }]')?.getAttribute('href')`,
        ),
  );
  await click(browser, 'button[aria-label="List"]');
  await browser.poll(`!!document.querySelector(${q(list)})`);
  await pref(browser, prefix, 'list');
  await browser.poll(`!!${visibleAlbumAtTop(list)}`);
  assertEquals(
    await browser.evaluate<string>(visibleAlbumAtTop(list)),
    before,
    `Mode switch keeps the first visible album: ${
      JSON.stringify(outgoing)
    } -> ${JSON.stringify(await scrollEvidence(browser, list))}`,
  );
  await waitForVisibleCovers(browser, list);
  assertEquals(
    await browser.evaluate(`document.querySelector(${q(sortSelect)}).value`),
    'name',
  );
  const listTop = await browser.evaluate<number>(
    `document.querySelector(${q(list)}).scrollTop`,
  );
  await browser.evaluate(
    `document.querySelector(${q(list)}).scrollTop = document.querySelector(${
      q(list)
    }).scrollHeight`,
  );
  await text(browser, list, '54 - Field Notes');
  // Switch back at the original album so the grid can anchor exactly on a row boundary.
  await browser.evaluate(
    `document.querySelector(${q(list)}).scrollTop = ${listTop}`,
  );
  await browser.poll(
    `${visibleAlbumAtTop(list)} === ${q(before)}`,
  );
  await click(browser, 'button[aria-label="Artwork"]');
  await browser.poll(`!!document.querySelector(${q(grid)})`);
  await pref(browser, prefix, 'grid');
  await browser.poll(`!!${visibleAlbumAtTop(grid)}`);
  assertEquals(
    await browser.evaluate<string>(visibleAlbumAtTop(grid)),
    before,
    'Reverse switch preserves the original grid row',
  );
  await waitForVisibleCovers(browser, grid);
  assertEquals(
    await browser.evaluate('window.albumReads.length'),
    count,
    'Neither display switch reads albums',
  );
  assertEquals(
    await browser.evaluate(`document.querySelector(${q(sortSelect)}).value`),
    'name',
  );
  await browser.evaluate(`document.querySelector(${q(grid)}).scrollTop = 0`);
  await text(browser, grid, albumTitle);
}

async function menuAction(browser: BrowserPage, label: string) {
  await browser.click(`${panel} .menu-action`, label);
  await browser.poll(`!document.querySelector(${q(panel)})`);
}

async function verifyLocalPlayback(
  prefix: string,
  active: PlayerSummary,
  request: ReturnType<typeof api>,
) {
  const browser = await chromium();
  const base = `${prefix}/api/v1`;
  const url = `${origin}${prefix}/`;
  const transcode = prefix === '/music';
  const fixture = prefix ? 'music' : 'root';
  const local = `${panel} .picker-local button`;
  const progress = '.playback-bar [role="slider"][aria-label="Track progress"]';
  const bookmarkControl =
    '.now-playing-compact [aria-label="Bookmark position"]';
  const readQueue = `fetch(${q(`${base}/me/queue`)}).then(r => r.json())`;
  const audio = 'document.querySelector("audio")';
  const pause = `${transport}[aria-label="Pause"]`;

  async function selectLocal(page: BrowserPage) {
    await click(page, picker);
    await click(page, local);
    await text(page, picker, 'This browser');
  }
  async function bookmarkAction(label: string) {
    const actions = `${panel} .surface-body > button:enabled`;
    const find = `[...document.querySelectorAll(${
      q(actions)
    })].find(button => button.textContent.trim().startsWith(${q(label)}))`;
    await browser.clickElement(find, label);
  }
  async function seekFraction(fraction: number) {
    await point(browser, progress);
    const at = await browser.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.querySelector(${
      q(`${progress} .range-rail`)
    }).getBoundingClientRect();
      return {x: rect.x + rect.width * ${fraction}, y: rect.y + rect.height / 2};
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await browser.send('Input.dispatchMouseEvent', {
        ...at,
        type,
        button: 'left',
        clickCount: 1,
      });
    }
  }
  try {
    // Both cases play an actual server stream. The subfolder case asks for a
    // real encoder through HEAD; the app must use that URL for GET and seeking.
    await browser.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
        const fetchOriginal = window.fetch.bind(window);
        window.streamRanges = [];
        window.startupAudioStarts = [];
        window.mediaSessionHandlers = new Map();
        const registerAction = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
        navigator.mediaSession.setActionHandler = (name, callback) => {
          window.mediaSessionHandlers.set(name, callback);
          return registerAction(name, callback);
        };
        document.addEventListener('playing', event => {
          if (event.target instanceof HTMLAudioElement) {
            window.startupAudioStarts.push({
              source:event.target.currentSrc, position:event.target.currentTime
            });
          }
        }, true);
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input, location.href);
          if (!url.pathname.startsWith(${
        q(`${base}/songs/`)
      }) || !url.pathname.endsWith('/stream') || init?.method !== 'HEAD') {
            return fetchOriginal(input, init);
          }
          if (window.holdStreamHead) {
            window.holdStreamHead = false;
            init.signal.throwIfAborted();
            await (${browserHold})('abort of local playback stream HEAD',
              new Promise((resolve, reject) => {
                window.streamHeadPending = true;
                window.releaseStreamHead = resolve;
                init.signal.addEventListener('abort', () => {
                  window.streamHeadAborted = true;
                  reject(init.signal.reason);
                }, { once: true });
              }));
          }
          if (${transcode}) url.searchParams.set('format', 'mp3');
          const response = await fetchOriginal(url.href, init);
          window.streamRanges.push(response.headers.get('Accept-Ranges'));
          return response;
        };
      }`,
    });
    await resize(browser, 1920, 1200);
    await browser.send('Page.navigate', { url });
    await text(browser, '.sign-in h2', 'Sign in');
    await fill(browser, 'input[name=username]', username);
    await fill(browser, 'input[name=password]', password);
    await click(browser, 'form button[type=submit]');
    await sortByName(browser);
    await text(browser, grid, albumTitle);
    assertEquals(await browser.evaluate('isSecureContext'), false);
    await selectLocal(browser);
    await browser.evaluate('window.holdStreamHead = true');
    await click(browser, opener);
    await menuAction(browser, 'Play now (replaces queue)');
    await text(browser, '.playback-title', firstSong);
    await browser.poll(
      `window.streamHeadPending && !!window.mediaSessionHandlers.get('seekto')`,
    );
    await browser.evaluate(`(() => {
      const seek = window.mediaSessionHandlers.get('seekto');
      seek({action:'seekto',seekTime:12.75});
      seek({action:'seekto',seekTime:23.75});
      window.releaseStreamHead();
    })()`);
    await browser.poll(
      `${audio}.currentTime > 0 && !${audio}.paused && window.startupAudioStarts.length > 0`,
    );
    assertEquals(
      await browser.evaluate(`(() => {
        const first=window.startupAudioStarts[0];
        if (!first || window.streamHeadAborted) return false;
        const source=new URL(first.source);
        const position=first.position*1000 + +(source.searchParams.get('startMs') ?? 0);
        return position >= ${transcode ? 23000 : 23750} && position < 25000 &&
          source.pathname.startsWith(${q(`${base}/songs/`)});
      })()`),
      true,
    );
    assertEquals(await browser.evaluate('window.streamRanges'), [
      transcode ? 'none' : 'bytes',
    ]);
    assertEquals(
      await browser.evaluate(
        `new URL(${audio}.currentSrc).pathname.startsWith(${
          q(`${base}/songs/`)
        })`,
      ),
      true,
    );

    await click(browser, picker);
    await browser.poll(
      `document.querySelector(${
        q(local)
      })?.getAttribute('aria-pressed') === 'true'`,
    );
    assertEquals(
      await browser.evaluate(`(() => {
      const trigger = document.querySelector(${q(picker)});
      const name = trigger.querySelector('.player-picker-name .line-label');
      const menu = document.querySelector('.player-picker-panel:popover-open');
      const rows = [...menu.querySelectorAll('.picker-group button[aria-pressed]')];
      const centerY = ({top, height}) => top + height / 2;
      const labelBounds = rows.map(row => row.querySelector('.line-label').getBoundingClientRect());
      const icons = rows.map(row => row.querySelector('svg')?.getBoundingClientRect());
      const font = element => getComputedStyle(element).fontSize;
      return {
        fullName: name.scrollWidth <= name.clientWidth && name.textContent === 'This browser',
        aligned: rows.length >= 2 && labelBounds.every((label, i) =>
          icons[i]?.right < label.left && Math.abs(centerY(icons[i]) - centerY(label)) < 1 &&
          Math.abs(label.left - labelBounds[0].left) < 1),
        shellType: [...rows, ...menu.querySelectorAll('h2, h3, .household-track')].every(
          element => font(element) === font(trigger)),
      };
    })()`),
      {
        fullName: true,
        aligned: true,
        shellType: true,
      },
    );
    await capture(browser, fixture, 'picker', 'p3');
    await click(
      browser,
      `${panel} .picker-group[aria-label="Household players"] button[aria-pressed="false"]`,
    );
    await text(browser, picker, active.name);
    await browser.poll(
      `!!document.querySelector(${
        q(`${picker} .local-playing-badge`)
      }) && !${audio}.paused`,
    );
    assertEquals(
      (await request<{ player: PlayerDetails }>(`/players/${active.id}`)).player
        .state,
      'playing',
    );
    await selectLocal(browser);

    await seekFraction(0.25);
    if (transcode) {
      await browser.poll(`(() => {
        const url = new URL(${audio}.currentSrc);
        const start = +(url.searchParams.get('startMs') ?? '0');
        return url.searchParams.get('format') === 'mp3' && start >= 30000 && start < 40000 && start % 1000 === 0 && ${audio}.currentTime > 0;
      })()`);
    } else {await browser.poll(
        `${audio}.currentTime >= 30 && ${audio}.currentTime < 40`,
      );}
    await click(browser, openCompact);
    await text(browser, '.now-playing-compact .playback-queue', secondSong);
    await browser.poll(
      `!document.querySelector('.now-playing-compact .speaker-controls, .now-playing-compact [aria-label="Queue actions"]')`,
    );
    await waitForQueueCovers(browser, 1);
    await capture(browser, fixture, 'compact', 'p3');
    await click(browser, bookmarkControl);
    await bookmarkAction('Save current position');
    const bookmarks = `fetch(${q(`${base}/me/bookmarks`)}).then(r => r.json())`;
    await browser.poll(
      `${bookmarks}.then(data => data.bookmarks.some(b => b.positionMs >= 30000 && b.positionMs < 50000))`,
    );
    await key(browser, 'Escape');
    await seekFraction(0.10);
    await browser.poll(
      `+document.querySelector(${
        q(progress)
      })?.getAttribute('aria-valuenow') < 22000`,
    );
    await click(browser, bookmarkControl);
    await bookmarkAction('Jump to');
    await browser.poll(
      `+document.querySelector(${
        q(progress)
      })?.getAttribute('aria-valuenow') >= 30000`,
    );
    await click(browser, bookmarkControl);
    await bookmarkAction('Remove bookmark');
    await browser.poll(
      `${bookmarks}.then(data => data.bookmarks.length === 0)`,
    );
    assertEquals(
      (await request<{ bookmarks: Bookmark[] }>('/me/bookmarks')).bookmarks,
      [],
    );
    await key(browser, 'Escape');
    await click(
      browser,
      '.now-playing-compact [aria-label="Expand now playing"]',
    );
    await text(browser, '.now-playing-expanded .playback-queue', secondSong);
    await browser.poll(
      `!document.querySelector('.now-playing-expanded .speaker-controls, .now-playing-expanded [aria-label="Queue actions"]')`,
    );
    await click(browser, '.expanded-library');

    // Sign in by sharing the same profile/session, but use an actual second
    // top-level tab, not a distinct browser profile or a mocked channel.
    const observer = await browser.openTab();
    await resize(observer, 1280, 900);
    await observer.send('Page.navigate', { url });
    await selectLocal(observer);
    await text(observer, '.playback-title', firstSong);
    await click(observer, transport);
    await text(observer, '.toast-host', 'playing in another tab');
    assertEquals(
      await observer.evaluate(`${audio}.paused && !${audio}.currentSrc`),
      true,
    );
    await click(observer, picker);

    // End the first track through the audio element's actual playback clock.
    // A transcode still plays local audio from the rounded final second.
    await browser.send('Page.bringToFront');
    await click(browser, `.album-card-caption a[title=${q(albumTitle)}]`);
    await text(browser, '#screen-heading', albumTitle);
    await assertSongRowBackgrounds(browser, firstSong);
    await browser.evaluate(`document.querySelector(${q(progress)}).focus()`);
    await key(browser, 'End');
    await text(browser, '.playback-title', secondSong);
    await browser.poll(`!${audio}.paused && ${audio}.currentTime > 0`);
    await assertSongRowBackgrounds(browser, secondSong);
    await observer.send('Page.bringToFront');
    await text(observer, `${panel} .household-playing`, secondSong);
    await browser.send('Page.bringToFront');

    await seekFraction(0.20);
    await browser.poll(
      `+document.querySelector(${
        q(progress)
      })?.getAttribute('aria-valuenow') > 24000`,
    );
    await click(browser, transport);
    await browser.poll(`${audio}.paused`);
    await browser.poll(
      `${readQueue}.then(data => data.queue?.currentIndex === 1 && data.queue?.positionMs > 24000 && data.queue?.songIds?.length === 2)`,
    );
    const position = await browser.evaluate<number>(
      `${readQueue}.then(data => data.queue.positionMs)`,
    );
    await browser.send('Page.reload');
    await selectLocal(browser);
    await text(browser, '.playback-title', secondSong);
    await browser.poll(
      `+document.querySelector(${
        q(progress)
      })?.getAttribute('aria-valuenow') === ${position}`,
    );
    await click(browser, openCompact);
    await click(browser, bookmarkControl);
    await browser.poll(
      `[...document.querySelectorAll(${q(`${panel} button`)})].some(
        button => button.textContent.trim() === 'Save current position' && !button.disabled
      )`,
    );
    await key(browser, 'Escape');
    await key(browser, 'Escape');

    await browser.evaluate('window.holdStreamHead = true');
    await click(browser, transport);
    await browser.poll(
      `window.streamHeadPending && document.querySelector(${
        q(pause)
      })?.matches(':enabled')`,
    );
    await click(browser, pause);
    await browser.poll(
      `window.streamHeadAborted && ${audio}.paused && !${audio}.currentSrc`,
    );
    await browser.poll(
      `document.querySelector(${
        q(transport)
      })?.matches('[aria-label="Play"]:enabled')`,
    );
    await click(browser, transport);
    await browser.poll(
      `!${audio}.paused && ${
        transcode
          ? `+new URL(${audio}.currentSrc).searchParams.get('startMs') >= 24000`
          : `${audio}.currentTime > 24`
      }`,
    );
    await assertButtonName(browser, picker, 'Playback player: This browser');
    assertEquals(browser.exceptions, []);
    assertEquals(observer.exceptions, []);
  } finally {
    await browser.close();
  }
}

async function observeSongLookups(
  tab: Pick<BrowserPage, 'send'>,
  prefix: string,
) {
  await tab.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const original = window.fetch;
      const base = ${q(`${prefix}/api/v1/songs`)};
      const probe = window.songLookup = { batches: [], details: [] };
      window.fetch = (input, init) => {
        const { pathname, searchParams } = new URL(input, location.href);
        if (pathname === base && searchParams.has('ids')) {
          probe.batches.push(searchParams.get('ids').split(','));
        } else if (pathname.startsWith(base + '/') &&
            !pathname.slice(base.length + 1).includes('/')) {
          probe.details.push(pathname);
        }
        return original(input, init);
      };
    })()`,
  });
}

async function verifyInlinePlaybackArtwork(page: Browser, prefix: string) {
  // A cold tab shares the authenticated cookie but not the catalog artwork cache.
  const tab = await page.openTab();
  try {
    await observeSongLookups(tab, prefix);
    await resize(tab, 1920, 1200);
    await tab.send('Page.navigate', { url: `${origin}${prefix}/` });
    await text(tab, '.playback-title', firstSong);
    await click(tab, openCompact);
    const cover = '#now-playing .now-playing-track .artwork-cover';
    const upcoming = '#now-playing .queue-row .artwork-cover';
    await text(tab, '#now-playing .queue-row', secondSong);
    await tab.poll(`[${q(cover)}, ${q(upcoming)}].every(selector => {
      const image = document.querySelector(selector);
      return image?.naturalWidth > 0 &&
        new URL(image.src).pathname.startsWith(${
      q(`${prefix}/api/v1/artwork/song%3A`)
    });
    })`);
    assertEquals(await tab.evaluate('window.songLookup'), {
      batches: [],
      details: [],
    });
    assertEquals(tab.exceptions, []);
  } finally {
    await tab.send('Page.close');
  }
}

async function verifyBatchedQueueRestore(
  page: Browser,
  prefix: string,
  request: ReturnType<typeof api>,
) {
  const cap = 20;
  await request('/admin/settings', 'PATCH', {
    changes: [{ key: 'songs.batchMaxIds', value: cap }],
  });
  const { songs } = await request<{ songs: Song[] }>(
    '/songs?sort=name&limit=100',
  );
  // Keep artwork on the current track and the first and last queue rows.
  const covered = songs.filter(({ artwork }) => artwork !== null);
  const ordered = [
    ...covered.slice(0, -1),
    ...songs.filter(({ artwork }) => artwork === null),
    covered.at(-1)!,
  ];
  const songIds = ordered.map(({ id }) => id);
  assertEquals(new Set(songIds).size, albumCount + 1);
  const { version } = await request<{ version: number }>('/me/queue');
  await request('/me/queue', 'PUT', {
    expectedVersion: version,
    songIds,
    currentIndex: 0,
    positionMs: 0,
  });

  const tab = await page.openTab();
  try {
    await observeSongLookups(tab, prefix);
    await resize(tab, 1920, 1200);
    await tab.send('Page.navigate', { url: `${origin}${prefix}/` });
    await tab.poll(`!!document.querySelector(${q(picker)})`);
    const documentStart = await tab.evaluate<number>('performance.timeOrigin');
    await tab.send('Page.reload');
    await tab.poll(`performance.timeOrigin !== ${documentStart}`);
    await click(tab, picker);
    await click(tab, `${panel} .picker-local button`);
    await text(tab, picker, 'This browser');
    await text(tab, '.playback-title', ordered[0].label);
    await click(tab, openCompact);
    const rows = '#now-playing .queue-row';
    await text(tab, rows, ordered[1].label);
    await waitForQueueCovers(tab, 1);
    await click(tab, '#now-playing .queue-more:enabled');
    const labels = `Array.from(document.querySelectorAll(${
      q(`${rows} .now-playing-track-labels .line-label:first-child`)
    }), el => el.textContent)`;
    await tab.poll(
      `JSON.stringify(${labels}) === ${
        q(q(ordered.slice(1).map(({ label }) => label)))
      }`,
    );
    await point(tab, `${rows}:last-child .line-label:first-child`);
    await tab.poll(
      `document.querySelector(${
        q(`${rows}:last-child .artwork-cover`)
      })?.naturalWidth > 0`,
    );
    const { batches, details } = await tab.evaluate<{
      batches: string[][];
      details: string[];
    }>('window.songLookup');
    assertEquals(details, []);
    assert(batches.every((ids) => ids.length > 0 && ids.length <= cap));
    assertEquals([...new Set(batches.flat())].sort(), [...songIds].sort());
    // The current song and the last page can each leave a partial batch.
    assert(batches.length <= Math.ceil(songIds.length / cap) + 2, q(batches));
    console.log(
      `Queue restore at ${prefix}/: ${songIds.length} songs in ${batches.length} batches, 0 detail requests`,
    );
    assertEquals(tab.exceptions, []);
  } finally {
    await tab.send('Page.close');
  }
}

async function verifyMenus(browser: Browser, fixture: string) {
  await browser.evaluate(`document.querySelector(${q(opener)}).focus()`);
  await key(browser, 'Enter');
  await browser.poll(`!!document.querySelector(${q(panel)})`);
  await browser.poll(
    `document.activeElement?.matches(${
      q(`${panel} .menu-action:first-child`)
    })`,
  );
  await capture(browser, fixture, 'menu-focus');
  await key(browser, 'Escape');
  await browser.poll(
    `!document.querySelector(${q(panel)}) && document.activeElement?.matches(${
      q(opener)
    })`,
  );
  await click(browser, opener);
  await browser.poll(`!!document.querySelector(${q(panel)})`);
  await click(browser, '#screen-heading');
  await browser.poll(`!document.querySelector(${q(panel)})`);
  await resize(browser, 390, 700);
  await probeGeometry(browser);
  // Bring the opener to the lower edge of its scrollport; the menu must flip
  // or shift into view instead of being clipped by its virtualized ancestor.
  await browser.poll(`!!${visibleAlbumAtTop(grid)}`);
  const nearBottom = await browser.evaluate<string>(`(() => {
    const port = document.querySelector(${q(grid)});
    const bottom = port.getBoundingClientRect().bottom;
    const target = [...port.querySelectorAll('.album-card button')].find(b => b.getBoundingClientRect().bottom > bottom);
    if (!target) throw Error('No overscanned action below the narrow scrollport');
    port.scrollTop += target.getBoundingClientRect().bottom - bottom + 4;
    return 'button[aria-label=' + JSON.stringify(target.getAttribute('aria-label')) + ']';
  })()`);
  await browser.poll(`(() => {
    const button = document.querySelector(${q(nearBottom)});
    if (!button) return false;
    const gap = document.querySelector(${
    q(grid)
  }).getBoundingClientRect().bottom - button.getBoundingClientRect().bottom;
    return gap >= 0 && gap <= 8;
  })()`);
  await click(browser, nearBottom);
  await browser.poll(`!!document.querySelector(${q(panel)})`);
  const inside = await browser.evaluate<boolean>(`(() => {
    const r = document.querySelector(${q(panel)}).getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
  })()`);
  assert(inside, 'Narrow popup remains inside the viewport');
  await capture(browser, fixture, 'menu-narrow');
  await key(browser, 'Escape');
  await resize(browser, 1920, 1200);
  await browser.evaluate(`document.querySelector(${q(grid)}).scrollTop = 0`);
}

async function verifyFolderPager(browser: Browser) {
  const songs = '.song-table[aria-label="Songs in this folder"]';
  const pager = '.folder-pager[aria-label="Browse songs"]';
  await browser.evaluate(`(() => {
    const original = window.fetch;
    let shrunk = false;
    window.restoreFolderFetch = () => { window.fetch = original; };
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      if (!url.pathname.endsWith('/api/v1/folders') || url.searchParams.get('path') !== ${
    q(`${artistName}/${albumTitle}`)
  }) return original(input, init);
      url.searchParams.set('songLimit', '1');
      const response = await original(url.href, init);
      if (!response.ok) return response;
      const data = await response.json();
      // Model the last track being removed by the time Next reads its page.
      if (data.songs.offset > 0) shrunk = true;
      if (shrunk) {
        data.songs.total = 1;
        if (data.songs.offset > 0) data.songs.songs = [];
      }
      return Response.json(data);
    };
  })()`);
  try {
    await click(
      browser,
      `.folder-entries .folder-link[title=${q(albumTitle)}]`,
    );
    await text(browser, songs, firstSong);
    await click(browser, `${pager} button:last-child:enabled`);
    await browser.poll(`!document.querySelector(${q(songs)})`);
    await text(browser, `${pager} span`, '0 of 1');
    await browser.poll(
      `!!document.querySelector(${q(`${pager} button:last-child:disabled`)})`,
    );
    await click(browser, `${pager} button:first-child:enabled`);
    await text(browser, songs, firstSong);
    await browser.poll(`!document.querySelector(${q(pager)})`);
  } finally {
    await browser.evaluate('window.restoreFolderFetch()');
  }
}

async function verifyRoutes(browser: Browser) {
  await click(browser, `.album-card-caption a[title=${q(albumTitle)}]`);
  await text(browser, '#screen-heading', albumTitle);
  await text(browser, '.song-table', firstSong);
  const inspector = '.song-table tbody tr:first-child button.secondary-action';
  await text(browser, inspector, 'Details');
  await assertButtonName(browser, inspector, `Details for ${firstSong}`);
  await click(browser, inspector);
  await assertButtonName(browser, 'dialog:modal .icon-button', 'Close dialog');
  assertEquals(
    await browser.evaluate(`(async () => {
    const dialog = document.querySelector('dialog:modal');
    const trigger = document.querySelector(${q(inspector)});
    const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    dialog.querySelector('button[aria-label="Close dialog"]').click();
    trigger.click();
    await closed;
    if (!dialog.matches(':modal')) throw new Error('Inspector did not reopen');
    // The modal makes the trigger inert to pointer input; invoke its toggle
    // directly so we can check that the overlay owner still knows it is open.
    trigger.click();
    return dialog.open;
  })()`),
    false,
    'A queued close event must not lose ownership of the reopened dialog',
  );
  await click(browser, `.media-summary a[title=${q(artistName)}]`);
  await text(browser, '#screen-heading', artistName);
  await text(browser, '.album-card-row', albumTitle);
  await click(browser, 'a[href="#/library/artists"]');
  await text(browser, '.artist-grid', artistName);
  const index = '.artist-index button';
  const letter = await browser.evaluate<string>(
    `document.querySelector(${q(index)}).textContent.trim()`,
  );
  assert(letter);
  await assertButtonName(browser, index, `Jump to ${letter}`);
  await click(browser, 'a[href="#/library/songs"]');
  await text(browser, '.song-table', firstSong);
  await click(browser, 'a[href="#/library/genres"]');
  await text(browser, '.catalog-directory', 'Ambient');
  await click(browser, '.catalog-directory a[title="Ambient"]');
  await text(browser, '#screen-heading', 'Ambient');
  await text(browser, 'nav[aria-label="Genre path"]', 'Genres');
  await text(browser, '.song-table', firstSong);
  await click(browser, 'a[href="#/library/folders"]');
  await click(browser, '.folder-entries .folder-link');
  await click(browser, `.folder-entries .folder-link[title=${q(artistName)}]`);
  await click(browser, `.folder-entries .folder-link[title=${q(albumTitle)}]`);
  await text(browser, '.song-table', secondSong);
  const folderHash = await browser.evaluate('location.hash');
  await browser.evaluate('history.back()');
  await text(browser, '.folder-entries', albumTitle);
  await browser.evaluate('history.forward()');
  await text(browser, '.song-table', secondSong);
  assertEquals(await browser.evaluate('location.hash'), folderHash);
  await browser.evaluate('history.back()');
  await text(browser, '.folder-entries', albumTitle);
  await verifyFolderPager(browser);
  await fill(browser, 'input[name=query]', firstSong);
  await click(browser, 'button[aria-label="Search library"]');
  await text(browser, '#screen-heading', 'Search');
  await text(browser, '.song-table[aria-label="Matching songs"]', firstSong);
  await click(browser, 'a[href="#/library/albums"]');
  await sortByName(browser);
  await text(browser, grid, albumTitle);
}

async function verifyStarReconciliation(browser: Browser, prefix: string) {
  const albums = `${prefix}/api/v1/albums`;
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const gate = Promise.withResolvers();
    const probe = window.personalProbe = { writes: 0, reads: 0, saved: false };
    window.fetch = async (url, init) => {
      const { pathname } = new URL(url, location.href);
      if (pathname.startsWith(${
    q(`${albums}/`)
  }) && pathname.endsWith('/star') && init?.method === 'PUT') {
        probe.writes++;
        const response = await original(url, init);
        probe.saved = response.ok;
        return response;
      }
      if (probe.writes && pathname === ${q(albums)} && init?.method === 'GET') {
        probe.reads++;
        const signal = init.signal;
        await (${browserHold})('release or abort of album revalidation',
          Promise.race([gate.promise, new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]));
      }
      return original(url, init);
    };
    probe.release = () => { window.fetch = original; gate.resolve(); };
  })()`);
  const star = `document.querySelector(${q(favorite)})`;
  const rate = `document.querySelector(${
    q(`${panel} button[aria-label="4 stars"]`)
  })`;
  try {
    await click(browser, opener);
    await browser.poll(`${star}?.getAttribute('aria-pressed') === 'false'`);
    await click(browser, favorite);
    await browser.poll(
      `window.personalProbe.saved && window.personalProbe.reads > 0`,
    );
    await key(browser, 'Escape');
    await click(browser, 'button[aria-label="List"]');
    await text(browser, list, albumTitle);
    await click(browser, opener);
    await browser.poll(`${star}?.getAttribute('aria-pressed') === 'false'`);
    assertEquals(
      await browser.evaluate(`${star}.disabled && ${rate}.disabled`),
      true,
      'Both personal controls stay disabled after the album menu remounts',
    );
    assertEquals(await browser.evaluate('window.personalProbe.writes'), 1);
  } finally {
    await browser.evaluate('window.personalProbe.release()');
  }
  // The refreshed row may itself replace the open menu.
  await browser.poll(`!document.querySelector(${q(panel)})`);
  await click(browser, opener);
  await browser.poll(
    `${star}?.getAttribute('aria-pressed') === 'true' && !${star}.disabled`,
  );
  await key(browser, 'Escape');
  await click(browser, 'button[aria-label="Artwork"]');
  await text(browser, grid, albumTitle);
}

async function verifyActionSurvivesRemount(
  browser: Browser,
  prefix: string,
  player: string,
) {
  const albums = `${prefix}/api/v1/albums/`;
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const gate = Promise.withResolvers();
    const probe = window.mixProbe = {};
    window.fetch = async (url, init) => {
      const { pathname } = new URL(url, location.href);
      const response = await original(url, init);
      if (pathname.startsWith(${q(albums)}) && pathname.endsWith('/mix')) {
        probe.signal = init.signal;
        probe.ids = (await response.clone().json()).songs.map(song => song.id);
        await (${browserHold})('release of Instant Mix response', gate.promise);
      }
      return response;
    };
    probe.release = () => { window.fetch = original; gate.resolve(); };
  })()`);
  try {
    await click(browser, opener);
    await menuAction(browser, 'Instant Mix (replaces queue)');
    await browser.poll('window.mixProbe.ids?.length > 0');
    await click(browser, 'button[aria-label="List"]');
    await text(browser, list, albumTitle);
    assertEquals(
      await browser.evaluate('window.mixProbe.signal.aborted'),
      false,
      'An admitted action is not cancelled when its album card unmounts',
    );
  } finally {
    await browser.evaluate('window.mixProbe.release()');
  }
  const queuePath = `${prefix}/api/v1${player}/queue?view=all&limit=200`;
  await browser.poll(`fetch(${q(queuePath)}).then(r => r.json()).then(queue =>
    JSON.stringify(queue.items?.map(({ reference }) => reference.id)) ===
    JSON.stringify(window.mixProbe.ids))`);
  await click(browser, 'button[aria-label="Artwork"]');
  await text(browser, grid, albumTitle);
  await browser.poll(`!!document.querySelector(${q(`${transport}:enabled`)})`);
}

async function verifyLibraryCreationRetry(browser: Browser, prefix: string) {
  const retry = '.results-status button';
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const probe = window.libraryCreation = {
      posts: 0, failedReads: 0, clicks: 0, retries: 0, heldReads: 0,
    };
    const refresh = Promise.withResolvers();
    const base = ${q(`${prefix}/api/v1`)};
    function admitRetry(event) {
      if (event.isTrusted && event.target.closest(${q(retry)})) probe.clicks++;
    }
    document.addEventListener('click', admitRetry, true);
    window.fetch = async function(input, init) {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      if (path === base + '/admin/libraries' && init?.method === 'POST') {
        probe.posts++;
        const response = await original(input, init);
        if (response.ok) probe.created = true;
        return response;
      }
      if (path === base + '/libraries' && probe.created) {
        if (!probe.clicks) {
          probe.failedReads++;
          if (probe.retryButton) {
            probe.heldReads++;
            await (${browserHold})('release of library revalidation', refresh.promise);
          }
          return new Response(null, { status: 503 });
        }
        probe.retries++;
      }
      return original(input, init);
    };
    probe.invalidate = () => {
      const button = document.querySelector(${q(retry)});
      if (!button || window.librarySocket?.readyState !== WebSocket.OPEN) return false;
      probe.retryButton = button;
      button.focus();
      window.librarySocket.dispatchEvent(new MessageEvent('message', { data: ${
    q(q({
      type: 'changed',
      events: { libraries: { ids: '*', aspects: ['catalog'] } },
    }))
  } }));
      return true;
    };
    probe.restore = () => {
      refresh.resolve();
      window.fetch = original;
      document.removeEventListener('click', admitRetry, true);
    };
  })()`);
  try {
    await click(browser, '.onboarding-form button[type=submit]');
    await browser.poll('window.libraryCreation.failedReads > 0');
    await text(browser, '.onboarding [role=status]', 'Library added.');
    await text(
      browser,
      '.results-status [role=alert]',
      'Could not load libraries.',
    );
    assertEquals(
      await browser.evaluate(
        '!!document.querySelector(".onboarding-form button[type=submit]")',
      ),
      false,
    );
    // Force another catalog refresh while Retry is actionable. The response
    // stays held until after the guarded click, independent of scan timing.
    await browser.poll('window.libraryCreation.invalidate()');
    await browser.poll('window.libraryCreation.heldReads > 0');
    assertEquals(
      await browser.evaluate(`(() => {
        const button = window.libraryCreation.retryButton;
        return button === document.querySelector(${q(retry)}) &&
          button === document.activeElement;
      })()`),
      true,
      'A catalog refresh must not revoke the visible Retry or its focus',
    );
    await click(browser, retry);
    await browser.poll('window.libraryCreation.retries > 0');
    await browser.poll('!document.querySelector(".onboarding")');
    assertEquals(await browser.evaluate('window.libraryCreation.clicks'), 1);
    assertEquals(await browser.evaluate('window.libraryCreation.posts'), 1);
  } finally {
    await browser.evaluate('window.libraryCreation.restore()');
  }
}

const ignore = await browserTestsIgnored();
Deno.test({
  name: 'WebUI browser: hit-test and read coordinates together',
  ignore,
}, async () => {
  const page = await chromium();
  try {
    await page.evaluate(`(() => {
      document.body.innerHTML = '<button id="retry" style="position:fixed;left:40px;top:30px;width:80px;height:40px">Retry</button>';
      const query = document.querySelector.bind(document);
      let hits = 0;
      document.querySelector = (selector) => {
        if (selector === '#retry' && ++hits === 2) {
          // A transient control can disappear between browser commands.
          query(selector)?.remove();
        }
        return query(selector);
      };
    })()`);
    assertEquals(await point(page, '#retry'), { x: 80, y: 50 });
  } finally {
    await page.close();
  }
});

for (const prefix of ['', '/music']) {
  Deno.test({
    name: `WebUI browser: library and household playback at ${prefix}/`,
    ignore,
  }, async (t) => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-library-' });
    const fixture = prefix ? 'music' : 'root';
    using sockets = reservePorts(3);
    const [port, own, ws] = sockets.ports;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let fixtureIngress: BrowserIngress | undefined;
    let browser: Browser | undefined;
    let receiver: Awaited<ReturnType<typeof startFakeRaop>> | undefined;
    let kitchen: Awaited<ReturnType<typeof startFakeRaop>> | undefined;
    let stopAdvertisement: (() => Promise<void>) | undefined;
    let stopKitchenAdvertisement: (() => Promise<void>) | undefined;
    const observer = Deno.createHttpClient({ poolMaxIdlePerHost: 0 });
    try {
      await seedMusic(root);
      sockets.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'browser-library-disposable-secret',
          MELOFON_USER: username,
          MELOFON_PASSWORD: password,
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${prefix}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      assert(!server.setupMode);
      const ingress = fixtureIngress = browserIngress(
        `http://127.0.0.1:${port}`,
        root,
      );
      await ingress.start();
      const { key: token } = await api(prefix, observer)<{ key: string }>(
        '/session',
        'POST',
        {
          username,
          password,
          use: 'bearer',
          deviceName: 'Browser library observer',
        },
      );
      const request = api(prefix, observer, token);
      const page = browser = await chromium();
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
        const NativeSocket = window.WebSocket;
        window.WebSocket = class ObservedSocket extends NativeSocket {
          constructor(url) {
            super(url);
            window.librarySocket = this;
          }
        };
        window.albumReads = [];
        const originalFetch = window.fetch.bind(window);
        window.fetch = function(input, init) {
          const url = new URL(input instanceof Request ? input.url : input, location.href);
          if (url.pathname === ${
          q(`${prefix}/api/v1/albums`)
        } && (init?.method ?? 'GET') === 'GET') window.albumReads.push(url.href);
          return originalFetch(input, init);
        };`,
      });
      await resize(page, 1920, 1200);
      await page.send('Page.navigate', { url: `${origin}${prefix}/` });
      assert(
        await t.step(
          'Sign in on plain HTTP and onboard a library',
          async () => {
            await text(page, '.sign-in h2', 'Sign in');
            assertEquals(await page.evaluate('isSecureContext'), false);
            assertEquals(
              await page.evaluate('location.pathname'),
              `${prefix}/`,
            );
            await fill(page, 'input[name=username]', username);
            await fill(page, 'input[name=password]', password);
            await click(page, 'form button[type=submit]');
            await text(page, '#onboarding-heading', 'Add a music library');
            await fill(
              page,
              '.onboarding-form label:first-child input',
              'Music',
            );
            await fill(
              page,
              '.onboarding-form label:nth-child(2) input',
              `${root}/media`,
            );
            await assertButtonName(
              page,
              '.onboarding-form button[type=submit]',
              'Add music library',
            );
            await verifyLibraryCreationRetry(page, prefix);
            // Recently played legitimately has no rows on the new account.
            // Choose a catalog sort, then observe the implicit scan in the UI.
            await sortByName(page);
            await text(page, grid, albumTitle);
          },
        ),
      );
      assert(
        await t.step(
          'Switch between Artwork and List with a second page loaded',
          async () => {
            await verifyModes(page, prefix);
            await probeGeometry(page);
            await verifySortAppearance(page, fixture);
          },
        ),
      );
      assert(
        await t.step(
          'Open overlays with keyboard and pointer at wide and narrow sizes',
          async () => {
            await verifyMenus(page, fixture);
          },
        ),
      );
      assert(
        await t.step(
          'Keep mobile drawer focus inside and restore it on close or resize',
          async () => await verifyDrawerFocus(page),
        ),
      );
      assert(
        await t.step(
          'Browse detail, artist, song, genre and folder routes, then search',
          async () => {
            await verifyRoutes(page);
          },
        ),
      );
      assert(
        await t.step('Star and unstar an album through Favorites', async () => {
          await verifyStarReconciliation(page, prefix);
          await click(page, 'a[href="#/library/favorites"]');
          await text(page, '#screen-heading', 'Favorites');
          await text(page, '.album-card-caption', albumTitle);
          await click(page, opener);
          await page.poll(
            `document.querySelector(${
              q(favorite)
            })?.getAttribute('aria-pressed') === 'true'`,
          );
          await click(page, favorite);
          await page.poll(`!document.querySelector(${q(opener)})`);
          assertEquals(
            (await request<{ albums: Album[] }>('/albums?isStarred=true'))
              .albums,
            [],
          );
          await click(page, 'a[href="#/library/albums"]');
          await sortByName(page);
          await text(page, grid, albumTitle);
        }),
      );
      assert(
        await t.step(
          'Play and enqueue via the real server and a test AirPlay sink',
          async () => {
            receiver = await startFakeRaop({ captureAudio: true });
            stopAdvertisement = await advertiseSink(receiver.port);
            const { players } = await request<{ players: PlayerSummary[] }>(
              '/players',
            );
            const active = players.find((player) => player.isDefault);
            assert(active);
            const player = `/players/${encodeURIComponent(active.id)}`;
            const management = {
              browser: page,
              base: `${prefix}/api/v1`,
              request,
              click: (selector: string) => click(page, selector),
              text: (selector: string, wanted: string) =>
                text(page, selector, wanted),
              fill: (selector: string, value: string) =>
                fill(page, selector, value),
              resize: (width: number, height: number) =>
                resize(page, width, height),
              escape: () => key(page, 'Escape'),
              capture: (name: string) => capture(page, fixture, name),
            };
            const play = async () => {
              await click(page, opener);
              await menuAction(page, 'Play now (replaces queue)');
            };
            await verifyManagementPlaybackError(management, player, play);
            await play();
            await verifyAttachRecovery(management, player);
            const { speaker } = await request<{ speaker: { id: string } }>(
              '/speakers',
              'POST',
              {
                protocol: 'airplay',
                address: '127.0.0.1',
                port: receiver.port,
                name: 'Listening Room',
              },
            );
            await request(
              `${player}/speakers/${encodeURIComponent(speaker.id)}`,
              'PUT',
              {},
            );
            await verifyActionSurvivesRemount(page, prefix, player);
            await click(page, opener);
            await menuAction(page, 'Play now (replaces queue)');
            // The mix may start with this same song, so its title and indicator
            // cannot show that the album has replaced the mix.
            const queuePath = `${prefix}/api/v1${player}/queue?view=all`;
            await page.poll(
              `fetch(${
                q(queuePath)
              }).then(r => r.json()).then(q => q.items.length === 2)`,
            );
            await text(page, '.playback-title', firstSong);
            await page.poll(
              `!!document.querySelector('.album-card:has(a[title=${
                q(albumTitle)
              }]) .playing-indicator')`,
            );
            const { player: playing } = await request<
              { player: PlayerDetails }
            >(player);
            assertEquals(playing.state, 'playing');
            assert(playing.current?.kind === 'song');
            assertEquals(playing.current.song.label, firstSong);
            const queue = () => request<QueuePage>(`${player}/queue?view=all`);
            const initial = await queue();
            assertEquals(initial.items.length, 2);
            await page.poll(
              `!!document.querySelector(${q(`${transport}:enabled`)})`,
            );
            await click(page, opener);
            await menuAction(page, 'Add to queue');
            await page.poll(
              `fetch(${
                q(queuePath)
              }).then(r => r.json()).then(q => q.items.length === 4)`,
            );
            const appended = await queue();
            assertEquals(appended.currentEntryId, playing.current?.entryId);
            assertEquals(
              appended.items.slice(0, 2).map((item) => item.entryId),
              initial.items.map((item) => item.entryId),
            );
            assertEquals(
              appended.items.slice(0, 2).map((item) => item.reference),
              appended.items.slice(2).map((item) => item.reference),
            );
            await verifyInlinePlaybackArtwork(page, prefix);
            const audioDeadline = Date.now() + 5000;
            while (
              !receiver.sessions.some((session) => session.audioPayloads.length)
            ) {
              assert(Date.now() < audioDeadline, 'Test receiver got audio');
              await new Promise<void>((resolve) => setTimeout(resolve, 20));
            }
            await page.evaluate(
              `document.querySelector(${q(grid)}).scrollTop = 0`,
            );
            await text(page, grid, albumTitle);
            await page.send('Input.dispatchMouseEvent', {
              x: 0,
              y: 0,
              type: 'mouseMoved',
            });
            const scroll = await page.evaluate<
              { shell: number; artwork: number }
            >(`(() => {
              const shell = document.querySelector('.main-region');
              const art = document.querySelector(${q(grid)});
              return {shell: shell.scrollHeight - shell.clientHeight, artwork: art.scrollHeight - art.clientHeight};
            })()`);
            assert(
              scroll.shell <= 1 && scroll.artwork > 0,
              `Artwork owns its scroll without extending the shell: ${
                JSON.stringify(scroll)
              }`,
            );
            await waitForVisibleCovers(page, grid);
            await page.poll(`(() => {
              const rendered = document.querySelector(${
              q(elapsed)
            })?.textContent;
              return !!rendered && rendered !== '0:00';
            })()`);
            await capture(page, fixture, 'artwork');
            // Start while the shared Artwork preference and household audio
            // are both still active, before the List and pause checks below.
            await verifyLocalPlayback(prefix, active, request);
            await assertButtonName(
              page,
              '.playback-bar .player-picker',
              `Playback player: ${active.name}`,
            );
            await click(page, 'button[aria-label="List"]');
            await page.poll(
              `!!document.querySelector('.album-table-row.is-playing .playing-indicator')`,
            );
            await pref(page, prefix, 'list');
            await page.send('Input.dispatchMouseEvent', {
              x: 0,
              y: 0,
              type: 'mouseMoved',
            });
            await waitForVisibleCovers(page, list);
            await capture(page, fixture, 'list');
            await verifyElapsedClock(page, `${prefix}/api/v1${player}`);
            await click(page, 'button[aria-label="Artwork"]');
            await text(page, grid, albumTitle);
            const { player: other } = await request<{ player: PlayerDetails }>(
              '/players',
              'POST',
              { name: 'Bedroom' },
            );
            const playback = {
              browser: page,
              base: `${prefix}/api/v1`,
              active,
              other,
              track: firstSong,
              click: (selector: string) => click(page, selector),
              text: (selector: string, wanted: string) =>
                text(page, selector, wanted),
              resize: (width: number, height: number) =>
                resize(page, width, height),
              escape: () => key(page, 'Escape'),
              arrow: (name: 'ArrowUp' | 'ArrowDown') => key(page, name),
              tab: (reverse = false) => key(page, 'Tab', reverse ? 8 : 0),
              readPlayer: async () =>
                (await request<{ player: PlayerDetails }>(player)).player,
              request,
              capture: (name: string) => capture(page, fixture, name),
            };
            await verifyPlaybackBar(playback);
            // The transport checks play part of the long track. Rewind it so
            // that it cannot finish during the Compact and Expanded checks.
            await request(`${player}/seek`, 'POST', { positionMs: 0 });
            const compact = {
              ...playback,
              artworkGrid: grid,
              room: 'Listening Room',
            };
            await verifyCompact(compact);
            const { albums } = await request<{ albums: Album[] }>(
              '/albums?limit=4&sort=name',
            );
            await request(`${player}/queue/items`, 'POST', {
              references: albums.slice(1).map(({ id }) => ({
                kind: 'album',
                id,
              })),
              where: 'next',
            });
            kitchen = await startFakeRaop({ bindAddress: '127.0.0.2' });
            stopKitchenAdvertisement = await advertiseSink(kitchen.port, true);
            const { speaker: kitchenSpeaker } = await request<{
              speaker: { id: string };
            }>('/speakers', 'POST', {
              protocol: 'airplay',
              address: '127.0.0.2',
              port: kitchen.port,
              name: 'Kitchen',
            });
            await request(
              `${player}/speakers/${encodeURIComponent(kitchenSpeaker.id)}`,
              'PUT',
              {},
            );
            await waitForVisibleCovers(page, grid);
            await captureCompact(compact);
            await verifyExpanded(compact);
            await request(`${player}/pause`, 'POST');
            await verifyManagePlayers(management, active);
            await verifySpeakerManagement(
              management,
              active,
              other,
              kitchenSpeaker.id,
            );
          },
        ),
      );
      assert(
        await t.step(
          'Reload This browser and hydrate all saved queue titles and artwork in bounded batches',
          async () => await verifyBatchedQueueRestore(page, prefix, request),
        ),
      );
      assertEquals(page.exceptions, []);
    } finally {
      // Close this fixture's observer pool before draining the owned ingress.
      await cleanupBrowserFixture(
        root,
        fixtureIngress,
        function closeObserver() {
          return observer.close();
        },
        function closeChromium() {
          return browser?.close();
        },
        function shutDownMelofon() {
          return server?.shutdown();
        },
        function closeKitchenReceiver() {
          return kitchen?.close();
        },
        function closeAirPlayReceiver() {
          return receiver?.close();
        },
        function stopKitchenDns() {
          return stopKitchenAdvertisement?.();
        },
        function stopSpeakerDns() {
          return stopAdvertisement?.();
        },
      );
    }
  });
}

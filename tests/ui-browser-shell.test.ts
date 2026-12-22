import { assert, assertAlmostEquals, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { startServer } from '../src/server.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { reservePorts } from './helpers/ports.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const username = 'browser-admin';
const password = 'browser-shell-password';

async function viewport(
  browser: Browser,
  width: number,
  height: number,
): Promise<void> {
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await browser.poll(`innerWidth === ${width} && innerHeight === ${height}`);
}

async function point(browser: Browser, selector: string) {
  return await browser.evaluate<{ x: number; y: number }>(`(() => {
    const box = document.querySelector(${
    JSON.stringify(selector)
  }).getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
}

async function click(browser: Browser, selector: string): Promise<void> {
  const at = await point(browser, selector);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await browser.send('Input.dispatchMouseEvent', {
      ...at,
      type,
      button: 'left',
      clickCount: 1,
    });
  }
}

async function key(browser: Browser, key: string, code: string): Promise<void> {
  const windowsVirtualKeyCode = key === 'Tab' ? 9 : 27;
  for (const type of ['rawKeyDown', 'keyUp']) {
    await browser.send('Input.dispatchKeyEvent', {
      type,
      key,
      code,
      windowsVirtualKeyCode,
    });
  }
}

async function capture(browser: Browser, name: string): Promise<void> {
  const dir = Deno.env.get('TMPDIR');
  assert(dir?.startsWith('/app/.test-tmp/'));
  const png = await browser.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
  });
  await Deno.writeFile(`${dir}/${name}.png`, decodeBase64(png.data));
}

async function fillSignIn(browser: Browser, pass: string): Promise<void> {
  await browser.evaluate(
    `document.querySelector('input[name=username]').value = ${
      JSON.stringify(username)
    };
    document.querySelector('input[name=password]').value = ${
      JSON.stringify(pass)
    };`,
  );
  await click(browser, 'form button[type=submit]');
}

async function verifyShellGeometry(browser: Browser): Promise<void> {
  const result = await browser.evaluate<{
    edge: number;
    top: number;
    main: number;
    sidebarHeight: number;
    topHeight: number;
    barHeight: number;
    viewportHeight: number;
    labels: number;
    pad: number;
    iconPad: number[];
    labelPad: number;
    topBottom: number;
    barTop: number;
    titleOffset: number;
    disabled: boolean;
  }>(`(() => {
    const select = (q) => document.querySelector(q);
    const box = (q) => select(q).getBoundingClientRect();
    const sidebar = box('.sidebar'), bar = box('.playback-bar'), header = box('.top-bar'), main = box('.main-region');
    const link = select('.sidebar .nav-link[aria-current]');
    const label = link.querySelector('.nav-label').getBoundingClientRect();
    const search = box('.library-search button'), icon = box('.library-search button svg');
    const labels = Array.from(document.querySelectorAll('.nav-label'));
    return { edge: bar.left - sidebar.right, top: header.left - sidebar.right, main: main.left - sidebar.right,
      sidebarHeight: sidebar.height, topHeight: header.height, barHeight: bar.height, viewportHeight: innerHeight,
      labels: labels.filter((el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1 && getComputedStyle(el).whiteSpace === 'nowrap').length,
      pad: parseFloat(getComputedStyle(link).paddingInlineStart) - parseFloat(getComputedStyle(link).paddingInlineEnd),
      iconPad: [icon.left - search.left, search.right - icon.right, icon.top - search.top, search.bottom - icon.bottom],
      labelPad: link.getBoundingClientRect().right - label.right,
      topBottom: main.top - header.bottom, barTop: bar.top - main.bottom,
      titleOffset: box('#screen-heading').left - box('.section-tabs .nav-label').left,
      disabled: ['Previous', 'Play', 'Next'].every(label => select('.playback-bar button[aria-label="' + label + '"]')?.disabled) &&
        ['.player-picker', '.queue-toggle'].every(control => select('.playback-bar ' + control)?.matches(':enabled')),
    };
  })()`);
  for (
    const key of [
      'edge',
      'top',
      'main',
      'pad',
      'topBottom',
      'barTop',
      'titleOffset',
    ] as const
  ) {
    assertAlmostEquals(result[key], 0, 0.5, key);
  }
  assertEquals(result.sidebarHeight, result.viewportHeight);
  assertEquals(result.topHeight, 56);
  assertEquals(result.barHeight, 78);
  assert(result.labels >= 12);
  assert(result.labelPad >= 12);
  assert(result.disabled);
  for (const pad of result.iconPad) {
    assertAlmostEquals(pad, result.iconPad[0], 1);
  }
}

async function sessionRequest(
  prefix: string,
  path: string,
  method: string,
  body?: unknown,
  token?: string,
) {
  return await fetch(`${origin}${prefix}/api/v1${path}`, {
    method,
    headers: {
      Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

async function verifyPickerWidth(
  browser: Browser,
  prefix: string,
  token: string,
) {
  const players = await sessionRequest(
    prefix,
    '/players',
    'GET',
    undefined,
    token,
  );
  assertEquals(players.status, 200);
  const [{ id, name }] = (await players.json()).players;
  const longName = 'Household listening room '.repeat(12).trim();
  const rename = async (name: string) => {
    const result = await sessionRequest(prefix, `/players/${id}`, 'PATCH', {
      name,
    }, token);
    assertEquals(result.status, 200);
    await result.arrayBuffer();
    await browser.poll(
      `document.querySelector('.playback-bar .player-picker')?.getAttribute('aria-label') === ${
        JSON.stringify(`Playback player: ${name}`)
      }`,
    );
  };
  await rename(longName);
  await capture(browser, `picker-width-${prefix ? 'music' : 'root'}`);
  const layout = await browser.evaluate<
    { track: number; overflow: boolean; contained: boolean }
  >(`(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const label = document.querySelector('.player-picker-name .line-label');
    return {
      track: box('.playback-bar .playback-track').width,
      overflow: label.scrollWidth > label.clientWidth,
      contained: box('.playback-output .queue-toggle').right < box('.playback-bar').right,
    };
  })()`);
  assert(
    layout.track >= 160,
    `the timeline column must retain space: ${JSON.stringify(layout)}`,
  );
  assert(layout.contained && layout.overflow, JSON.stringify(layout));
  await rename(name);
}

async function recordSocket(browser: Browser): Promise<void> {
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.shellEvents = { opened: '', frames: [], closes: [] };
      const NativeSocket = window.WebSocket;
      window.WebSocket = class ObservedSocket extends NativeSocket {
        constructor(url) {
          super(url);
          window.shellEvents.opened = this.url;
          this.addEventListener('message', event => window.shellEvents.frames.push(JSON.parse(event.data)));
          this.addEventListener('close', event => window.shellEvents.closes.push(event.code));
        }
      };`,
  });
}

const ignore = await browserTestsIgnored();
for (const prefix of ['', '/music']) {
  Deno.test({
    name: `WebUI browser: authenticated shell at ${prefix}/`,
    ignore,
  }, async () => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-shell-' });
    const evidence = `p0b-${prefix ? 'music' : 'root'}`;
    using sockets = reservePorts(3);
    const [port, own, ws] = sockets.ports;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let fixtureIngress: BrowserIngress | undefined;
    let browser: Browser | undefined;
    try {
      sockets.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'browser-shell-disposable-secret',
          MELOFON_USER: username,
          MELOFON_PASSWORD: password,
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${prefix}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      assert(!server.setupMode);
      fixtureIngress = await browserIngress(`http://127.0.0.1:${port}`, root);
      const login = await sessionRequest(prefix, '/session', 'POST', {
        username,
        password,
        use: 'bearer',
        deviceName: 'Test controller',
      });
      assertEquals(login.status, 201);
      const { key: token } = await login.json();
      assert(typeof token === 'string');
      const limiter = await sessionRequest(prefix, '/admin/settings', 'PATCH', {
        changes: [
          { key: 'auth.signInFailures', value: 1 },
          { key: 'auth.signInWaitSeconds', value: 3 },
        ],
      }, token);
      assertEquals(limiter.status, 200);
      await limiter.arrayBuffer();
      browser = await chromium();
      await recordSocket(browser);
      await browser.send('Page.navigate', { url: `${origin}${prefix}/` });
      await viewport(browser, 1200, 760);
      await browser.poll(
        `document.querySelector('.sign-in h2')?.textContent === 'Sign in'`,
      );
      assertEquals(await browser.evaluate('isSecureContext'), false);
      await capture(browser, `${evidence}-signin`);
      await fillSignIn(browser, 'wrong-password');
      await browser.poll(
        `document.querySelector('[role=alert]')?.textContent.includes('incorrect')`,
      );
      await capture(browser, `${evidence}-credentials-error`);
      await fillSignIn(browser, password);
      await browser.poll(
        `document.querySelector('.auth-countdown')?.textContent.includes('Try again in')`,
      );
      assertEquals(
        await browser.evaluate(
          `document.querySelector('form button[type=submit]').disabled`,
        ),
        true,
      );
      await capture(browser, `${evidence}-retry`);
      await browser.poll(
        `!document.querySelector('form button[type=submit]').disabled`,
      );
      await fillSignIn(browser, password);
      await browser.poll(
        `document.querySelector('#screen-heading')?.textContent === 'Albums'`,
      );
      await browser.poll(
        `shellEvents.frames.some(f => f.type === 'hello' && f.version === 1 && f.bootId)`,
      );
      assertEquals(
        await browser.evaluate('shellEvents.opened'),
        `ws://melofon.home${prefix}/api/v1/events`,
      );
      await browser.poll(`localStorage.getItem('melofon.theme') === 'system'`);
      await verifyShellGeometry(browser);
      await capture(browser, `${evidence}-shell`);
      await verifyPickerWidth(browser, prefix, token);
      await browser.send('Input.dispatchMouseEvent', {
        ...await point(browser, 'a[href="#/library/artists"]'),
        type: 'mouseMoved',
      });
      await browser.poll(
        `document.querySelector('a[href="#/library/artists"]')?.matches(':hover')`,
      );
      await capture(browser, `${evidence}-hover`);
      await browser.evaluate(
        `document.querySelector('.library-search input').focus()`,
      );
      await key(browser, 'Tab', 'Tab');
      await browser.poll(`document.activeElement?.matches(':focus-visible')`);
      await capture(browser, `${evidence}-focus`);

      const updated = await sessionRequest(prefix, '/me/preferences', 'PATCH', {
        preferences: { theme: 'light' },
      }, token);
      assertEquals(updated.status, 200);
      await updated.arrayBuffer();
      await browser.poll(
        `shellEvents.frames.some(f => f.type === 'changed' && f.events.preferences?.ids.includes('theme'))`,
      );
      await browser.poll(`localStorage.getItem('melofon.theme') === 'light'`);

      await browser.evaluate(
        'window.originalShell = document.querySelector(".app-shell");',
      );
      await click(browser, 'a[href="#/library/artists"]');
      await browser.poll(
        `location.hash === '#/library/artists' && document.title === 'Artists - Melofon'`,
      );
      await click(browser, 'a[href="#/radio"]');
      await browser.poll(
        `location.hash === '#/radio' && document.querySelector('#screen-heading')?.textContent === 'Radio'`,
      );
      await browser.evaluate('history.back()');
      await browser.poll(
        `location.hash === '#/library/artists' && document.querySelector('#screen-heading')?.textContent === 'Artists'`,
      );
      await browser.evaluate('history.forward()');
      await browser.poll(
        `location.hash === '#/radio' && document.querySelector('#screen-heading')?.textContent === 'Radio'`,
      );
      assert(
        await browser.evaluate(
          'originalShell === document.querySelector(".app-shell")',
        ),
      );
      assertEquals(await browser.evaluate('location.pathname'), `${prefix}/`);

      await viewport(browser, 390, 700);
      await browser.poll(
        `getComputedStyle(document.querySelector('.sidebar')).visibility === 'hidden'`,
      );
      await click(browser, '.drawer-toggle');
      await browser.poll(
        `getComputedStyle(document.querySelector('.sidebar')).visibility === 'visible'`,
      );
      await capture(browser, `${evidence}-drawer`);
      await key(browser, 'Escape', 'Escape');
      await browser.poll(
        `document.querySelector('.drawer-toggle').getAttribute('aria-expanded') === 'false'`,
      );
      await capture(browser, `${evidence}-mobile`);

      const revoke = await sessionRequest(
        prefix,
        '/me/sessions',
        'DELETE',
        undefined,
        token,
      );
      assertEquals(revoke.status, 204);
      await browser.poll(
        `shellEvents.closes.includes(4401) && document.querySelector('.sign-in h2')?.textContent === 'Sign in'`,
      );
      assertEquals(
        await browser.evaluate('document.querySelector(".app-shell") === null'),
        true,
      );
      await capture(browser, `${evidence}-revoked`);
      await fillSignIn(browser, password);
      await browser.poll(
        `document.querySelector('#screen-heading')?.textContent === 'Radio'`,
      );
      await viewport(browser, 1200, 760);
      await click(browser, 'a[href="#/settings"]');
      await browser.poll(
        `document.querySelector('.settings-account p')?.textContent === ${
          JSON.stringify(username)
        }`,
      );
      await capture(browser, `${evidence}-settings`);
      await click(browser, '.settings-account button');
      await browser.poll(
        `document.querySelector('.sign-in h2')?.textContent === 'Sign in'`,
      );
      const requestLog = await Deno.readTextFile(`${root}/requests.log`);
      assert(
        requestLog.includes(`DELETE ${prefix}/api/v1/session 204 cookie=1`),
      );
      assertEquals(browser.exceptions, []);
    } finally {
      await cleanupBrowserFixture(
        root,
        fixtureIngress,
        () => browser?.close(),
        () => server?.shutdown(),
      );
    }
  });
}

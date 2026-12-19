import { assert, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { createLogger } from '../src/logging.ts';
import { startServer } from '../src/server.ts';
import {
  browserIngress,
  browserTestsIgnored,
  chromium,
} from './helpers/browser.ts';
import { createTestHttp } from './helpers/http.ts';
import { reservePorts } from './helpers/ports.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';

async function clickCreate(browser: Browser) {
  const point = await browser.evaluate<{ x: number; y: number }>(`(() => {
    const button = document.querySelector('button[type=submit]');
    button.scrollIntoView({ block: 'nearest' });
    const box = button.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  await browser.send('Input.dispatchMouseEvent', {
    ...point,
    type: 'mousePressed',
    button: 'left',
    clickCount: 1,
  });
  await browser.send('Input.dispatchMouseEvent', {
    ...point,
    type: 'mouseReleased',
    button: 'left',
    clickCount: 1,
  });
}

async function capture(browser: Browser, name: string) {
  const dir = Deno.env.get('TMPDIR');
  if (!dir) return;
  const png = await browser.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
  });
  await Deno.writeFile(`${dir}/${name}.png`, decodeBase64(png.data));
}

async function proveShell(browser: Browser, prefix: string) {
  await browser.poll(
    `document.querySelector('#app h1')?.textContent === 'Melofon'
    && document.querySelector('#app img')?.naturalWidth > 0`,
  );
  assertEquals(await browser.evaluate('location.pathname'), `${prefix}/`);
  assertEquals(await browser.evaluate('isSecureContext'), false);
  assertEquals(
    await browser.evaluate(`[
    getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    getComputedStyle(document.body).backgroundColor,
    getComputedStyle(document.querySelector('#app h1')).color,
  ]`),
    ['#166ee0', 'rgb(255, 255, 255)', 'rgb(15, 34, 61)'],
  );
  const assetResponses = await browser.evaluate<[string, number][]>(
    `Promise.all([
    ...Array.from(document.querySelectorAll('script[src], link[rel=stylesheet], link[rel=icon]'),
      node => node.src || node.href),
    document.querySelector('#app img').currentSrc,
  ].map(async function readAsset(url) {
    const response = await fetch(url, { cache: 'no-store' });
    await response.arrayBuffer();
    return [url, response.status];
  }))`,
  );
  assert(assetResponses.length >= 4);
  for (const [url, status] of assetResponses) {
    assert(url.startsWith(`${origin}${prefix}/_ui/assets/`), url);
    assertEquals(status, 200, url);
  }
  assertEquals(browser.exceptions, []);
}

const ignore = await browserTestsIgnored();
for (const prefix of ['', '/music']) {
  Deno.test({
    name: `WebUI browser: setup and restart into Solid at ${prefix}/`,
    ignore,
  }, async () => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-ui-' });
    let browser: Browser | undefined;
    let stopIngress: (() => Promise<void>) | undefined;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    const publicHttp = createTestHttp(origin, { safetyMs: 30_000 });
    let exitCode: number | undefined;
    const stdout: string[] = [];
    const setupLog = createLogger({
      sinks: {
        stdout: (line) => {
          stdout.push(line);
        },
        stderr: (line) => console.error(line),
      },
    });
    const evidence = `ui-${prefix ? 'music' : 'root'}`;
    using sockets = reservePorts(3);
    const [port, own, ws] = sockets.ports;
    const env = {
      MELOFON_DATA: `${root}/data`,
      MELOFON_SECRET: 'browser-ui-disposable-secret',
      MELOFON_USER: '',
      MELOFON_PASSWORD: '',
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_BASE_URL: `${origin}${prefix}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    };
    try {
      const addresses = await Deno.resolveDns('melofon.home', 'A');
      assert(
        addresses.length > 0 && addresses.every((ip) => !ip.startsWith('127.')),
      );
      sockets.release();
      server = await startServer({
        env,
        exit(code) {
          exitCode = code;
        },
        setupLog,
      });
      assert(server.setupMode);
      await setupLog.flush();
      const code = stdout.find((line) => line.includes('event=setup_code '))
        ?.match(/\bcode=([A-Z2-9-]+)/)?.[1];
      assert(code, 'Setup code must have been emitted to the server-only log');
      stopIngress = await browserIngress(`http://127.0.0.1:${port}`, root);
      if (prefix) {
        const redirect = await publicHttp.request(prefix, {
          redirect: 'manual',
        });
        assertEquals(redirect.status, 302);
        assertEquals(redirect.headers.get('location'), `${prefix}/`);
        await redirect.body?.cancel();
      }
      browser = await chromium();
      await browser.send('Page.navigate', { url: `${origin}${prefix}/` });
      await browser.poll(
        `document.querySelector('h1')?.textContent === 'Melofon setup'
        && document.querySelector('fieldset')?.disabled === false`,
      );
      assertEquals(
        await browser.evaluate('location.href'),
        `${origin}${prefix}/setup`,
      );
      assertEquals(await browser.evaluate('isSecureContext'), false);
      await capture(browser, `${evidence}-setup`);
      const inputs = {
        code,
        username: 'browser-admin',
        displayName: 'Browser Admin',
        password: 'browser-setup-password',
        confirm: 'browser-setup-password',
      };
      await browser.evaluate(
        `for (const [name, value] of Object.entries(${
          JSON.stringify(inputs)
        })) {
        document.querySelector('form').elements.namedItem(name).value = value;
      }`,
      );
      await clickCreate(browser);
      await browser.poll(
        `document.getElementById('setup-status')?.textContent.includes('Waiting for Melofon to restart')`,
      );
      await capture(browser, `${evidence}-restarting`);
      await publicHttp.until(
        async function observedPolling() {
          const log = await Deno.readTextFile(`${root}/requests.log`);
          return log.includes(`GET ${prefix}/api/v1/me `) &&
            log.includes(`POST ${prefix}/setup 201 cookie=0`);
        },
        'a successful setup submission and restart polling at the public prefix',
      );
      await publicHttp.until(() => exitCode !== undefined, 'setup shutdown');
      assertEquals(exitCode, 75);
      server = await startServer({
        env,
        exit: (code) => assertEquals(code, 0),
      });
      assert(!server.setupMode);
      await proveShell(browser, prefix);
      const log = await Deno.readTextFile(`${root}/requests.log`);
      for (
        const entry of [
          `GET ${prefix}/ 302 cookie=0`,
          `GET ${prefix}/setup 200 cookie=0`,
          `GET ${prefix}/setup 404 cookie=0`,
          `GET ${prefix}/api/v1/me 401 cookie=0`,
        ]
      ) assert(log.includes(entry), entry);
      await capture(browser, `${evidence}-shell`);
    } finally {
      try {
        await browser?.close();
      } finally {
        try {
          await stopIngress?.();
        } finally {
          await server?.shutdown();
          await Deno.remove(root, { recursive: true });
        }
      }
    }
  });
}

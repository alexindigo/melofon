import { assertEquals } from '@std/assert';
import { startServer } from '../src/server.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { reservePorts } from './helpers/ports.ts';

const q = JSON.stringify;
const origin = 'http://melofon.home';
type Browser = Awaited<ReturnType<typeof chromium>>;

async function write<T>(
  page: Browser,
  mount: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const options = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: q(body ?? {}),
  };
  return await page.evaluate<T>(
    `fetch(${q(mount + '/api/v1' + path)}, ${q(options)})
    .then(async r => {
      const text = await r.text();
      if (!r.ok) throw Error(r.status + ' ' + text);
      return text ? JSON.parse(text) : null;
    })`,
  );
}

async function signIn(page: Browser, mount: string) {
  await page.send('Page.navigate', { url: `${origin}${mount}/#/podcasts` });
  await page.poll('!!document.querySelector(".sign-in")');
  for (
    const [name, text] of [
      ['username', 'press-admin'],
      ['password', 'press-password'],
    ]
  ) {
    await page.click(`.sign-in [name="${name}"]`);
    await page.send('Input.insertText', { text });
  }
  await page.click('.sign-in button[type=submit]');
  await page.poll(
    `document.getElementById('screen-heading')?.textContent === 'Podcasts'`,
  );
}

for (const mount of ['', '/music']) {
  Deno.test({
    name: `WebUI browser ${
      mount || '/'
    }: pressed podcast link retains identity and navigation across external refresh`,
    ignore: await browserTestsIgnored(),
  }, async () => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-podcast-press-' });
    let title = 'Signal One';
    const feed = Deno.serve(
      { hostname: '0.0.0.0', port: 0, onListen() {} },
      () =>
        new Response(
          `<rss version="2.0"><channel><title>${title}</title>
        <description>Pointer identity fixture</description></channel></rss>`,
          { headers: { 'Content-Type': 'application/rss+xml' } },
        ),
    );
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let page: Browser | undefined;
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    try {
      ports.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'podcast-press-fixture-secret',
          MELOFON_USER: 'press-admin',
          MELOFON_PASSWORD: 'press-password',
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${mount}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
      });
      const connection = ingress = browserIngress(
        `http://127.0.0.1:${port}`,
        root,
      );
      await connection.start();
      page = await chromium();
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await signIn(page, mount);
      const { podcast } = await write<{ podcast: { id: string } }>(
        page,
        mount,
        '/podcasts',
        { feedUrl: `${origin}:${feed.addr.port}/feed.xml` },
      );
      const href = `#/podcasts/${podcast.id}`;
      const selector = `ul[aria-label="Podcast channels"] a[href="${href}"]`;
      await page.poll(
        `document.querySelector(${q(selector)})?.textContent.trim() === ${
          q(title)
        }`,
      );
      const before = await page.evaluate<{
        at: { x: number; y: number };
        rect: Record<string, number>;
        ids: string[];
      }>(`(() => {
      const node = window.pressedPodcastLink = document.querySelector(${
        q(selector)
      });
      node.scrollIntoView({block:'nearest'});
      const rect = window.podcastPressRect = node.getBoundingClientRect().toJSON();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      if (!node.contains(document.elementFromPoint(x,y))) throw Error('not hit-testable');
      window.podcastPressEvents = [];
      for (const type of ['pointerdown','pointerup','click']) {
        window.addEventListener(type, event => window.podcastPressEvents.push({
          type, trusted:event.isTrusted, target:event.target.closest('a')?.getAttribute('href') ?? event.target.tagName,
        }), true);
      }
      return {
        at: {x,y}, rect,
        ids: [...document.querySelectorAll('ul[aria-label="Podcast channels"] a')].map(n=>n.getAttribute('href')),
      };
    })()`);
      const { at } = before;
      await page.send('Input.dispatchMouseEvent', {
        ...at,
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await page.poll(
        `window.podcastPressEvents.some(e => e.type === 'pointerdown' && e.trusted && e.target === ${
          q(href)
        })`,
      );
      title = 'Signal Two';
      await write(page, mount, `/podcasts/${podcast.id}/refresh`);
      await page.poll(
        `document.querySelector(${q(selector)})?.textContent.trim() === ${
          q(title)
        }`,
      );
      const geometry = await page.evaluate(`(() => {
      const node = document.querySelector(${q(selector)});
      return {
        sameNode: node === window.pressedPodcastLink,
        connected: window.pressedPodcastLink.isConnected,
        before:window.podcastPressRect, after:node.getBoundingClientRect().toJSON(),
        hit:document.elementFromPoint(${at.x},${at.y})?.closest('a')?.getAttribute('href'),
        ids:[...document.querySelectorAll('ul[aria-label="Podcast channels"] a')].map(n=>n.getAttribute('href')),
      };
    })()`);
      await page.send('Input.dispatchMouseEvent', {
        ...at,
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await page.poll(
        `window.podcastPressEvents.some(e => e.type === 'pointerup' && e.trusted && e.target === ${
          q(href)
        })`,
      );
      assertEquals(
        geometry,
        {
          sameNode: true,
          connected: true,
          before: before.rect,
          after: before.rect,
          hit: href,
          ids: before.ids,
        },
        'refresh must retain the connected pressed link, geometry, hit target and ID order',
      );
      await page.poll(
        `location.hash === ${q(href)} &&
       document.getElementById('screen-heading')?.textContent === ${q(title)} &&
       window.podcastPressEvents.some(e => e.type === 'click' && e.trusted && e.target === ${
          q(href)
        })`,
      );
      assertEquals(
        await page.evaluate(`({
        hash: location.hash,
        heading: document.getElementById('screen-heading')?.textContent,
        events: window.podcastPressEvents,
      })`),
        {
          hash: href,
          heading: title,
          events: ['pointerdown', 'pointerup', 'click'].map((type) => ({
            type,
            trusted: true,
            target: href,
          })),
        },
        'trusted release must click and navigate to the refreshed podcast',
      );
      assertEquals(page.exceptions, []);
    } finally {
      await cleanupBrowserFixture(
        root,
        ingress,
        () => page?.close(),
        () => server?.shutdown(),
        () => feed.shutdown(),
      );
    }
  });
}

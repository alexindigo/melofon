import { assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { scanLibrary } from '../src/scan.ts';
import { wave } from './helpers/concurrent-playback.ts';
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
const picker = '.playback-bar .player-picker';
const local = '.player-picker-panel:popover-open .picker-local button';

async function captureLoadedPicker(
  browser: Awaited<ReturnType<typeof chromium>>,
) {
  const directory = Deno.env.get('VIEWS_REVIEW_SHOTS');
  if (!directory) return;
  await Deno.mkdir(directory, { recursive: true });
  const png = await browser.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
  });
  await Deno.writeFile(
    `${directory}/picker-loaded.png`,
    decodeBase64(png.data),
  );
}

for (
  const testCase of [
    { scenario: 'answer', height: 1200, prefix: '' },
    { scenario: 'players', height: 1200, prefix: '' },
    { scenario: 'answer', height: 500, prefix: '/music' },
    { scenario: 'queue', height: 1200, prefix: '' },
    { scenario: 'speaker', height: 1200, prefix: '/music' },
    {
      scenario: 'speaker',
      height: 1200,
      prefix: '/music',
      inventory: 'before',
      expanded: false,
    },
    {
      scenario: 'speaker',
      height: 1200,
      prefix: '/music',
      inventory: 'after',
      expanded: false,
    },
    {
      scenario: 'speaker',
      height: 1200,
      prefix: '/music',
      inventory: 'before',
      expanded: true,
    },
    {
      scenario: 'speaker',
      height: 1200,
      prefix: '/music',
      inventory: 'after',
      expanded: true,
    },
  ] as const
) {
  const { scenario, height, prefix } = testCase;
  const inventory = 'inventory' in testCase ? testCase.inventory : undefined;
  const expanded = 'expanded' in testCase && testCase.expanded;
  const suffix = inventory
    ? ` [inventory ${inventory} edge press, ${
      expanded ? 'expanded' : 'compact'
    }]`
    : '';
  Deno.test({
    name:
      `WebUI refresh click: pressed ${scenario} survives refresh at ${prefix}/ (${height})${suffix}`,
    ignore: await browserTestsIgnored(),
  }, async () => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-picker-click-' });
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let browser: Awaited<ReturnType<typeof chromium>> | undefined;
    try {
      await Deno.mkdir(`${root}/media`);
      await Deno.writeFile(`${root}/media/track.wav`, wave(44100, 1000));
      let trackId = '';
      let song!: NonNullable<
        Awaited<ReturnType<ReturnType<typeof createLibrary>['getSong']>>
      >;
      ports.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'refresh-click-test-secret',
          MELOFON_USER: 'click-admin',
          MELOFON_PASSWORD: 'click-password',
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}${prefix}`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
        async openStore(...args) {
          const store = await openStore(...args);
          await createLibraries(store).add('Pointer fixture', `${root}/media`);
          await scanLibrary(store);
          song =
            (await createLibrary(store).listSongs({ offset: 0, size: 1 }))[0];
          trackId = song.id;
          if (scenario === 'queue' || scenario === 'speaker') {
            await store.speakers.saveAdopted({
              id: '11',
              name: 'Test room',
              type: 'AirPlay',
              selected: true,
              playerId: 1,
              linked: true,
              volume: 42,
              connectionStrategy: 'melofon',
            });
          }
          return store;
        },
      });
      for (let i = 0; i < 3; i++) {
        await server.players.playback.reportPlaying({
          username: 'click-admin',
          client: `Other player ${i}`,
          trackId,
          streamId: `pointer-${i}`,
          positionMs: 0,
        });
      }
      const kitchen = await server.players.create('Kitchen');
      if (scenario === 'queue' || scenario === 'speaker') {
        await server.players.get(1).queueAdd([song, song]);
      }
      const connection = ingress = browserIngress(
        `http://127.0.0.1:${port}`,
        root,
      );
      await connection.start();
      browser = await chromium();
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width: 1920,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await browser.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
        const original = window.fetch.bind(window);
        window.refreshClickReads = [];
        let inventoryHeld = false;
        let held = false;
        window.fetch = async function(input, init) {
          const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
          const response = await original(input, init);
          const json = response.json.bind(response);
          response.json = async function() {
            const value = await json();
            if (${!!inventory} && !inventoryHeld && path.endsWith('/speakers')) {
              inventoryHeld = true;
              await new Promise(resolve => { window.releaseSpeakerInventory = resolve; });
            }
            window.refreshClickReads.push(path);
            return value;
          };
          if (!held && path.endsWith('/now-playing')) {
            held = true;
            await new Promise(resolve => { window.releasePickerAnswer = resolve; });
          }
          return response;
        };
      })()`,
      });
      await browser.send('Page.navigate', { url: `${origin}${prefix}/` });
      await browser.poll(`!!document.querySelector('.sign-in')`);
      for (
        const [name, value] of [['username', 'click-admin'], [
          'password',
          'click-password',
        ]]
      ) {
        await browser.click(`input[name=${name}]`);
        await browser.send('Input.insertText', { text: value });
      }
      await browser.click('form button[type=submit]');
      await browser.poll(`!!document.querySelector(${q(picker)})`);
      if (scenario === 'answer' || scenario === 'players') {
        await browser.click(picker);
        await browser.poll('!!window.releasePickerAnswer');
      } else {
        await browser.click('.playback-bar .queue-toggle');
        await browser.poll(
          `document.querySelectorAll('.queue-row').length === 2 &&
        !!document.querySelector('.speaker-room .room-link')`,
        );
      }
      if (expanded) {
        await browser.click('button[aria-label="Expand now playing"]');
        await browser.poll(
          `!!document.querySelector('.now-playing-expanded .speaker-room .room-link')`,
        );
      }
      if (inventory) {
        await browser.poll('!!window.releaseSpeakerInventory');
        assertEquals(
          await browser.evaluate(
            `!!document.querySelector('.speaker-room .speaker-level')`,
          ),
          false,
          'the first inventory must still be held',
        );
        if (inventory === 'before') {
          await browser.evaluate('window.releaseSpeakerInventory()');
          await browser.poll(
            `document.querySelector('.speaker-room .speaker-level')?.textContent.trim() === '42'`,
          );
        }
      }
      if (scenario === 'players') {
        await browser.evaluate('window.releasePickerAnswer()');
        await browser.poll(
          `document.querySelectorAll('.player-picker-panel:popover-open .household-track').length === 3`,
        );
        await captureLoadedPicker(browser);
      }
      const choice = scenario === 'answer'
        ? local
        : scenario === 'players'
        ? '.player-picker-panel:popover-open [aria-label="Household players"] button:nth-of-type(2)'
        : scenario === 'queue'
        ? '.queue-row button[aria-label^="Queue actions"]'
        : expanded
        ? '.now-playing-expanded .speaker-room .room-link'
        : '.speaker-room .room-link';
      const readsBefore = await browser.evaluate<number>(
        'window.refreshClickReads.length',
      );
      const at = await browser.evaluate<{ x: number; y: number }>(`(() => {
      const node = window.pressedChoice = document.querySelector(${q(choice)});
      const r = window.beforeChoice = node.getBoundingClientRect();
      const x = r.x+(${!!inventory} ? 2 : r.width/2), y = r.y+r.height/2;
      if (!node.contains(document.elementFromPoint(x,y))) throw Error('choice not hit-testable');
      window.choiceEvents = [];
      for (const type of ['pointerdown','pointerup','click']) {
        window.addEventListener(type, e => window.choiceEvents.push({type,
          trusted: e.isTrusted, pressedChoice: window.pressedChoice.contains(e.target)}), true);
      }
      return {x,y};
    })()`);
      await browser.send('Input.dispatchMouseEvent', {
        ...at,
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await browser.poll(
        'window.choiceEvents.some(e => e.type === "pointerdown")',
      );
      if (inventory === 'after') {
        await browser.evaluate('window.releaseSpeakerInventory()');
        await browser.poll(
          `document.querySelector('.speaker-room .speaker-level')?.textContent.trim() === '42'`,
        );
        const inventoryGeometry = await browser.evaluate<{
          before: Record<string, number>;
          after: Record<string, number>;
        }>(`({
          before: window.beforeChoice.toJSON(),
          after: document.querySelector(${
          q(choice)
        }).getBoundingClientRect().toJSON()
        })`);
        assertEquals(
          inventoryGeometry.after,
          inventoryGeometry.before,
          'inventory cannot move the held link before setLinked',
        );
      }
      if (scenario === 'answer') {
        await browser.evaluate('window.releasePickerAnswer()');
        await browser.poll(
          `document.querySelectorAll('.player-picker-panel:popover-open .household-track').length === 3`,
        );
      } else if (scenario === 'players') {
        await server.players.rename(kitchen.id, 'Kitchen refreshed');
        await browser.poll(
          `document.querySelector(${
            q(choice)
          })?.textContent.includes('Kitchen refreshed')`,
        );
      } else if (scenario === 'queue') {
        await server.players.get(1).setRepeat('all');
        await browser.poll(
          `window.refreshClickReads.slice(${readsBefore}).some(path => path.endsWith('/queue'))`,
        );
        await browser.evaluate(
          'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
        );
      } else {
        await server.players.setLinked(1, '11', false);
        await browser.poll(
          `document.querySelector(${
            q(choice)
          })?.getAttribute('aria-pressed') === 'false'`,
        );
      }
      const geometry = await browser.evaluate<{
        sameNode: boolean;
        connected: boolean;
        before: { x: number; y: number; width: number; height: number };
        after: { x: number; y: number; width: number; height: number };
      }>(`(() => {
      const node = document.querySelector(${
        q(choice)
      }), r = node.getBoundingClientRect();
      return {sameNode: node === window.pressedChoice, connected: window.pressedChoice.isConnected,
        before: {...window.beforeChoice.toJSON()}, after: {...r.toJSON()},
        hit: document.elementFromPoint(${at.x}, ${at.y})?.closest('button')?.textContent.trim()};
    })()`);
      await browser.send('Input.dispatchMouseEvent', {
        ...at,
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await browser.poll(
        'window.choiceEvents.some(e => e.type === "pointerup")',
      );
      if (inventory) {
        assertEquals(
          await browser.evaluate('window.choiceEvents'),
          ['pointerdown', 'pointerup', 'click'].map((type) => ({
            type,
            trusted: true,
            pressedChoice: true,
          })),
          'trusted down/up/click must all target the held link',
        );
      }
      if (scenario === 'answer' || scenario === 'players') {
        const selected = scenario === 'answer'
          ? 'This browser'
          : 'Kitchen refreshed';
        assertEquals(
          await browser.evaluate(
            `document.querySelector(${q(picker)}).textContent.includes(${
              q(selected)
            })`,
          ),
          true,
          'the real press/release must select the intended player after refresh',
        );
      } else if (scenario === 'queue') {
        await browser.poll(
          `!!document.querySelector('.queue-row-menu:popover-open')`,
        );
      } else {
        await browser.poll(
          `document.querySelector(${
            q(choice)
          })?.getAttribute('aria-pressed') === 'true'`,
        );
      }
      assertEquals(geometry.sameNode, true);
      assertEquals(geometry.connected, true);
      assertEquals(
        geometry.after,
        geometry.before,
        'fresh data cannot move or replace the pressed control',
      );
      if (scenario === 'answer' || scenario === 'players') {
        assertEquals(
          await browser.evaluate(`(() => {
          const style = window.pressedChoice.closest('.surface-popover').style;
          return ['blockSize', 'inlineSize', 'overflowX', 'overflowY'].every(key => style[key] === '');
        })()`),
          true,
          'the gesture constraints must not survive the click',
        );
      }
      assertEquals(browser.exceptions, []);
    } finally {
      await browser?.evaluate('window.releasePickerAnswer?.()').catch(() => {});
      await browser?.evaluate('window.releaseSpeakerInventory?.()').catch(
        () => {},
      );
      await cleanupBrowserFixture(
        root,
        ingress,
        () => browser?.close(),
        () => server?.shutdown(),
      );
    }
  });
}

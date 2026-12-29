import { assertEquals } from '@std/assert';
import dgram from 'node:dgram';
import { dnsQuestions } from '../src/mdns.ts';
import { startServer } from '../src/server.ts';
import type {
  PlayerSummary,
  QueuePage,
  SavedQueueSnapshot,
  Song,
} from '../web/src/protocol/types.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { wave } from './helpers/concurrent-playback.ts';
import { startFakeRaop } from './helpers/fake-raop.ts';
import { reservePorts } from './helpers/ports.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';
import { airplayAnswer } from './mdns-builder.ts';

const origin = 'http://melofon.home';
const menu = '.surface-popover:popover-open';
const expanded = '.now-playing-expanded';
const alert = 'The queue changed. Review the updated order.';
const q = JSON.stringify;
const ignore = await browserTestsIgnored();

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

for (const target of ['a speaker', 'This browser'] as const) {
  Deno.test({
    name: `WebUI browser: the queue of ${target} keeps drags and moves`,
    ignore,
  }, async (t) => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-browser-queue-' });
    const local = target === 'This browser';
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let browser: Awaited<ReturnType<typeof chromium>> | undefined;
    let receiver: Awaited<ReturnType<typeof radioReceiver>> | undefined;
    try {
      receiver = await radioReceiver();
      await Deno.mkdir(`${root}/media`);
      const bytes = wave(44100 * 90, 1000);
      for (const name of 'xabcde') {
        await Deno.writeFile(`${root}/media/${name}.wav`, bytes);
      }
      ports.release();
      server = await startServer({
        exit() {},
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'queue-drags-browser-fixture',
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
      const page = browser = await chromium();
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      });
      // Holds the answers about the queue, and the saves of this page before
      // (sends) or after (saves) they reach the server.
      await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const native = window.fetch;
          window.waiting = [];
          window.saves = 0;
          window.letGo = () => {
            window.held = '';
            for (const go of window.waiting.splice(0)) go();
          };
          window.other = native;
          window.fetch = async (input, init) => {
            const path = new URL(input, location.href).pathname;
            if (window.held === 'sends' && init?.method !== 'GET' &&
              /\\/queue(\\/items\\/.+)?$/.test(path)) {
              await new Promise(resolve => window.waiting.push(resolve));
            }
            const response = await native(input, init);
            if (!/\\/queue(\\/items\\/.+)?$/.test(path)) return response;
            const kind = (init?.method ?? 'GET') === 'GET' ? 'reads' : 'saves';
            if (kind === 'saves') window.saves++;
            if (window.held === kind) {
              await new Promise(resolve => window.waiting.push(resolve));
            }
            return response;
          };
        })()`,
      });
      /** Another device does this. */
      const api = function api<T>(
        path: string,
        method = 'GET',
        body?: unknown,
      ) {
        return page.evaluate<T>(
          `window.other('/api/v1' + ${q(path)}, ${
            q({
              method,
              ...(body === undefined ? {} : {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }),
            })
          }).then(async r => {
            const text = await r.text();
            if (!r.ok) throw Error(r.status + ' ' + ${q(path)} + ' ' + text);
            return text ? JSON.parse(text) : null;
          })`,
        );
      };
      await page.send('Page.navigate', { url: `${origin}/` });
      await page.poll(`!!document.querySelector('.sign-in')`);
      for (
        const [name, value] of [
          ['username', 'queue-admin'],
          ['password', 'queue-password'],
        ]
      ) {
        await page.click(`.sign-in [name="${name}"]`);
        await page.send('Input.insertText', { text: value });
      }
      await page.click('.sign-in button[type=submit]');
      await page.poll(
        `!!document.querySelector('.playback-bar .player-picker')`,
      );
      await api('/admin/libraries', 'POST', {
        name: 'Music',
        path: `${root}/media`,
      });
      await page.poll(
        `window.other('/api/v1/songs').then(r => r.json()).then(d => d.songs?.length === 6)`,
      );
      const { songs } = await api<{ songs: Song[] }>('/songs');
      const songId = (name: string) =>
        songs.find((song) => song.fileName === name)!.id;
      const nameOf = (id: string) =>
        songs.find((song) => song.id === id)!.fileName;
      const { players } = await api<{ players: PlayerSummary[] }>('/players');
      const player = `/players/${
        encodeURIComponent(players.find((player) => player.isDefault)!.id)
      }`;
      if (local) {
        await page.click('.playback-bar .player-picker');
        await page.click(`${menu} .picker-local button`);
      } else {
        const { speaker } = await api<{ speaker: { id: string } }>(
          '/speakers',
          'POST',
          {
            protocol: 'airplay',
            address: '127.0.0.1',
            port: receiver.port,
            name: 'Study',
          },
        );
        await api(
          `${player}/speakers/${encodeURIComponent(speaker.id)}`,
          'PUT',
          {},
        );
      }
      const setQueue = async function setQueue(names: string) {
        const ids = [...names].map(songId);
        if (local) {
          await api('/me/queue', 'PUT', { songIds: ids, currentIndex: 0 });
        } else {
          const { version } = await api<QueuePage>(`${player}/queue?view=all`);
          await api(`${player}/queue/items`, 'POST', {
            references: ids.map((id) => ({ kind: 'song', id })),
            clear: true,
            startPlaying: true,
            expectedVersion: version,
          });
        }
      };
      /** Another device moves or removes entries of the same queue. */
      const setOrder = async function setOrder(names: string) {
        if (local) return await setQueue(names);
        const read = () => api<QueuePage>(`${player}/queue?view=all`);
        for (const item of (await read()).items) {
          const name = nameOf((item.reference as { id: string }).id);
          if (!names.includes(name)) {
            await api(
              `${player}/queue/items/${encodeURIComponent(item.entryId)}`,
              'DELETE',
            );
          }
        }
        for (const [position, name] of [...names].entries()) {
          const { items, version } = await read();
          const from = items.findIndex((item) =>
            nameOf((item.reference as { id: string }).id) === name
          );
          if (from !== position) {
            await api(
              `${player}/queue/items/${
                encodeURIComponent(items[from].entryId)
              }`,
              'PATCH',
              { position, expectedVersion: version },
            );
          }
        }
      };
      /** What comes after the current song, as the server has it. */
      const stored = async function stored() {
        if (local) {
          const { queue } = await api<SavedQueueSnapshot>('/me/queue');
          return queue!.songIds.slice(queue!.currentIndex + 1).map(nameOf).join(
            '',
          );
        }
        const all = await api<QueuePage>(`${player}/queue?view=all`);
        const at = all.items.findIndex((item) =>
          item.entryId === all.currentEntryId
        );
        return all.items.slice(at + 1).map((item) =>
          'id' in item.reference ? nameOf(item.reference.id) : '?'
        ).join('');
      };
      const rows = `[...document.querySelectorAll('${expanded} .queue-row')]`;
      const shown = `${rows}.map(row =>
        row.querySelector('.line-label').textContent.trim()[1]).join('')`;
      const shows = (order: string) => page.poll(`${shown} === ${q(order)}`);
      const notice = `document.querySelector(
        '${expanded} .playback-queue [role=status]')?.textContent.trim() ?? null`;
      const toast =
        `document.querySelector('.toast-host')?.textContent.trim() || null`;
      const row = (name: string, part = '') =>
        `${rows}.find(row => row.querySelector('.line-label')
          .textContent.trim()[1] === ${q(name)})${
          part && `?.querySelector(${q(part)})`
        }`;
      const middle = (name: string, part = '') =>
        page.evaluate<{ x: number; y: number }>(`(() => {
          const box = ${row(name, part)}.getBoundingClientRect();
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        })()`);
      const hold = (kind: string) => page.evaluate(`window.held = ${q(kind)}`);
      const isHeld = () => page.poll('window.waiting.length > 0');
      const letGo = () => page.evaluate('window.letGo()');
      /** The page reads a queue again in which nothing has changed. */
      let volume = 20;
      const startRead = async function startRead() {
        await hold('reads');
        if (local) {
          const { queue } = await api<SavedQueueSnapshot>('/me/queue');
          await api('/me/queue', 'PUT', {
            songIds: queue!.songIds,
            currentIndex: queue!.currentIndex,
          });
        } else await api(`${player}/volume`, 'PUT', { volume: ++volume });
        await isHeld();
      };
      const finishRead = async function finishRead() {
        await letGo();
        await page.evaluate(
          'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
        );
      };
      /** The current song is over, and the queue moves on by itself. */
      const songEnds = async function songEnds(next: string) {
        await endSong();
        await shows(next);
      };
      const endSong = async function endSong() {
        if (local) {
          const audio = `document.querySelector('audio')`;
          await page.evaluate(
            `${audio}.currentTime = ${audio}.duration - 0.2`,
          );
        } else await api(`${player}/seek`, 'POST', { positionMs: 89_500 });
      };
      const play = async function play() {
        if (!local) return;
        await page.evaluate(
          `document.querySelector('${expanded} button[aria-label="Play"]').click()`,
        );
        await page.poll(`document.querySelector('audio').currentTime > 0`);
      };
      const begin = async function begin() {
        await letGo();
        await setQueue('xedcba');
        await shows('edcba');
        await setQueue('xabcde');
        await shows('abcde');
        await page.evaluate(`window.saves = 0;
          document.querySelector('button[aria-label="Dismiss notice"]')?.click()`);
      };
      const ends = async function ends(
        order: string,
        message: string | null = null,
      ) {
        try {
          await shows(order);
          await page.poll('!window.waiting.length');
        } catch { /* The comparison below tells more. */ }
        assertEquals({
          shown: await page.evaluate(shown),
          stored: await stored(),
          message: await page.evaluate(notice),
          toast: await page.evaluate(toast),
        }, { shown: order, stored: order, message, toast: null });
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
      const focus = (name: string) =>
        page.evaluate(`${row(name, '.queue-grip')}.focus()`);
      const mouse = (
        type: string,
        point: { x: number; y: number },
        buttons = 1,
      ) =>
        page.send('Input.dispatchMouseEvent', {
          ...point,
          type,
          button: 'left',
          buttons,
          clickCount: 1,
        });
      const drag = async function drag(from: string, to: string, during: {
        press?(): Promise<void>;
        moving?(): Promise<void>;
        release?(): Promise<void>;
      } = {}) {
        const start = await middle(from, '.queue-grip');
        await mouse('mousePressed', start);
        await page.poll(`${row(from)}?.classList.contains('is-dragging')`);
        await during.press?.();
        await mouse('mouseMoved', await middle(to));
        await during.moving?.();
        let end = start;
        if (await page.evaluate(`!!${row(to)}`)) end = await middle(to);
        await mouse('mouseMoved', { ...end, x: end.x + 3 });
        await during.release?.();
        await mouse('mouseReleased', { ...end, x: end.x + 3 }, 0);
      };
      const remove = async function remove(name: string) {
        await page.evaluate(
          `${row(name, 'button[aria-label^="Queue actions"]')}.click()`,
        );
        await page.poll(`!!document.querySelector(${q(menu)})`);
        await page.evaluate(
          `[...document.querySelectorAll(${
            q(`${menu} button`)
          })].find(b => b.textContent.trim() === 'Remove from queue').click()`,
        );
      };

      await setQueue('xabcde');
      await page.click('.playback-bar [aria-label="Now playing and queue"]');
      await page.click('button[aria-label="Expand now playing"]');
      await shows('abcde');

      const scenes: Record<string, () => Promise<void>> = {
        'A nothing else happens': () => drag('a', 'c'),
        async 'B a read ends before the first move'() {
          await startRead();
          await drag('a', 'c', { press: finishRead });
        },
        async 'C a read ends during the drag'() {
          await startRead();
          await drag('a', 'c', { moving: finishRead });
        },
        async 'D a read ends after the drop'() {
          await startRead();
          await drag('a', 'c');
          await finishRead();
        },
        'E the queue is read again during the drag': () =>
          drag('a', 'c', {
            async moving() {
              await startRead();
              await finishRead();
            },
          }),
        async 'F a read is under way at the drop'() {
          await drag('a', 'c', { release: startRead });
          await finishRead();
        },
      };
      for (const [name, scene] of Object.entries(scenes)) {
        await t.step(name, async () => {
          await begin();
          await scene();
          await ends('bcade');
        });
      }
      await t.step('a drag during an own save', async () => {
        await begin();
        await hold('saves');
        await focus('e');
        await key('ArrowUp');
        await isHeld();
        assertEquals(
          await page.evaluate(
            `${
              row('a', '.queue-grip')
            }.getAttribute('aria-disabled') === 'true'`,
          ),
          false,
          'the handles do not blink',
        );
        await drag('a', 'c');
        await letGo();
        await ends('bcaed');
      });
      await t.step('an own save ends during the drag', async () => {
        await begin();
        await hold('saves');
        await focus('b');
        await key('ArrowUp');
        await isHeld();
        // The speaker's queue is read as soon as the server has it.
        if (!local) await shows('bacde');
        await drag('a', 'd', {
          async moving() {
            await letGo();
            await shows('bacde');
          },
        });
        await ends('bcdae');
      });
      for (const during of ['a save', 'nothing']) {
        await t.step(`three quick steps during ${during}`, async () => {
          await begin();
          if (during === 'a save') await hold('saves');
          await focus('a');
          for (let i = 0; i < 3; i++) await key('ArrowDown');
          if (during === 'a save') {
            await isHeld();
            await letGo();
          }
          await ends('bcdae');
          await page.poll(
            `document.activeElement === ${row('a', '.queue-grip')}`,
          );
        });
      }
      await t.step(
        'the focus stays away if the person left the handle',
        async () => {
          await begin();
          await hold('saves');
          await focus('e');
          await key('ArrowUp');
          await isHeld();
          if (!local) await shows('abced');
          await page.evaluate(`(() => {
          const other = document.querySelector(
            'button[aria-label="Collapse now playing"]');
          other.focus();
          if (document.activeElement !== other) throw Error('No focus');
          other.blur();
        })()`);
          await letGo();
          await ends('abced');
          assertEquals(
            await page.evaluate(`new Promise(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() =>
              resolve(document.activeElement === document.body))))`),
            true,
          );
        },
      );
      await t.step('two removals during a save', async () => {
        await begin();
        await hold('saves');
        await remove('a');
        await isHeld();
        await remove('c');
        await letGo();
        await ends('bde');
      });
      await t.step('the song ends during the drag', async () => {
        await begin();
        await play();
        await drag('b', 'd', { moving: () => songEnds('bcde') });
        await ends('cdbe');
      });
      await t.step('the song ends just before the drop', async () => {
        await begin();
        await play();
        // The rows move up under the pointer, "d" stays marked.
        await drag('b', 'd', { release: () => songEnds('bcde') });
        await ends('cdbe');
      });
      await t.step('the dragged entry starts to play', async () => {
        await begin();
        await play();
        await drag('a', 'c', { moving: () => songEnds('bcde') });
        await ends('bcde', alert);
      });
      await t.step('the song ends during an own save', async () => {
        await begin();
        await play();
        await hold('saves');
        await focus('e');
        await key('ArrowUp');
        await isHeld();
        await key('ArrowUp');
        // This browser saves first, and then goes on.
        await endSong();
        if (!local) await shows('bced');
        await letGo();
        await ends('becd');
      });
      await t.step('somebody else moves other entries', async () => {
        await begin();
        await drag('a', 'c', {
          async moving() {
            await setOrder('xaebcd');
            await shows('aebcd');
          },
        });
        // The server knows only song IDs of this one: every row is a new one.
        await (local ? ends('aebcd', alert) : ends('ebcad'));
      });
      await t.step('somebody else removes the neighbor', async () => {
        await begin();
        await drag('a', 'c', {
          async release() {
            await setOrder('xabde');
            await shows('abde');
          },
        });
        await ends('abde', alert);
      });
      // The server has another order by the time of the drop, and the page
      // still shows the old one. The old position of "d" is that of "e" now.
      await t.step('a drop never uses an old position', async () => {
        await begin();
        await hold('reads');
        await drag('b', 'd', {
          async release() {
            await setOrder('xbcde');
            await isHeld();
          },
        });
        assertEquals(await page.evaluate(shown), 'abcde');
        await letGo();
        await ends('cdbe');
      });
      await t.step('a move is refused if somebody else was first', async () => {
        await begin();
        await hold('sends');
        await drag('b', 'd');
        await isHeld();
        await setOrder('xbcde');
        await page.evaluate('window.saves = 0');
        await letGo();
        await ends('bcde', alert);
        assertEquals(await page.evaluate('window.saves'), 1);
      });
      if (!local) {
        await t.step('a move is tried again if the queue went on', async () => {
          await begin();
          await hold('sends');
          await drag('b', 'd');
          await isHeld();
          await songEnds('bcde');
          await letGo();
          await ends('cdbe');
          assertEquals(await page.evaluate('window.saves'), 2);
        });
      }
      assertEquals(page.exceptions, []);
    } finally {
      await cleanupBrowserFixture(
        root,
        ingress,
        () => browser?.close(),
        () => server?.shutdown(),
        () => Promise.resolve(receiver?.close()),
      );
    }
  });
}

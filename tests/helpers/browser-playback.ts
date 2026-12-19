import { assert, assertEquals } from '@std/assert';
import type {
  PlayerDetails,
  PlayerSummary,
} from '../../web/src/protocol/types.ts';
import type { chromium } from './browser.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;

const q = JSON.stringify;
const footer = '.playback-bar';
const seek = `${footer} [aria-label="Track progress"]`;
const volume = `${footer} [aria-label="Master volume"]`;
const picker = `${footer} .player-picker`;
const queue = `${footer} .queue-toggle`;
const shuffle = `${footer} button[aria-label="Shuffle"]`;
const compact = '#now-playing';
const panel = '.player-picker-panel:popover-open';

interface Fixture {
  browser: Browser;
  base: string;
  active: PlayerSummary;
  other: PlayerDetails;
  track: string;
  click(selector: string): Promise<void>;
  text(selector: string, wanted: string): Promise<void>;
  resize(width: number, height: number): Promise<void>;
  escape(): Promise<void>;
  readPlayer(): Promise<PlayerDetails>;
  capture(name: string): Promise<void>;
}

async function intercept(f: Fixture) {
  const detail = `${f.base}/players/${encodeURIComponent(f.active.id)}`;
  const other = `${f.base}/players/${encodeURIComponent(f.other.id)}`;
  await f.browser.evaluate(`(() => {
    const original = window.fetch;
    const calls = [];
    const held = {};
    const release = {};
    const playbackProbe = window.playbackProbe = {
      calls, held, release, holdVolume: true, holdOther: false,
    };
    window.fetch = async (input, init) => {
      const path = new URL(input, location.href).pathname;
      const method = init?.method ?? 'GET';
      let gate;
      if (method !== 'GET' && path.startsWith(${q(detail)})) {
        calls.push({path, method, body: init?.body ? JSON.parse(init.body) : null});
      }
      if (method === 'PUT' && path === ${
    q(`${detail}/volume`)
  } && playbackProbe.holdVolume) {
        playbackProbe.holdVolume = false;
        gate = 'volume';
      }
      if (method === 'GET' && path === ${q(other)} && playbackProbe.holdOther) {
        playbackProbe.holdOther = false;
        gate = 'other';
      }
      const response = await original(input, init);
      if (gate) {
        held[gate] = response.status;
        await new Promise(resolve => release[gate] = resolve);
        held[gate] = 0;
      }
      return response;
    };
    playbackProbe.restore = () => { window.fetch = original; };
  })() && true`);
  return detail;
}

async function sendPointer(
  browser: Browser,
  selector: string,
  fraction: number,
  type: 'mousePressed' | 'mouseMoved' | 'mouseReleased',
) {
  const xy = await browser.evaluate<{ x: number; y: number }>(`(() => {
    const r = document.querySelector(${
    q(`${selector} .range-rail`)
  }).getBoundingClientRect();
    return {x: r.left + r.width * ${fraction}, y: r.y + r.height / 2};
  })()`);
  await browser.send('Input.dispatchMouseEvent', {
    ...xy,
    type,
    button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1,
    clickCount: 1,
  });
}

export async function probeRange(browser: Browser, selector: string) {
  const geometry = await browser.evaluate<{
    delta: number;
    horizontalError: number;
    width: number;
  }[]>(`[...document.querySelectorAll(${q(selector)})].map(control => {
    const r = name => control.querySelector(name).getBoundingClientRect();
    const track = r('.range-track'), fill = r('.range-fill'), thumb = r('.range-thumb');
    const center = rect => rect.top + rect.height / 2;
    return {
      delta: Math.max(Math.abs(center(track) - center(thumb)), Math.abs(center(track) - center(fill))),
      horizontalError: Math.abs(fill.right - (thumb.left + thumb.width / 2)),
      width: track.width,
    };
  })`);
  assert(geometry.length > 0, `No ranges at ${selector}`);
  assert(
    geometry.every((r) =>
      r.width > 0 && r.delta <= 1 && r.horizontalError <= 1
    ),
    `${selector}: ${q(geometry)}`,
  );
}

function field(selector: string, name: string) {
  return `document.querySelector(${q(selector)})?.getAttribute(${q(name)})`;
}

function calls(path: string, method: string) {
  return `window.playbackProbe.calls.filter(c => c.path === ${
    q(path)
  } && c.method === ${q(method)}).map(c => c.body)`;
}

async function verifyModes(f: Fixture, path: string) {
  await f.click(`${shuffle}[aria-pressed="false"]:enabled`);
  await f.browser.poll(`${field(shuffle, 'aria-pressed')} === 'true'`);
  await f.click(`${shuffle}[aria-pressed="true"]:enabled`);
  await f.browser.poll(`${field(shuffle, 'aria-pressed')} === 'false'`);
  let before = 'off';
  for (const repeat of ['all', 'single', 'off']) {
    await f.click(`${footer} button[aria-label="Repeat: ${before}"]:enabled`);
    await f.browser.poll(
      `!!document.querySelector(${
        q(`${footer} button[aria-label="Repeat: ${repeat}"]:enabled`)
      })`,
    );
    before = repeat;
  }
  assertEquals(await f.browser.evaluate(calls(path, 'PATCH')), [
    { isShuffleEnabled: true },
    { isShuffleEnabled: false },
    { repeat: 'all' },
    { repeat: 'single' },
    { repeat: 'off' },
  ]);
}

async function verifySeekAndVolume(f: Fixture, path: string) {
  const { browser } = f;
  const max = Number(await browser.evaluate(field(seek, 'aria-valuemax')));
  assert(max > 0, 'Catalog track has a seekable duration');
  const seekCalls = calls(`${path}/seek`, 'POST');
  await sendPointer(browser, seek, 0.25, 'mousePressed');
  await sendPointer(browser, seek, 0.75, 'mouseMoved');
  const preview = `Number(${field(seek, 'aria-valuenow')})`;
  await browser.poll(`Math.abs(${preview} / ${max} - 0.75) < 0.02`);
  await probeRange(browser, seek);
  const positionMs = await browser.evaluate<number>(preview);
  assertEquals(await browser.evaluate(seekCalls), []);
  await sendPointer(browser, seek, 0.75, 'mouseReleased');
  await browser.poll(`${seekCalls}.length === 1`);
  assertEquals(await browser.evaluate(seekCalls), [{ positionMs }]);
  await browser.poll(
    `fetch(${
      q(path)
    }).then(r => r.json()).then(r => Math.abs(r.player.positionMs - ${positionMs}) < 100)`,
  );

  const putCalls = calls(`${path}/volume`, 'PUT');
  const first = (await f.readPlayer()).volume > 50 ? 0.18 : 0.82;
  await sendPointer(browser, volume, first, 'mousePressed');
  await browser.poll('window.playbackProbe.held.volume === 200');
  await sendPointer(browser, volume, 0.55, 'mouseMoved');
  await sendPointer(browser, volume, 1, 'mouseMoved');
  await browser.poll(`${field(volume, 'aria-valuenow')} === '100'`);
  await probeRange(browser, volume);
  await sendPointer(browser, volume, 0, 'mouseMoved');
  await browser.poll(`${field(volume, 'aria-valuenow')} === '0'`);
  await probeRange(browser, volume);
  await sendPointer(browser, volume, 0.31, 'mouseMoved');
  await browser.poll(`${field(volume, 'aria-valuenow')} === '31'`);
  await sendPointer(browser, volume, 0.31, 'mouseReleased');
  assertEquals(await browser.evaluate(putCalls), [{
    volume: Math.round(100 * first),
  }]);
  await browser.evaluate('window.playbackProbe.release.volume()');
  await browser.poll(
    `fetch(${q(path)}).then(r => r.json()).then(r => r.player.volume === 31)`,
  );
  await browser.poll(`${field(volume, 'aria-valuenow')} === '31'`);
  assertEquals(await browser.evaluate(putCalls), [
    { volume: Math.round(100 * first) },
    { volume: 31 },
  ]);
}

async function choosePlayer(f: Fixture, name: string) {
  const option = await f.browser.evaluate<number>(
    `Array.from(document.querySelectorAll(${
      q(`${panel} .menu-action`)
    })).findIndex(el => el.textContent.trim() === ${q(name)}) + 1`,
  );
  assert(option > 0, `Missing player ${name}`);
  await f.click(`${panel} .menu-action:nth-of-type(${option})`);
  await f.text(`${picker} .player-picker-labels`, name);
}

async function verifyPicker(f: Fixture) {
  const { browser } = f;
  await f.click(picker);
  await f.text(panel, f.other.name);
  await f.text(`${panel} .household-playing`, f.track);
  await browser.evaluate('window.playbackProbe.holdOther = true');
  await choosePlayer(f, f.other.name);
  await browser.poll('window.playbackProbe.held.other === 200');
  await f.click(picker);
  await choosePlayer(f, f.active.name);
  await f.text(`${footer} .playback-title`, f.track);
  await browser.evaluate('window.playbackProbe.release.other()');
  await browser.poll('window.playbackProbe.held.other === 0');
  // Give the released reply and subsequent reactive work a rendering turn.
  await browser.evaluate(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
  );
  assertEquals(
    await browser.evaluate(
      `document.querySelector(${
        q(`${footer} .playback-title`)
      }).textContent.trim()`,
    ),
    f.track,
  );
  await f.click(picker);
  await choosePlayer(f, f.other.name);
  await f.text(`${picker} .player-speaker-count`, '0 speakers');
  await f.text(`${footer} .playback-title`, 'Nothing playing');
  assertEquals(
    await browser.evaluate(
      `!!document.querySelector(${q(`${footer} .timeline-live`)})`,
    ),
    false,
  );
  await f.click(picker);
  await choosePlayer(f, f.active.name);
  await f.text(`${picker} .player-speaker-count`, '1 speaker');
  await f.text(`${footer} .playback-title`, f.track);
}

async function verifyLayout(f: Fixture) {
  const { browser } = f;
  for (const width of [1920, 500, 320]) {
    await f.resize(width, width === 1920 ? 1200 : 760);
    const labels = `${picker} .line-label`;
    assert(
      await browser.evaluate(`(() => {
      const labels = [...document.querySelectorAll(${q(labels)})];
      return labels.length === 2 && labels.every(label => {
        const r = label.getBoundingClientRect(), s = getComputedStyle(label);
        return s.whiteSpace === 'nowrap' && r.width > 1 && r.right <= innerWidth && r.bottom <= innerHeight;
      });
    })()`),
      `Picker labels missing or wrapping at ${width}px`,
    );
    await f.click(queue);
    assert(
      await browser.evaluate(`(() => {
      const box = document.querySelector(${q(compact)}).getBoundingClientRect();
      const button = document.querySelector(${
        q(queue)
      }).getBoundingClientRect();
      return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= button.top;
    })()`),
      `Compact is not within ${width}px viewport above the queue button`,
    );
    await f.click(`${shuffle}[aria-pressed="false"]:enabled`);
    await browser.poll(`${field(shuffle, 'aria-pressed')} === 'true'`);
    await f.click(`${shuffle}[aria-pressed="true"]:enabled`);
    await browser.poll(`${field(shuffle, 'aria-pressed')} === 'false'`);
    await f.escape();
    await browser.poll(
      `!document.querySelector(${
        q(compact)
      }) && document.activeElement.matches(${q(queue)})`,
    );
    if (width !== 500) await f.capture(`playback-${width}`);
  }
  await f.resize(1920, 1200);
}

export async function verifyPlaybackBar(f: Fixture) {
  const path = await intercept(f);
  try {
    await verifyModes(f, path);
    await verifySeekAndVolume(f, path);
    await verifyPicker(f);
    await verifyLayout(f);
  } finally {
    await f.browser.evaluate('window.playbackProbe.restore()');
  }
}

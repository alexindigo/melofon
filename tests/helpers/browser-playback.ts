import { assert, assertEquals } from '@std/assert';
import type {
  PlayerDetails,
  PlayerSummary,
  QueuePage,
  Speaker,
} from '../../web/src/protocol/types.ts';
import type { chromium } from './browser.ts';
import { browserHold } from './browser-wait.ts';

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
  tab(reverse?: boolean): Promise<void>;
  arrow(name: 'ArrowUp' | 'ArrowDown'): Promise<void>;
  readPlayer(): Promise<PlayerDetails>;
  request<T = void>(path: string, method?: string, body?: unknown): Promise<T>;
  capture(name: string): Promise<void>;
}

type CompactFixture = Fixture & {
  room: string;
  artworkGrid: string;
};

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
        await (${browserHold})('release of playback ' + gate + ' response',
          new Promise(resolve => release[gate] = resolve));
        held[gate] = 0;
      }
      return response;
    };
    playbackProbe.restore = () => {
      for (const resume of Object.values(release)) resume();
      window.fetch = original;
    };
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
  // Rewind before the track's last quarter can run out under later checks.
  await f.request(`/players/${encodeURIComponent(f.active.id)}/seek`, 'POST', {
    positionMs: 0,
  });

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

async function verifyMasterZero(f: Fixture, path: string) {
  const { browser } = f;
  const player = `/players/${encodeURIComponent(f.active.id)}`;
  const room = (await f.readPlayer()).speakers[0];
  assert(room?.isLinked, 'Expected a linked speaker in the playback fixture');
  const speaker = `/speakers/${encodeURIComponent(room.id)}`;
  const putCalls = calls(`${path}/volume`, 'PUT');
  const zero = `${field(volume, 'aria-valuenow')} === '0'`;
  const readSpeaker = async () =>
    (await f.request<{ speaker: Speaker }>(speaker)).speaker.volume;
  const setSpeaker = () =>
    f.request(`${speaker}/volume`, 'PUT', { volume: 70 });
  const speakerAt = (level: number) =>
    browser.poll(`fetch(${q(f.base + speaker)}).then(r => r.json())
      .then(r => r.speaker.volume === ${level})`);

  await f.request(`${player}/volume`, 'PUT', { volume: 0 });
  await setSpeaker();
  await browser.poll(zero);
  const prior = (await browser.evaluate<unknown[]>(putCalls)).length;
  await sendPointer(browser, volume, 0, 'mousePressed');
  assertEquals((await browser.evaluate<unknown[]>(putCalls)).length, prior);
  assertEquals(await readSpeaker(), 70);
  await sendPointer(browser, volume, 0.1, 'mouseMoved');
  await sendPointer(browser, volume, 0.1, 'mouseReleased');
  await speakerAt(80);
  assertEquals(await browser.evaluate(`${putCalls}.slice(${prior})`), [
    { volume: 10 },
  ]);

  await sendPointer(browser, volume, 0.1, 'mousePressed');
  await sendPointer(browser, volume, 0, 'mouseMoved');
  await sendPointer(browser, volume, 0, 'mouseReleased');
  await speakerAt(0);
  await setSpeaker();
  await sendPointer(browser, volume, 0, 'mousePressed');
  assertEquals(await readSpeaker(), 70);
  await sendPointer(browser, volume, 0, 'mouseReleased');
  await speakerAt(0);
  await setSpeaker();
  await f.arrow('ArrowDown');
  await speakerAt(0);
  assertEquals(await browser.evaluate(`${putCalls}.slice(${prior})`), [
    { volume: 10 },
    { volume: 0 },
    { volume: 0 },
    { volume: 0 },
  ]);
  // Restore the starting level of the following playback checks.
  await f.request(`${player}/volume`, 'PUT', { volume: 31 });
  await browser.poll(`${field(volume, 'aria-valuenow')} === '31'`);
}

async function choosePlayer(f: Fixture, name: string) {
  await f.browser.click(`${panel} .menu-action`, name);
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
    await verifyMasterZero(f, path);
    await verifyPicker(f);
    await verifyLayout(f);
  } finally {
    await f.browser.evaluate('window.playbackProbe.restore()');
  }
}

async function verifyQueueCopy(f: CompactFixture, sourcePath: string) {
  const { browser } = f;
  const targetPath = `/players/${encodeURIComponent(f.other.id)}/queue`;
  const readTarget = () => f.request<QueuePage>(`${targetPath}?view=all`);
  const opener = '.playback-queue button[aria-label="Queue actions"]';
  const copyPanel = '.queue-copy-menu:popover-open';
  const select = `${copyPanel} select`;
  const add = `${copyPanel} .menu-action:first-of-type:enabled`;
  const startReplace = `${copyPanel} .menu-action:nth-of-type(3):enabled`;
  const replace = `${copyPanel} .menu-action:nth-of-type(1):enabled`;
  const back = `${copyPanel} .menu-action:nth-of-type(2):enabled`;
  const source = (await f.request<QueuePage>(`${sourcePath}?view=all`)).items;
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const target = ${q(`${f.base}${targetPath}`)};
    const source = ${q(`${f.base}${sourcePath}`)};
    const calls = window.copyCalls = [];
    const gate = window.copyGate = { hold: true, fail: false, release: null };
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      const mode = url.pathname === target && url.searchParams.get('limit') === '1'
        ? 'read' : url.pathname.startsWith(source + '/copy/')
        ? url.pathname.split('/').at(-1) : null;
      const response = mode === 'add' && gate.fail
        ? Response.json({code: 'copy_failed', message: 'Copy could not finish.'}, {status: 503})
        : await original(input, init);
      if (mode) calls.push({mode, status: response.status,
        body: mode === 'read' ? (await response.clone().json()).version : JSON.parse(init.body)});
      if (mode === 'add' && gate.hold) {
        await (${browserHold})('release of queue copy response',
          new Promise(resolve => { gate.release = resolve; }));
        gate.release = null;
      }
      return response;
    };
    window.restoreCopy = () => { gate.release?.(); window.fetch = original; };
    return true;
  })()`);
  async function open(): Promise<void> {
    await f.click(opener);
    await browser.poll(`!!document.querySelector(${q(select)})`);
    assertEquals(
      await browser.evaluate(
        `[...document.querySelector(${q(select)}).options].map(o => o.value)`,
      ),
      ['', f.other.id],
    );
    await browser.evaluate(`(() => {
      const select = document.querySelector(${q(select)});
      select.value = ${q(f.other.id)};
      select.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
  }
  try {
    await open();
    await f.click(add);
    await browser.poll('!!window.copyGate.release');
    await f.escape();
    await browser.poll(`!document.querySelector(${q(copyPanel)})`);
    await open();
    await browser.evaluate('window.copyGate.release()');
    await f.text('.toast-host', `Queue copied to ${f.other.name}.`);
    await browser.poll(`!!document.querySelector(${q(add)})`);
    assertEquals(
      await browser.evaluate(`document.querySelector(${q(select)}).value`),
      f.other.id,
    );
    await browser.evaluate('window.copyGate.fail = true');
    await f.click(add);
    await browser.poll('!!window.copyGate.release');
    await f.escape();
    await browser.poll(`!document.querySelector(${q(copyPanel)})`);
    await browser.evaluate('window.copyGate.release()');
    await f.text('.toast-host', 'Copy could not finish.');
    const references = source.map((item) => item.reference);
    const initial = await readTarget();
    assertEquals(initial.items.map((item) => item.reference), references);
    await open();
    await f.click(startReplace);
    await f.text(copyPanel, `This replaces the queue on ${f.other.name}.`);
    await browser.poll(`document.activeElement.matches(${q(back)})`);
    await f.request(`${targetPath}/items`, 'POST', {
      references: [references[0]],
      where: 'end',
    });
    const changed = await readTarget();
    assert(changed.version > initial.version);
    await f.click(replace);
    await f.text(copyPanel, 'The destination queue changed.');
    await browser.poll(`document.activeElement.matches(${q(startReplace)})`);
    assertEquals(await readTarget(), changed);
    await f.click(startReplace);
    await f.text(copyPanel, `This replaces the queue on ${f.other.name}.`);
    await f.click(replace);
    await browser.poll(`!document.querySelector(${q(copyPanel)})`);
    assertEquals(
      (await readTarget()).items.map((item) => item.reference),
      references,
    );
    assertEquals(await browser.evaluate('window.copyCalls'), [
      {
        mode: 'add',
        status: 204,
        body: { targetPlayerId: f.other.id, where: 'end' },
      },
      {
        mode: 'add',
        status: 503,
        body: { targetPlayerId: f.other.id, where: 'end' },
      },
      { mode: 'read', status: 200, body: initial.version },
      {
        mode: 'replace',
        status: 409,
        body: { targetPlayerId: f.other.id, expectedVersion: initial.version },
      },
      { mode: 'read', status: 200, body: changed.version },
      {
        mode: 'replace',
        status: 204,
        body: { targetPlayerId: f.other.id, expectedVersion: changed.version },
      },
    ]);
  } finally {
    await browser.evaluate('window.restoreCopy()');
  }
}

async function verifyMountedCoverRefresh(f: CompactFixture) {
  const { browser } = f;
  const current = (await f.readPlayer()).current;
  assert(current?.kind === 'song');
  const songs = `${f.base}/songs`;
  const detail = `${f.base}/players/${encodeURIComponent(f.active.id)}`;
  const id = current.song.id;
  const image =
    `${compact} .now-playing-track .playback-artwork .artwork-cover`;
  await browser.poll(`document.querySelector(${q(image)})?.naturalWidth > 0`);
  const invalidate =
    `window.librarySocket.dispatchEvent(new MessageEvent('message', {
    data: ${
      q(q({
        type: 'changed',
        events: { libraries: { ids: '*', aspects: ['catalog'] } },
      }))
    }
  }))`;
  const invalidatePersonal =
    `window.librarySocket.dispatchEvent(new MessageEvent('message', {
    data: ${
      q(q({
        type: 'changed',
        events: { personal: { ids: [id], aspects: [] } },
      }))
    }
  }))`;
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const slot = document.querySelector(${
    q(image)
  }).closest('.playback-artwork');
    const probe = window.coverProbe = { slot, restore: () => { window.fetch = original; } };
    window.fetch = async (url, init) => {
      const target = new URL(url, location.href);
      // Force only the probed song down the fallback path. Other rows keep
      // their real artwork, and the batch response still uses the real catalog.
      if (target.pathname === ${
    q(detail)
  } && (init?.method ?? 'GET') === 'GET') {
        const response = await original(url, init);
        if (!response.ok) return response;
        const data = await response.json();
        const current = data.player.current;
        if (current?.kind === 'song' && current.song.id === ${q(id)}) {
          current.song.artwork = null;
        }
        return Response.json(data);
      }
      if (target.pathname !== ${q(songs)} ||
          !target.searchParams.get('ids')?.split(',').includes(${q(id)})) {
        return original(url, init);
      }
      if (!probe.held) {
        probe.held = init.signal;
        const signal = init.signal;
        signal.throwIfAborted();
        await (${browserHold})('abort of mounted song artwork batch',
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }));
      }
      const response = await original(url, init);
      if (!response.ok) return response;
      const data = await response.json();
      const song = data.songs.find(song => song.id === ${q(id)});
      const cover = new URL(song.artwork.url, response.url);
      cover.searchParams.set('v', 'cover-probe-new');
      song.artwork.url = cover.href;
      return Response.json(data);
    };
  })()`);
  try {
    await browser.evaluate(invalidate);
    await browser.poll(
      '!!window.coverProbe.held',
      undefined,
      `song batch request for mounted artwork (${id})`,
    );
    await browser.evaluate(invalidatePersonal);
    await browser.poll('window.coverProbe.held.aborted');
    await browser.poll(`(() => {
      const image = document.querySelector(${q(image)});
      return image?.naturalWidth > 0 && image.currentSrc.includes('v=cover-probe-new') &&
        image.closest('.playback-artwork') === window.coverProbe.slot;
    })()`);
  } finally {
    await browser.evaluate(`window.coverProbe.restore(); ${invalidate}`);
  }
  await browser.poll(`(() => {
    const image = document.querySelector(${q(image)});
    return image?.naturalWidth > 0 && !image.currentSrc.includes('v=cover-probe-new');
  })()`);
}

export async function verifyCompact(f: CompactFixture) {
  const { browser } = f;
  const source = `/players/${encodeURIComponent(f.active.id)}/queue`;
  const path = `${f.base}${source}`;
  const before = await browser.evaluate<{ hash: string; top: number }>(`(() => {
    const view = document.querySelector(${q(f.artworkGrid)});
    view.scrollTop = 400;
    return {hash: location.hash, top: view.scrollTop};
  })()`);
  assert(
    before.top > 0,
    'The browsing scroll port moved before opening Compact',
  );
  await f.click(queue);
  const rows =
    'Array.from(document.querySelectorAll(".queue-row")).map(el => el.dataset.entry)';
  await browser.poll(`${rows}.length >= 3`);
  const ids = await browser.evaluate<string[]>(rows);
  await verifyMountedCoverRefresh(f);
  assertEquals(
    await browser.evaluate(
      'document.querySelector(".queue-row.is-up-next")?.dataset.entry',
    ),
    ids[0],
  );
  await f.text('.speaker-room', f.room);
  const slider = `${compact} [aria-label=${q(`Volume for ${f.room}`)}]`;
  await browser.poll(
    `!!document.querySelector(${q(`${slider}[role=slider]`)})`,
  );
  await probeRange(browser, slider);
  await sendPointer(browser, slider, 0.48, 'mousePressed');
  await sendPointer(browser, slider, 0.43, 'mouseMoved');
  await browser.poll(`${field(slider, 'aria-valuenow')} === '43'`);
  await sendPointer(browser, slider, 0.43, 'mouseReleased');
  const speaker = (await f.readPlayer()).speakers[0];
  await browser.poll(
    `fetch(${
      q(`${f.base}/speakers/${encodeURIComponent(speaker.id)}`)
    }).then(r => r.json()).then(r => r.speaker.volume === 43)`,
  );
  const link = `${compact} .room-link`;
  await f.click(link);
  await browser.poll(
    `${field(link, 'aria-pressed')} === ${q(String(!speaker.isLinked))}`,
  );
  assertEquals((await f.readPlayer()).speakers[0].isLinked, !speaker.isLinked);

  async function itemAction(id: string, name: string) {
    await f.click(`.queue-row[data-entry=${q(id)}] .icon-button`);
    await browser.click('.queue-row-menu:popover-open .menu-action', name);
  }
  await itemAction(ids[0], 'Move down');
  const swapped = [ids[1], ids[0], ...ids.slice(2)];
  await browser.poll(`JSON.stringify(${rows}) === ${q(q(swapped))}`);
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const probe = window.queueConflict = {count: 0, reads: 0, status: 0};
    window.fetch = async (url, init) => {
      const route = new URL(url, location.href).pathname;
      if (route.startsWith(${
    q(`${path}/items/`)
  }) && init?.method === 'PATCH') {
        const body = JSON.parse(init.body);
        probe.count++;
        const response = await original(url, {...init, body: JSON.stringify({...body, expectedVersion: body.expectedVersion - 1})});
        probe.status = response.status;
        return response;
      }
      if (route === ${q(path)} && probe.status === 409) probe.reads++;
      return original(url, init);
    };
    probe.restore = () => { window.fetch = original; };
    return true;
  })()`);
  try {
    await itemAction(ids[0], 'Move up');
    await f.text('.playback-queue [role=status]', 'The queue changed');
    await browser.poll(
      `window.queueConflict.reads > 0 && JSON.stringify(${rows}) === ${
        q(q(swapped))
      }`,
    );
    assertEquals(await browser.evaluate('window.queueConflict.count'), 1);
  } finally {
    await browser.evaluate('window.queueConflict.restore()');
  }

  await verifyQueueCopy(f, source);

  await itemAction(ids.at(-1)!, 'Remove from queue');
  await browser.poll(`${rows}.length === ${ids.length - 1}`);
  await browser.poll(
    `fetch(${
      q(`${path}?view=all`)
    }).then(r => r.json()).then(r => !r.items.some(i => i.entryId === ${
      q(ids.at(-1)!)
    }))`,
  );
  await f.click('button[aria-label="Dismiss notice"]');
  // Collapse returns to the invoking control, then Escape restores the library.
  await f.click('button[aria-label="Expand now playing"]');
  await browser.poll(`document.querySelector('.shell-browsing').inert`);
  assert(
    await browser.evaluate(`(() => {
    document.querySelector('.library-search input').focus();
    return !document.activeElement.closest('.shell-browsing');
  })()`),
  );
  await f.click('button[aria-label="Collapse now playing"]');
  await browser.poll(
    'document.activeElement.getAttribute("aria-label") === "Expand now playing"',
  );
  await f.escape();
  await browser.poll(
    `!document.querySelector(${q(compact)}) && document.activeElement.matches(${
      q(queue)
    })`,
  );
  assertEquals(
    await browser.evaluate(
      `({hash: location.hash, top: document.querySelector(${
        q(f.artworkGrid)
      }).scrollTop})`,
    ),
    before,
  );
}

export async function waitForQueueCovers(
  browser: Pick<Browser, 'poll'>,
  count: number,
) {
  await browser.poll(`(() => {
    const list = [...document.querySelectorAll('#now-playing .queue-row')].slice(0, ${count});
    const images = list.map(row => row.querySelector('.artwork-cover'));
    return images.length === ${count} && images.every(img => img?.complete && img.naturalWidth > 0);
  })()`);
}

export async function captureCompact(f: CompactFixture) {
  const { browser } = f;
  await browser.evaluate(
    `document.querySelector(${q(f.artworkGrid)}).scrollTop = 0`,
  );
  await f.click(queue);
  await waitForQueueCovers(browser, 4);
  await browser.poll(`(() => {
    const rows = [...document.querySelectorAll('.speaker-room')];
    return rows.length === 2 && rows.every(row => {
      const label = row.querySelector('.line-label');
      return label.scrollWidth <= label.clientWidth;
    });
  })()`);
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 0,
    y: 0,
  });
  await f.capture('compact');
  await f.escape();
}

async function verifyExpandedNotice(f: Fixture, expanded: string) {
  const { browser } = f;
  const path = `${f.base}/players/${encodeURIComponent(f.active.id)}`;
  const dismiss = 'button[aria-label="Dismiss notice"]';
  const first = `${expanded} .expanded-library`;
  await browser.evaluate(`(() => {
    const original = window.fetch;
    window.restoreNoticeFetch = () => { window.fetch = original; };
    window.fetch = (url, init) => {
      if (init?.method === 'PATCH' && new URL(url, location.href).pathname === ${
    q(path)
  }) {
        return Promise.resolve(Response.json({code: 'shuffle_failed', message: 'Test shuffle failure'}, {status: 503}));
      }
      return original(url, init);
    };
  })()`);
  try {
    await f.click(`${expanded} button[aria-label="Shuffle"]:enabled`);
    await f.text('.toast', 'Test shuffle failure');
    await browser.evaluate(`document.querySelector(${q(dismiss)}).focus()`);
    assertEquals(
      await browser.evaluate(
        `document.activeElement.closest('[role=dialog]')?.id ?? null`,
      ),
      'now-playing',
    );
    await f.tab();
    await browser.poll(`document.activeElement.matches(${q(first)})`);
    await f.tab(true);
    await browser.poll(`document.activeElement.matches(${q(dismiss)})`);
    await f.click(dismiss);
    await browser.poll(
      `!document.querySelector(${
        q(dismiss)
      }) && document.activeElement.matches(${q(`${expanded} h2`)})`,
    );
    await browser.evaluate(`document.querySelector(${q(first)}).focus()`);
    await f.tab(true);
    await browser.poll(
      `document.activeElement.matches(${
        q(`${expanded} .speaker-rooms .range-control`)
      }) ||
      document.activeElement.matches(${
        q(`${expanded} .speaker-rooms button`)
      })`,
    );
    await f.tab();
    await browser.poll(`document.activeElement.matches(${q(first)})`);
  } finally {
    await browser.evaluate('window.restoreNoticeFetch()');
  }
}

async function verifyTimelineStates(f: Fixture, expanded: string) {
  const { browser } = f;
  const path = `${f.base}/players/${encodeURIComponent(f.active.id)}`;
  const invalidate =
    `window.librarySocket.dispatchEvent(new MessageEvent('message', {
    data: ${
      q(q({
        type: 'changed',
        events: { players: { ids: [f.active.id], aspects: [] } },
      }))
    }
  }))`;
  await browser.evaluate(`(() => {
    const original = window.fetch;
    window.timelineProbe = {restore: () => { window.fetch = original; }};
    window.fetch = async (url, init) => {
      const response = await original(url, init);
      const patch = window.timelineProbe.patch;
      if (!patch || !response.ok || new URL(url, location.href).pathname !== ${
    q(path)
  } ||
          (init?.method ?? 'GET') !== 'GET') return response;
      const {player} = await response.json();
      return Response.json({player: {...player, ...patch}});
    };
  })()`);
  const scopes = [footer, expanded];
  const selectors = [
    '.timeline-live',
    '[aria-label="Elapsed time"]',
    '[aria-label="Track progress"]',
    '[aria-label="Track duration"]',
  ];
  const observe = `(${q(scopes)}).map(scope => (${
    q(selectors)
  }).map(selector => {
    const element = document.querySelector(scope + ' ' + selector);
    const max = element?.getAttribute('aria-valuemax');
    return max === null || max === undefined ? element?.textContent ?? null : element.role + ':' + max;
  }))`;
  async function setPlayback(
    state: 'playing' | 'paused',
    durationMs: number,
    isLive: boolean,
  ) {
    await browser.evaluate(`window.timelineProbe.patch = ${
      q({
        state,
        durationMs,
        positionMs: 17_000,
        capabilities: { isLive, isSeekable: !isLive },
      })
    }; ${invalidate}`);
  }
  try {
    await setPlayback('playing', 42_000, true);
    await browser.poll(`(${observe}).every(([live]) => live === 'Live')`);
    const live = ['Live', null, null, null];
    assertEquals(await browser.evaluate(observe), [live, live]);

    await setPlayback('paused', 0, false);
    await browser.poll(
      `!!document.querySelector(${q(`${expanded} button[aria-label="Play"]`)})`,
    );
    const unknown = [null, '0:17', null, null];
    assertEquals(await browser.evaluate(observe), [unknown, unknown]);

    await setPlayback('paused', 42_000, false);
    await browser.poll(
      `(${observe}).every(([, , range]) => range === 'slider:42000')`,
    );
    const known = [null, '0:17', 'slider:42000', '0:42'];
    assertEquals(await browser.evaluate(observe), [known, known]);
  } finally {
    await browser.evaluate(`window.timelineProbe.restore(); ${invalidate}`);
  }
}

async function verifyExpandedTransport(f: CompactFixture, expanded: string) {
  const { browser } = f;
  const geometry = await browser.evaluate<{
    metadata: string;
    titleFits: boolean;
    iconOnly: boolean;
    pauseBackground: string;
    larger: boolean;
    aligned: boolean;
  }>(`(() => {
    const overlay = document.querySelector(${q(expanded)});
    const controls = [...overlay.querySelectorAll('.expanded-transport button')];
    const [, , pause, , , lyrics] = controls;
    const title = overlay.querySelector('.expanded-track h3');
    const center = rect => rect.y + rect.height / 2;
    return {
      metadata: title.nextElementSibling.textContent,
      titleFits: title.scrollWidth <= title.clientWidth,
      iconOnly: lyrics.getAttribute('aria-label') === 'Lyrics' && !lyrics.textContent.trim(),
      pauseBackground: getComputedStyle(pause).backgroundColor,
      larger: pause.querySelector('svg').getBoundingClientRect().width >
        document.querySelector('.playback-bar .transport-play svg').getBoundingClientRect().width,
      aligned: controls.every(button => Math.abs(center(button.getBoundingClientRect()) -
        center(pause.getBoundingClientRect())) < 0.5),
    };
  })()`);
  assertEquals(geometry.metadata, 'Paper Observatory · 01 - Aperture');
  assert(geometry.titleFits, 'expanded title fits between cover edges');
  assert(geometry.iconOnly, 'Lyrics is an accessible icon-only button');
  assert(geometry.larger, 'expanded transport glyphs are larger than the bar');
  assertEquals(geometry.pauseBackground, 'rgba(0, 0, 0, 0)');
  assert(geometry.aligned, 'expanded transport and Lyrics share a centerline');
}

async function verifyExpandedModeColors(f: CompactFixture, expanded: string) {
  const { browser } = f;
  const transport = `${expanded} .transport.is-expanded`;
  const shuffle = `${transport} button[aria-label="Shuffle"]`;
  const repeat = `${transport} button[aria-label^="Repeat:"]`;
  const colors = () =>
    browser.evaluate<{
      shuffle: string;
      repeat: string;
      accent: string;
      foreground: string;
    }>(`(() => {
    const color = selector => getComputedStyle(document.querySelector(selector)).color;
    return {
      shuffle: color(${q(shuffle)}),
      repeat: color(${q(repeat)}),
      accent: color(${q(`${expanded} .player-picker > .icon`)}),
      foreground: color(${q(transport)}),
    };
  })()`);

  for (const selector of [shuffle, repeat]) {
    await browser.poll(`${field(selector, 'aria-pressed')} === 'false'`);
  }
  await f.capture('expanded-modes-off');
  const off = await colors();

  for (const selector of [shuffle, repeat]) {
    await f.click(`${selector}:enabled`);
    await browser.poll(`${field(selector, 'aria-pressed')} === 'true'`);
  }
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 0,
    y: 0,
  });
  await f.capture('expanded-modes-on');
  const on = await colors();

  await f.click(`${shuffle}:enabled`);
  await browser.poll(`${field(shuffle, 'aria-pressed')} === 'false'`);
  for (const mode of ['single', 'off']) {
    await f.click(`${repeat}:enabled`);
    await browser.poll(
      `${field(repeat, 'aria-label')} === ${q(`Repeat: ${mode}`)}`,
    );
  }

  assert(off.accent !== off.foreground, 'active and inactive colors differ');
  assertEquals([off.shuffle, off.repeat], [off.foreground, off.foreground]);
  assertEquals([on.shuffle, on.repeat], [on.accent, on.accent]);
}

export async function verifyExpanded(f: CompactFixture) {
  const { browser } = f;
  const expanded = '.now-playing-expanded';
  const rows = `Array.from(document.querySelectorAll(${
    q(`${expanded} .queue-row`)
  })).map(row => row.dataset.entry)`;
  const queuePath = `/players/${encodeURIComponent(f.active.id)}/queue`;
  const readQueue = () => f.request<QueuePage>(`${queuePath}?view=all`);
  const browsing = `({hash: location.hash, top: document.querySelector(${
    q(f.artworkGrid)
  }).scrollTop})`;
  const before = await browser.evaluate(browsing);
  await f.click(queue);
  await f.click('button[aria-label="Expand now playing"]');
  await browser.poll(`document.activeElement.matches(${q(`${expanded} h2`)})`);
  await browser.poll(`${rows}.length === 5`);
  const ids = await browser.evaluate<string[]>(rows);
  const initial = await readQueue();
  const grip = (id: string) => `[data-entry=${q(id)}] .queue-grip`;
  const row = (id: string) => `[data-entry=${q(id)}]`;
  const rectPoint = (selector: string) =>
    browser.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector(${q(selector)}).getBoundingClientRect();
    return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
  })()`);
  const timeline = `${expanded} [aria-label="Track progress"]`;
  await probeRange(browser, timeline);

  await browser.evaluate(`(() => {
    const original = window.fetch;
    window.expandedMoves = [];
    window.expandedConflict = false;
    const readGate = window.queueReadGate = {reads: 0, aborted: false};
    window.fetch = async (url, init) => {
      const route = new URL(url, location.href).pathname;
      if (route === ${
    q(`${f.base}${queuePath}`)
  } && init?.method === 'GET' && readGate.wait) {
        const first = ++readGate.reads === 1;
        const signal = init.signal;
        signal.throwIfAborted();
        await (${browserHold})('release or abort of post-PATCH queue read',
          Promise.race([readGate.wait, new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            if (first) readGate.aborted = true;
            reject(signal.reason);
          }, {once: true});
        })]));
      }
      if (!route.startsWith(${
    q(`${f.base}${queuePath}/items/`)
  }) || init?.method !== 'PATCH') return original(url, init);
      const body = JSON.parse(init.body);
      const call = {route, body, status: 0};
      window.expandedMoves.push(call);
      const response = await original(url, window.expandedConflict
        ? {...init, body: JSON.stringify({...body, expectedVersion: body.expectedVersion - 1})}
        : init);
      call.status = response.status;
      if (window.expandedMoves.length === 2) {
        const gate = Promise.withResolvers();
        readGate.wait = gate.promise;
        readGate.release = () => { readGate.wait = undefined; gate.resolve(); };
      }
      return response;
    };
    window.restoreExpandedFetch = () => {
      readGate.release?.();
      window.fetch = original;
    };
  })()`);
  async function drag(from: string, to: string, count?: number) {
    const source = await rectPoint(grip(from));
    const target = await rectPoint(row(to));
    await browser.send('Input.dispatchMouseEvent', {
      ...source,
      type: 'mousePressed',
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await browser.poll(
      `document.querySelector(${
        q(row(from))
      }).classList.contains('is-dragging')`,
    );
    const otherPointer = (type: string, point: { x: number; y: number }) =>
      browser.evaluate(`document.querySelector(${q(grip(from))}).dispatchEvent(
        new PointerEvent(${q(type)}, {
          bubbles: true, pointerId: 42, pointerType: 'touch', isPrimary: false,
          clientX: ${point.x}, clientY: ${point.y}
        }))`);
    if (count === 0) {
      await otherPointer('pointerup', source);
      await browser.poll(
        `document.querySelector(${
          q(row(from))
        }).classList.contains('is-dragging')`,
      );
    }
    await browser.send('Input.dispatchMouseEvent', {
      ...target,
      type: 'mouseMoved',
      button: 'left',
      buttons: 1,
    });
    await browser.poll(
      `document.querySelector(${
        q(row(to))
      }).classList.contains('is-drop-target')`,
    );
    if (count === 0) {
      await otherPointer('pointermove', source);
      await otherPointer('pointercancel', source);
      await otherPointer('lostpointercapture', source);
      await browser.poll(
        `document.querySelector(${
          q(row(from))
        }).classList.contains('is-dragging') &&
          document.querySelector(${
          q(row(to))
        }).classList.contains('is-drop-target')`,
      );
    }
    if (count !== undefined) {
      assertEquals(
        await browser.evaluate('window.expandedMoves.length'),
        count,
      );
    }
    await browser.send('Input.dispatchMouseEvent', {
      ...target,
      type: 'mouseReleased',
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }
  try {
    await drag(ids[0], ids[1], 0);
    const swapped = [ids[1], ids[0], ...ids.slice(2)];
    await browser.poll(
      `JSON.stringify(${rows}) === ${q(q(swapped))} && document.querySelector(${
        q(grip(ids[0]))
      }).getAttribute('aria-disabled') === 'false'`,
    );
    const after = await readQueue();
    assertEquals(after.items[0].entryId, initial.currentEntryId);
    assertEquals(after.items.slice(1).map((item) => item.entryId), swapped);
    assertEquals(await browser.evaluate('window.expandedMoves[0].body'), {
      expectedVersion: initial.version,
      expectedCurrentEntryId: initial.currentEntryId,
      position: initial.items.find((item) => item.entryId === ids[1])!.position,
    });
    await browser.evaluate(
      `document.querySelector(${q(grip(ids[0]))}).focus()`,
    );
    await f.arrow('ArrowUp');
    await browser.poll('window.queueReadGate.reads > 0');
    // Deliver an invalidation while the post-PATCH read is blocked. Release
    // only the surviving read after the aborted operation has unwound.
    await browser.evaluate(
      `window.librarySocket.dispatchEvent(new MessageEvent('message', {
      data: ${
        q(q({
          type: 'changed',
          events: { queue: { ids: [f.active.id], aspects: [] } },
        }))
      }
    }))`,
    );
    await browser.poll(
      'window.queueReadGate.aborted && window.queueReadGate.reads > 1',
    );
    assertEquals(
      await browser.evaluate(
        `document.querySelector(${
          q(grip(ids[0]))
        }).getAttribute('aria-disabled')`,
      ),
      'true',
    );
    await browser.evaluate('window.queueReadGate.release()');
    await browser.poll(
      `JSON.stringify(${rows}) === ${q(q(ids))} && document.querySelector(${
        q(grip(ids[0]))
      }).getAttribute('aria-disabled') === 'false'`,
    );
    await browser.poll(`document.activeElement.matches(${q(grip(ids[0]))})`);
    const restored = await readQueue();
    assertEquals(await browser.evaluate('window.expandedMoves[1].body'), {
      expectedVersion: after.version,
      expectedCurrentEntryId: after.currentEntryId,
      position: after.items.find((item) => item.entryId === ids[1])!.position,
    });
    await browser.evaluate('window.expandedConflict = true');
    await drag(ids[0], ids[1], 2);
    await f.text(
      `${expanded} .playback-queue [role=status]`,
      'The queue changed',
    );
    await browser.poll(
      `JSON.stringify(${rows}) === ${q(q(ids))} && document.querySelector(${
        q(grip(ids[0]))
      }).getAttribute('aria-disabled') === 'false'`,
    );
    assertEquals(
      await browser.evaluate('window.expandedMoves.map(call => call.status)'),
      [200, 200, 409],
    );
    assertEquals(await readQueue(), restored);

    await browser.evaluate(`(() => {
      window.oldQueueGrip = document.querySelector(${q(grip(ids[0]))});
      window.oldQueueGrip.focus();
    })()`);
    await f.arrow('ArrowDown');
    await browser.poll(
      `window.expandedMoves[3]?.status === 409 && !window.oldQueueGrip.isConnected &&
        JSON.stringify(${rows}) === ${q(q(ids))} && document.querySelector(${
        q(grip(ids[0]))
      }).getAttribute('aria-disabled') === 'false'`,
    );
    await browser.poll(`document.activeElement.matches(${q(grip(ids[0]))})`);
  } finally {
    await browser.evaluate('window.restoreExpandedFetch()');
  }

  await f.click(`${expanded} .lyrics-toggle`);
  await f.text('.lyrics-lines', 'After the last reflection');
  assertEquals(
    await browser.evaluate(
      `document.querySelector('.lyric-line')?.textContent`,
    ),
    'The prism opens Echo',
  );
  await sendPointer(browser, timeline, 0.20, 'mousePressed');
  await sendPointer(browser, timeline, 0.20, 'mouseReleased');
  await f.text('.lyric-line[aria-current=true]', 'The prism opens');
  await f.capture('expanded-lyrics-untimed-lead');
  await sendPointer(browser, timeline, 0.34, 'mousePressed');
  await sendPointer(browser, timeline, 0.34, 'mouseReleased');
  await f.text('.lyric-line[aria-current=true]', 'Oh');
  await f.capture('expanded-lyrics-backing');
  assertEquals(
    await browser.evaluate(
      `document.querySelector('.lyric-line[aria-current=true] .is-current-cue')?.textContent`,
    ),
    'Oh',
  );
  await sendPointer(browser, timeline, 0.60, 'mousePressed');
  await sendPointer(browser, timeline, 0.60, 'mouseReleased');
  await f.text('.lyric-line[aria-current=true]', 'The light bends');
  assertEquals(
    await browser.evaluate(
      `Array.from(document.querySelectorAll('.lyric-line[aria-current=true] .lyric-agent'), agent => agent.textContent)`,
    ),
    ['main', 'bg'],
  );
  await f.capture('expanded-lyrics');
  await f.click(`${expanded} .lyrics-toggle`);
  await f.click(`${expanded} .expanded-library`);
  await browser.poll(
    `!document.querySelector(${q(compact)}) && document.activeElement.matches(${
      q(queue)
    })`,
  );
  assertEquals(await browser.evaluate(browsing), before);

  await f.click(queue);
  await f.click('button[aria-label="Expand now playing"]');
  await browser.poll(`(() => {
    const covers = [...document.querySelectorAll('.expanded-feature .artwork-cover, .expanded-side .artwork-cover')];
    return covers.length === 6 && covers.every(cover => cover.complete && cover.naturalWidth > 0);
  })()`);
  await f.text('.speaker-rooms', 'Kitchen');
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: 0,
    y: 0,
  });
  assertEquals((await f.readPlayer()).state, 'playing');
  await browser.poll(
    `!!document.querySelector(${q(`${expanded} button[aria-label="Pause"]`)})`,
  );
  await f.capture('expanded');
  await verifyExpandedTransport(f, expanded);
  await verifyExpandedModeColors(f, expanded);
  const compactWidths = [500, 320];
  try {
    for (const width of compactWidths) {
      await f.resize(width, 720);
      assert(
        await browser.evaluate(`(() => {
        const body = document.querySelector('.expanded-body');
        const feature = document.querySelector('.expanded-feature').getBoundingClientRect();
        const output = document.querySelector('.expanded-output').getBoundingClientRect();
        return body.scrollWidth <= body.clientWidth + 1 && feature.left >= 0 && feature.right <= innerWidth && output.right <= innerWidth;
      })()`),
        `Expanded fits and scrolls vertically at ${width}px`,
      );
    }
  } finally {
    await f.resize(1920, 1200);
  }
  await verifyTimelineStates(f, expanded);
  await verifyExpandedNotice(f, expanded);
  await verifyAdvanceDuringDrop();
  await f.click(`${expanded} .expanded-library`);

  async function verifyAdvanceDuringDrop() {
    const before = await readQueue();
    const [next, moved] = before.items.slice(
      before.items.findIndex((item) => item.entryId === before.currentEntryId) +
        1,
    );
    assert(before.currentEntryId && next && moved);
    await browser.poll(`${rows}.includes(${q(moved.entryId)})`);
    await browser.evaluate(`(() => {
      const original = window.fetch;
      const gate = Promise.withResolvers();
      const probe = window.advanceDuringDrop = {patches: [], readsAfterConflict: 0};
      probe.release = gate.resolve;
      probe.restore = () => { gate.resolve(); window.fetch = original; };
      window.fetch = async (url, init) => {
        const path = new URL(url, location.href).pathname;
        if (path === ${
      q(f.base + queuePath)
    } && init?.method === 'GET' && probe.status === 409) {
          probe.readsAfterConflict++;
        }
        if (!path.startsWith(${
      q(f.base + queuePath + '/items/')
    }) || init?.method !== 'PATCH') {
          return original(url, init);
        }
        probe.patches.push(JSON.parse(init.body));
        await (${browserHold})('release of queue move after playback advances', gate.promise);
        const result = await original(url, init);
        probe.status = result.status;
        return result;
      };
    })()`);
    try {
      await drag(moved.entryId, next.entryId);
      await browser.poll('window.advanceDuringDrop.patches.length === 1');
      await f.request(
        `/players/${encodeURIComponent(f.active.id)}/next`,
        'POST',
      );
      const advanced = await readQueue();
      assertEquals(advanced, { ...before, currentEntryId: next.entryId });
      await browser.evaluate('window.advanceDuringDrop.release()');
      await browser.poll('window.advanceDuringDrop.status !== undefined');
      assertEquals(
        await browser.evaluate('window.advanceDuringDrop.status'),
        409,
      );
      await f.text(
        `${expanded} .playback-queue [role=status]`,
        'The queue changed',
      );
      const remaining = advanced.items.slice(next.position + 1)
        .map((item) => item.entryId);
      await browser.poll(`window.advanceDuringDrop.readsAfterConflict > 0 &&
        JSON.stringify(${rows}) === ${q(q(remaining))} &&
        document.querySelector(${
        q(grip(moved.entryId))
      })?.getAttribute('aria-disabled') === 'false'`);
      assertEquals(await browser.evaluate('window.advanceDuringDrop.patches'), [
        {
          position: next.position,
          expectedVersion: before.version,
          expectedCurrentEntryId: before.currentEntryId,
        },
      ]);
      assertEquals(await readQueue(), advanced);
    } finally {
      await browser.evaluate('window.advanceDuringDrop.restore()');
    }
  }
}

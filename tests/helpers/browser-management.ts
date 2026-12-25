import { assert, assertEquals, assertRejects } from '@std/assert';
import type {
  PlayerDetails,
  PlayerSummary,
  Speaker,
} from '../../web/src/protocol/types.ts';
import type { chromium } from './browser.ts';
import { browserHold } from './browser-wait.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
export interface ManagementFixture {
  browser: Browser;
  base: string;
  click(selector: string): Promise<void>;
  text(selector: string, wanted: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  resize(width: number, height: number): Promise<void>;
  escape(): Promise<void>;
  capture(name: string): Promise<void>;
  request<T = void>(path: string, method?: string, body?: unknown): Promise<T>;
}

const q = JSON.stringify;
const modal = '.management-dialog:modal';
const plus = 'button[aria-label="Manage AirPlay speakers"]';
const picker = '.playback-bar .player-picker';
const heading = `${modal} h2`;

async function button(f: ManagementFixture, label: string, scope = modal) {
  await f.browser.click(`${scope} button`, label);
}

async function speakerRow(f: ManagementFixture, name: string): Promise<string> {
  const match = `[...document.querySelectorAll(${
    q(`${modal} .managed-speaker`)
  })].find(el => el.querySelector('strong')?.textContent === ${q(name)})`;
  await f.browser.poll(`!!(${match})`);
  await f.browser.evaluate(
    `(${match}).setAttribute('data-test-room', ${q(name)})`,
  );
  return `${modal} [data-test-room=${q(name)}]`;
}

export async function verifyManagementPlaybackError(
  f: ManagementFixture,
  player: string,
  play: () => Promise<void>,
): Promise<void> {
  const { browser } = f;
  const openPlayers = async () => {
    await f.click(picker);
    await button(f, 'Manage players...', '.player-picker-panel:popover-open');
  };
  const toggleQueue = () => f.click('.playback-bar .queue-toggle');
  const openSpeakers = async () => {
    await toggleQueue();
    await f.click(plus);
  };
  const notice = `${modal} .toast`;
  for (
    const [title, open] of [
      ['Manage players', openPlayers],
      ['Manage AirPlay speakers', openSpeakers],
    ] as const
  ) {
    await browser.evaluate(`(() => {
      const original = window.fetch;
      const gate = Promise.withResolvers();
      const outcome = window.managementPlayback = {
        release: gate.resolve,
        restore() { gate.resolve(); window.fetch = original; },
      };
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        if (init?.method === 'POST' && new URL(input, location.href).pathname ===
          ${q(`${f.base}${player}/queue/items`)}) {
          outcome.code = (await response.clone().json()).code;
          outcome.status = response.status;
          await (${browserHold})('release of household play response', gate.promise);
        }
        return response;
      };
    })()`);
    try {
      await play();
      await browser.poll('window.managementPlayback.status === 409');
      assertEquals(
        await browser.evaluate('window.managementPlayback.code'),
        'no_target',
      );
      await open();
      await f.text(heading, title);
      await browser.evaluate('window.managementPlayback.release()');
      await f.text(notice, 'This player has no output');
      assertEquals(
        await browser.evaluate('document.querySelectorAll(".toast").length'),
        1,
      );
      await f.text(heading, title);
      await f.click(`${notice} [aria-label="Dismiss notice"]`);
      await browser.poll(
        `!document.querySelector('.toast') && document.activeElement.matches(${
          q(heading)
        })`,
      );
      await f.escape();
      await browser.poll(`!document.querySelector(${q(modal)})`);
      if (open === openSpeakers) await toggleQueue();
    } finally {
      await browser.evaluate('window.managementPlayback.restore()');
    }
  }
}

export async function verifyAttachRecovery(
  f: ManagementFixture,
  player: string,
): Promise<void> {
  const { browser } = f;
  await f.text(heading, 'Manage AirPlay speakers');
  await f.text(`${modal} [role=status]`, 'This player has no output');
  await browser.poll(`document.activeElement.matches(${q(heading)})`);
  await f.fill(`${modal} [name=speaker-address]`, '127.0.0.1');
  await button(f, 'Add speaker');
  await browser.poll(
    `document.querySelector(${
      q(`${modal} [name=speaker-address]`)
    })?.value === ''`,
  );
  const { speakers } = await f.request<{ speakers: Speaker[] }>('/speakers');
  const name = speakers.find((speaker) => speaker.address === '127.0.0.1')
    ?.name;
  assert(name, 'the real sink was registered');
  const row = await speakerRow(f, name);
  await button(f, 'Attach', row);
  await f.text(`${modal} .manager-section:first-of-type`, name);
  const { player: details } = await f.request<{ player: PlayerDetails }>(
    player,
  );
  assertEquals(details.speakers.map((speaker) => speaker.name), [name]);
  assertEquals(
    details.current,
    null,
    'attaching does not replay a failed command',
  );
  const queue = await f.request<{ total: number }>(`${player}/queue?view=all`);
  assertEquals(queue.total, 0, 'failed play now leaves the queue unchanged');
  await f.resize(320, 720);
  await verifyDialogWidth(f);
  await f.resize(1920, 1200);
  await f.escape();
  await browser.poll(`!document.querySelector(${q(modal)})`);
}

async function choose(
  f: ManagementFixture,
  label: string,
  value: string,
  scope = modal,
) {
  const selector = `${scope} select[aria-label=${q(label)}]`;
  await f.browser.poll(
    `document.querySelector(${
      q(selector)
    })?.checkVisibility() && !document.querySelector(${
      q(selector)
    }).disabled && !!document.querySelector(${q(selector)})?.querySelector(${
      q(`option[value=${q(value)}]`)
    })`,
  );
  await f.browser.evaluate(`(() => {
    const select = document.querySelector(${q(selector)});
    select.value = ${q(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

export async function verifyManagePlayers(
  f: ManagementFixture,
  home: PlayerSummary,
) {
  const { browser } = f;
  await f.click(picker);
  await button(f, 'Manage players...', '.player-picker-panel:popover-open');
  await f.text(heading, 'Manage players');
  assert(
    await browser.evaluate(`(async () => {
    const dialog = document.querySelector(${q(modal)});
    const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
    dialog.close();
    dialog.showModal();
    await closed;
    return dialog.isConnected && dialog.matches(':modal');
  })()`),
    'A queued close event must not dismiss the reopened manager',
  );
  await f.text(`${modal} .manager-section`, 'Default player');
  await browser.poll(
    `![...document.querySelectorAll(${
      q(`${modal} button`)
    })].some(el => el.textContent.trim() === 'Delete player...')`,
  );
  await f.fill(`${modal} [name=new-player]`, 'Study');
  await button(f, 'Create player');
  await browser.poll(
    `document.querySelector(${q(`${modal} [name=new-player]`)})?.value === ''`,
  );
  const list = async () =>
    (await f.request<{ players: PlayerSummary[] }>('/players')).players;
  const study = (await list()).find((player) => player.name === 'Study');
  assert(study);
  const readStudy = async () =>
    (await f.request<{ player: PlayerDetails }>(`/players/${study.id}`)).player;
  await choose(f, 'Player to manage', study.id);
  const name = `${modal} [name=player-name]`;
  await browser.poll(`document.querySelector(${q(name)})?.value === 'Study'`);
  await f.click(name);
  await browser.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    modifiers: 2,
  });
  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    modifiers: 2,
  });
  await browser.send('Input.insertText', { text: 'Office' });
  await browser.poll(`document.querySelector(${q(name)})?.value === 'Office'`);
  const seconds = `${modal} [name=crossfade]`;
  await browser.evaluate(`(() => {
    const input = document.querySelector(${q(seconds)});
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await f.fill(seconds, '12.125');
  await f.click(`${modal} input[type=checkbox]`);
  await button(f, 'Save changes');
  await browser.poll(
    `document.querySelector(${
      q(`${modal} .select-label`)
    })?.textContent.includes('Office')`,
  );
  const saved = await readStudy();
  assertEquals([saved.name, saved.isConsumeEnabled, saved.crossfadeMs], [
    'Office',
    true,
    12125,
  ]);
  await button(f, 'Set as default');
  await f.text(`${modal} .manager-section`, 'Default player');
  assertEquals((await readStudy()).isDefault, true);
  await f.text(picker, home.name);
  await choose(f, 'Player to manage', home.id);
  await button(f, 'Set as default');
  await f.text(`${modal} .manager-section`, 'Default player');
  await choose(f, 'Player to manage', study.id);
  await button(f, 'Delete player...');
  await f.text(`${modal} .manager-confirm`, 'Delete Office?');
  assert((await list()).some((player) => player.id === study.id));
  await button(f, 'Delete player');
  await browser.poll(
    `document.querySelector(${q(`${modal} select`)})?.value === ${q(home.id)}`,
  );
  assert(!(await list()).some((player) => player.id === study.id));
  await f.capture('manage-players');
  await f.escape();
  await browser.poll(
    `!document.querySelector(${q(modal)}) && document.activeElement.matches(${
      q(picker)
    })`,
  );

  const createPlayer = async (name: string) =>
    (await f.request<{ player: PlayerDetails }>('/players', 'POST', { name }))
      .player;
  const lobby = await createPlayer('Lobby');
  const sunroom = await createPlayer('Sunroom');
  const panel = '.player-picker-panel:popover-open';
  await f.click(picker);
  await button(f, lobby.name, panel);
  await f.text(picker, lobby.name);
  await f.click(picker);
  await button(f, 'Manage players...', panel);
  await choose(f, 'Player to manage', sunroom.id);
  await browser.poll(`document.querySelector(${q(name)})?.value === 'Sunroom'`);
  await browser.evaluate(`(() => {
    const input = document.querySelector(${q(name)});
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await f.fill(name, 'Sunroom draft');

  await f.request(`/players/${sunroom.id}`, 'PATCH', { crossfadeMs: 2500 });
  await browser.poll(`document.querySelector(${q(seconds)})?.value === '2.5'`);
  assertEquals(
    await browser.evaluate(`document.querySelector(${q(name)}).value`),
    'Sunroom draft',
  );

  // A different playback selection is not a change of management target.
  await f.request(`/players/${lobby.id}`, 'DELETE');
  await f.text(picker, home.name);
  assertEquals(
    await browser.evaluate(`document.querySelector(${q(name)}).value`),
    'Sunroom draft',
  );

  // Only now does the list invalidation replace the managed player.
  await f.request(`/players/${sunroom.id}`, 'DELETE');
  await f.text(`${modal} .select-label`, home.name);
  await browser.poll(
    `document.querySelector(${q(name)})?.value === ${q(home.name)}`,
  );
  assert(
    await browser.evaluate(
      `document.querySelector(${
        q(`${modal} .manager-section button[type=submit]`)
      })?.disabled`,
    ),
  );
  await f.escape();
  await browser.poll(`!document.querySelector(${q(modal)})`);
}

async function fakePairing(f: ManagementFixture, path: string) {
  // The native fake sink is not a PIN-capable receiver. Only these presentation
  // API responses are simulated; real WS speaker invalidations trigger reads.
  await f.browser.evaluate(`(() => {
    const original = window.fetch;
    const fixture = window.pairingFixture = { state: null, writes: [], commitWon: false, restore: () => { window.fetch = original; } };
    function snapshot() {
      return fixture.state ? { state: fixture.state, isSaved: false,
        error: fixture.state === 'failed' ? { code: 'pairing_timeout', message: 'Pairing timed out' } : null } : null;
    }
    window.fetch = async (input, init) => {
      const url = new URL(input, location.href);
      const path = ${q(f.base + path)};
      const method = init?.method ?? 'GET';
      if (method === 'DELETE' && url.pathname === path + '/pair') {
        fixture.writes.push({ method, path: '/pair', body: null });
        if (fixture.commitWon) {
          fixture.state = 'complete';
          return Response.json({ code: 'pairing_completed', details: { state: 'complete' } }, { status: 409 });
        }
        fixture.state = null;
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && [path + '/pair', path + '/pin'].includes(url.pathname)) {
        const pin = url.pathname.endsWith('/pin');
        fixture.writes.push({ method, path: url.pathname.slice(path.length), body: init.body ? JSON.parse(init.body) : null });
        fixture.state = pin ? 'pairing' : 'preparing';
        return Response.json({ pairing: snapshot() }, { status: 202 });
      }
      const response = await original(input, init);
      if (method === 'GET' && response.ok && (url.pathname === path || url.pathname === ${
    q(`${f.base}/speakers`)
  })) {
        const data = await response.json();
        const id = decodeURIComponent(path.split('/').pop());
        const speaker = data.speaker ?? data.speakers?.find(speaker => speaker.id === id);
        if (speaker?.airplay) speaker.airplay.pairing = snapshot();
        return Response.json(data);
      }
      return response;
    };
    return true;
  })()`);
}

export async function verifySpeakerManagement(
  f: ManagementFixture,
  player: PlayerSummary,
  other: PlayerSummary,
  id: string,
) {
  const { browser } = f;
  const path = `/speakers/${encodeURIComponent(id)}`;
  const details = async () =>
    (await f.request<{ speaker: Speaker }>(path)).speaker;
  const open = async () => {
    await f.click(plus);
    await f.text(heading, 'Manage AirPlay speakers');
  };
  const close = async () => {
    await f.click(`${modal} [aria-label="Close dialog"]`);
    await browser.poll(
      `!document.querySelector(${q(modal)}) && document.activeElement.matches(${
        q(plus)
      })`,
    );
  };
  await f.request(`/players/${other.id}${path}`, 'PUT', {});
  assertEquals((await details()).playerId, other.id);
  await f.click('.playback-bar .queue-toggle');
  // The panel is anchored at its bottom, so losing a room moves the button.
  await browser.poll(`(() => {
    const controls = document.querySelector('.now-playing-compact .speaker-controls');
    return !!controls && ![...controls.querySelectorAll('.speaker-room')]
      .some(room => room.textContent.includes('Kitchen'));
  })()`);
  await open();
  // Reopening can first render retained entries from when Kitchen was attached.
  // Wait for the WS/inventory update before marking its row in Available speakers.
  await f.text(`${modal} .manager-section:nth-of-type(2)`, `On ${other.name}`);
  const kitchen = await speakerRow(f, 'Kitchen');
  await f.text(kitchen, `On ${other.name}`);
  await button(f, 'Attach', kitchen);
  await f.text(
    `${kitchen} .manager-confirm`,
    `Move Kitchen from ${other.name} to ${player.name}?`,
  );
  assertEquals((await details()).playerId, other.id);
  await f.capture('speaker-transfer');
  const { player: newOwner } = await f.request<{ player: PlayerSummary }>(
    '/players',
    'POST',
    { name: 'Terrace' },
  );
  await browser.evaluate(`(() => {
    const original = window.fetch;
    const fixture = window.transferFixture = { attempts: [], restore() { window.fetch = original; } };
    const target = ${q(`${f.base}/players/${player.id}${path}`)};
    const next = ${q(`${f.base}/players/${newOwner.id}${path}`)};
    window.fetch = async (input, init) => {
      if (init?.method !== 'PUT' || new URL(input, location.href).pathname !== target) {
        return original(input, init);
      }
      if (!fixture.attempts.length) {
        const response = await original(next, { ...init, body: '{}' });
        if (!response.ok) throw new Error('Fixture could not change the owner');
      }
      const response = await original(input, init);
      fixture.attempts.push({ status: response.status, body: init.body ? JSON.parse(init.body) : null });
      return response;
    };
  })()`);
  try {
    await button(f, 'Move speaker', kitchen);
    await browser.poll('window.transferFixture.attempts.length === 1');
    const attempts = () => browser.evaluate('window.transferFixture.attempts');
    assertEquals(await attempts(), [
      { status: 409, body: { expectedOwner: other.id } },
    ]);
    await f.text(
      `${kitchen} .manager-confirm`,
      `Move Kitchen from ${newOwner.name} to ${player.name}?`,
    );
    assertEquals((await details()).playerId, newOwner.id);
    await f.capture('speaker-transfer-conflict');
    await button(f, 'Move speaker', kitchen);
    await browser.poll('window.transferFixture.attempts.length === 2');
    assertEquals(await attempts(), [
      { status: 409, body: { expectedOwner: other.id } },
      { status: 200, body: { expectedOwner: newOwner.id } },
    ]);
  } finally {
    await browser.evaluate('window.transferFixture.restore()');
  }
  const attached = `${modal} .manager-section:first-of-type`;
  await f.text(attached, 'Kitchen');
  assertEquals((await details()).playerId, player.id);
  await f.request(`/players/${newOwner.id}`, 'DELETE');
  const attachedKitchen = await speakerRow(f, 'Kitchen');
  await f.click(`${attachedKitchen} summary`);
  await choose(
    f,
    'Connection strategy',
    'owntone',
    `${attachedKitchen} details[open]`,
  );
  await browser.poll(
    `document.querySelector(${
      q(`${attachedKitchen} select`)
    })?.value === 'owntone'`,
  );
  assertEquals((await details()).airplay?.connectionStrategy, 'owntone');
  await f.fill(
    `${attachedKitchen} [name=receiver-password]`,
    'fixture-password',
  );
  await button(f, 'Save password', attachedKitchen);
  await button(f, 'Clear password', attachedKitchen);
  await browser.poll(
    `!document.querySelector(${
      q(`${attachedKitchen} [name=receiver-password]`)
    })?.value`,
  );

  await fakePairing(f, path);
  try {
    let volume = 20;
    const change = async (state: string) => {
      await browser.evaluate(`window.pairingFixture.state = ${q(state)}`);
      await f.request(`${path}/volume`, 'PUT', { volume: volume++ });
    };
    await button(f, 'Pair speaker', attachedKitchen);
    await f.text(heading, 'Speaker pairing');
    await button(f, 'Start pairing');
    await f.text(`${modal} [role=status]`, 'Waiting for the speaker');
    await f.text(
      `${modal} .manager-flow`,
      'Closing this dialog does not stop pairing',
    );
    await close();
    await change('awaitingPin');
    await open();
    await button(f, 'Pair speaker', await speakerRow(f, 'Kitchen'));
    await f.text(`${modal} [role=status]`, 'Enter the PIN shown');
    await f.fill(`${modal} [name=pin]`, '0042');
    await f.capture('speaker-pin');
    await button(f, 'Submit PIN');
    await f.text(`${modal} [role=status]`, 'Checking the PIN');
    await change('complete');
    await f.text(`${modal} [role=status]`, 'Adopt the speaker to save');
    await button(f, 'Pair again');
    await f.text(`${modal} [role=status]`, 'Waiting for the speaker');
    await change('failed');
    await f.text(`${modal} [role=status]`, 'Pairing timed out');
    await f.capture('speaker-timeout');
    await button(f, 'Pair again');
    await f.text(`${modal} [role=status]`, 'Waiting for the speaker');
    await change('awaitingPin');
    await f.text(`${modal} [role=status]`, 'Enter the PIN shown');
    await browser.evaluate('window.pairingFixture.commitWon = true');
    await button(f, 'Cancel pairing');
    await f.text(
      `${modal} [role=alert]`,
      'Pairing finished before it could be cancelled',
    );
    await f.text(`${modal} [role=status]`, 'Adopt the speaker to save');
    await button(f, 'Pair again');
    await f.text(`${modal} [role=status]`, 'Waiting for the speaker');
    await change('awaitingPin');
    await f.text(`${modal} [role=status]`, 'Enter the PIN shown');
    await browser.evaluate('window.pairingFixture.commitWon = false');
    await button(f, 'Cancel pairing');
    await browser.poll(
      `!document.querySelector(${q(modal)}) && document.activeElement.matches(${
        q(plus)
      })`,
    );
    assertEquals(await browser.evaluate('window.pairingFixture.state'), null);
    assertEquals(
      await browser.evaluate(
        'window.pairingFixture.writes',
      ),
      [
        { method: 'POST', path: '/pair', body: null },
        { method: 'POST', path: '/pin', body: { pin: '0042' } },
        { method: 'POST', path: '/pair', body: null },
        { method: 'POST', path: '/pair', body: null },
        { method: 'DELETE', path: '/pair', body: null },
        { method: 'POST', path: '/pair', body: null },
        { method: 'DELETE', path: '/pair', body: null },
      ],
    );
  } finally {
    await browser.evaluate('window.pairingFixture.restore()');
  }
  await f.resize(320, 720);
  await open();
  await verifyDialogWidth(f);
  await verifyLeftClippingRejected(f);
  await verifyDialogWidth(f);
  await f.capture('speaker-manager-narrow');
  await close();
  await f.resize(1920, 1200);
  await f.escape();
}

async function verifyLeftClippingRejected(f: ManagementFixture) {
  const dialog = `document.querySelector(${q(modal)})`;
  const snapshot = await f.browser.evaluate<
    { style: string | null; widths: number[] }
  >(
    `(() => {
      const el = ${dialog};
      const body = el.querySelector('.surface-body');
      return {
        style: el.getAttribute('style'),
        widths: [el.clientWidth, el.scrollWidth, body.clientWidth, body.scrollWidth],
      };
    })()`,
  );
  try {
    const shifted = await f.browser.evaluate<
      { left: number; rightFits: boolean; widths: number[] }
    >(
      `(() => {
        const el = ${dialog};
        const body = el.querySelector('.surface-body');
        el.style.translate = (-el.getBoundingClientRect().left - 20) + 'px';
        const { left, right } = el.getBoundingClientRect();
        return {
          left, rightFits: right <= innerWidth,
          widths: [el.clientWidth, el.scrollWidth, body.clientWidth, body.scrollWidth],
        };
      })()`,
    );
    assert(shifted.left < 0 && shifted.rightFits, 'only the left edge clips');
    assertEquals(shifted.widths, snapshot.widths);
    await assertRejects(
      () => verifyDialogWidth(f),
      Error,
      'Speaker manager fits narrow viewport',
    );
  } finally {
    await f.browser.evaluate(
      snapshot.style === null
        ? `${dialog}.removeAttribute('style')`
        : `${dialog}.setAttribute('style', ${q(snapshot.style)})`,
    );
  }
}

async function verifyDialogWidth(f: ManagementFixture) {
  const narrow = await f.browser.evaluate<{
    dialog: {
      width: number;
      client: number;
      scroll: number;
      left: number;
      right: number;
    };
    body: {
      width: number;
      client: number;
      scroll: number;
      left: number;
      right: number;
    };
    fits: boolean;
  }>(`(() => {
    const dialog = document.querySelector(${q(modal)});
    const body = dialog.querySelector('.surface-body');
    function size(el) {
      const {width,left,right} = el.getBoundingClientRect();
      return {width,left,right,client:el.clientWidth,scroll:el.scrollWidth};
    }
    const bounds = size(dialog);
    return {dialog:bounds,body:size(body),fits:bounds.left >= 0 && bounds.right <= innerWidth};
  })()`);
  assert(
    narrow.fits && narrow.dialog.scroll <= narrow.dialog.client + 1 &&
      narrow.body.scroll <= narrow.body.client + 1,
    `Speaker manager fits narrow viewport: ${q(narrow)}`,
  );
}

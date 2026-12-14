import { assertEquals, assertThrows } from '@std/assert';
import {
  assertCleanLogs,
  assertPlaylist,
  assertSavedQueue,
  assertSetting,
  assertTone,
  currentUserId,
  parseProfile,
  type Profile,
  type QueueFacts,
  type Saved,
  savedQueueFacts,
  scanCompleted,
  sessionFacts,
  setupCode,
} from '../scripts/production-smoke.ts';

Deno.test('production smoke: setup code must come from exactly one setup event', () => {
  const code = 'ABCD-EFGH-JKLM';
  const line = `level=notice event=setup_code code=${code}`;
  assertEquals(setupCode(line), code);
  assertEquals(
    setupCode(`level=notice event=setup_code code="${code}" other=yes`),
    code,
  );
  assertThrows(() => setupCode(`event=other code=${code}`));
  assertThrows(() => setupCode('event=setup_code code=broken'));
  assertThrows(() => setupCode(`${line}\n${line}`));
});

Deno.test('production smoke: log evidence fails on errors, seeded wizard or truncated capture', () => {
  assertCleanLogs('level=notice event=started', true);
  assertCleanLogs('level=notice event=setup_code code=ABCD-EFGH-JKLM', false);
  for (
    const log of [
      '',
      'level=error event=server_error',
      'level=fatal event=failed',
      'error: Uncaught Error: unavailable',
      'loader: error while loading shared libraries: missing.so',
      'symbol lookup error: missing',
      'level=notice event=setup_code code=ABCD-EFGH-JKLM',
      Array(2001).fill('level=info event=started').join('\n'),
    ]
  ) assertThrows(() => assertCleanLogs(log, true));
});

function pcmTone(frequency: number, right = true) {
  const pcm = new Uint8Array(44100 * 2 * 4);
  const view = new DataView(pcm.buffer);
  for (let frame = 0; frame < pcm.length / 4; frame++) {
    const sample = Math.round(
      2800 * Math.sin(2 * Math.PI * frequency * frame / 44100),
    );
    view.setInt16(frame * 4, sample, true);
    view.setInt16(frame * 4 + 2, right ? sample : 0, true);
  }
  return pcm;
}

Deno.test('production smoke: decoded content must contain both channels of the fixture tone', () => {
  const expected = pcmTone(440);
  assertTone(expected);
  assertThrows(() => assertTone(new Uint8Array(expected.length)));
  assertThrows(() => assertTone(pcmTone(880)));
  assertThrows(() => assertTone(pcmTone(440, false)));
  assertThrows(() => assertTone(expected.subarray(0, 44100 * 4)));
  assertThrows(() => assertTone(expected.subarray(1)));
});

Deno.test('production smoke: explicit profiles reject unknown names and cross-version login shapes', () => {
  const user = { id: 'user-1', username: 'production-admin', role: 'admin' };
  const old = { user, key: 'key-1' };
  const current = { me: user, key: 'key-1' };
  assertEquals(parseProfile('v0.3.0'), 'v0.3.0');
  assertEquals(parseProfile('current'), 'current');
  for (const value of ['', 'v0.3', 'latest']) {
    assertThrows(() => parseProfile(value));
  }
  assertEquals(sessionFacts('v0.3.0', 200, old), {
    id: 'user-1',
    key: 'key-1',
  });
  assertEquals(sessionFacts('current', 201, current), {
    id: 'user-1',
    key: 'key-1',
  });
  assertThrows(() => sessionFacts('v0.3.0', 201, old));
  assertThrows(() => sessionFacts('current', 200, current));
  assertThrows(() => sessionFacts('v0.3.0', 200, current));
  assertThrows(() => sessionFacts('current', 201, old));
  for (
    const payload of [
      null,
      [],
      {},
      { me: null, key: 'key-1' },
      { me: user },
      { me: user, key: '' },
      { me: { ...user, id: '' }, key: 'key-1' },
      { me: { ...user, username: 'other' }, key: 'key-1' },
      { me: { ...user, role: 'user' }, key: 'key-1' },
    ]
  ) assertThrows(() => sessionFacts('current', 201, payload));
  assertEquals(currentUserId('v0.3.0', user), 'user-1');
  assertEquals(currentUserId('current', { me: user }), 'user-1');
  assertThrows(() => currentUserId('current', user));
  assertThrows(() => currentUserId('v0.3.0', { me: user }));
  assertThrows(() => currentUserId('current', { me: { id: 1 } }));
});

Deno.test('production smoke: scan completion requires all profile-specific facts', () => {
  for (const profile of ['current', 'v0.3.0'] as const) {
    const activity = profile === 'current' ? 'isScanning' : 'scanning';
    const timestamp = profile === 'current'
      ? 'lastScanEndedAtMs'
      : 'lastScanMs';
    const scan = {
      [activity]: false,
      [timestamp]: 1234,
      queued: null,
      lastError: null,
    };
    assertEquals(scanCompleted(profile, { scan }), true);
    assertEquals(
      scanCompleted(profile, { scan: { ...scan, [activity]: true } }),
      false,
    );
    assertEquals(
      scanCompleted(profile, { scan: { ...scan, [timestamp]: null } }),
      false,
    );
    assertEquals(
      scanCompleted(profile, {
        scan: { ...scan, queued: { mode: 'full', scope: {} } },
      }),
      false,
    );
    const other: Profile = profile === 'current' ? 'v0.3.0' : 'current';
    assertThrows(() => scanCompleted(other, { scan }));
    for (const key of [activity, timestamp, 'queued', 'lastError']) {
      const incomplete = { ...scan };
      delete incomplete[key];
      assertThrows(() => scanCompleted(profile, { scan: incomplete }));
    }
    for (
      const bad of [
        { [activity]: 0 },
        { [timestamp]: '1234' },
        { [timestamp]: NaN },
        { [timestamp]: -1 },
        { lastError: 'scan failed' },
        { queued: {} },
        { queued: false },
        { queued: { mode: 'full' } },
      ]
    ) assertThrows(() => scanCompleted(profile, { scan: { ...scan, ...bad } }));
    assertThrows(() => scanCompleted(profile, {}));
  }
});

const changedAt = '2026-12-01T12:34:56.789Z';
const queueFacts: QueueFacts = {
  songIds: ['song-1', 'song-2'],
  currentIndex: 0,
  positionMs: 750,
  changedBy: 'production-smoke',
  changedAtMs: 1796128496789,
};

function queueResponse(profile: Profile, facts = queueFacts) {
  const { changedAtMs, ...queue } = facts;
  return profile === 'v0.3.0' ? { queue: { ...queue, changedAt } } : {
    version: 1,
    queue: { ...queue, updatedAtMs: changedAtMs, positionAtMs: changedAtMs },
  };
}

Deno.test('production smoke: queue assertions require identical old/current facts and revision 1 on every read', () => {
  const old = queueResponse('v0.3.0');
  const current = queueResponse('current');
  assertEquals(savedQueueFacts('v0.3.0', old), queueFacts);
  assertEquals(savedQueueFacts('current', current), queueFacts);
  assertSavedQueue('v0.3.0', old, queueFacts);
  assertSavedQueue('current', current, queueFacts);
  // Helper contract only; process restart is exercised by test-production.
  assertSavedQueue('current', structuredClone(current), queueFacts);
  for (const version of [undefined, 0, 2, '1']) {
    assertThrows(() =>
      assertSavedQueue('current', { ...current, version }, queueFacts)
    );
  }
  for (
    const mismatch of [
      { songIds: ['song-2', 'song-1'] },
      { songIds: ['song-1'] },
      { currentIndex: 1 },
      { positionMs: 0 },
      { changedBy: 'another-device' },
      { changedAtMs: queueFacts.changedAtMs + 1 },
    ]
  ) {
    assertThrows(() =>
      assertSavedQueue(
        'current',
        queueResponse('current', { ...queueFacts, ...mismatch }),
        queueFacts,
      )
    );
  }
});

Deno.test('production smoke: malformed and cross-profile saved queues are rejected', () => {
  for (const profile of ['current', 'v0.3.0'] as const) {
    const result = queueResponse(profile);
    for (const payload of [null, {}, { queue: null }, { queue: [] }]) {
      assertThrows(() => savedQueueFacts(profile, payload));
    }
    for (
      const bad of [
        { songIds: undefined },
        { songIds: [] },
        { songIds: [1] },
        { currentIndex: undefined },
        { currentIndex: -1 },
        { currentIndex: 2 },
        { positionMs: undefined },
        { positionMs: 1.5 },
        { positionMs: -1 },
        { changedBy: undefined },
        { changedBy: '' },
      ]
    ) {
      assertThrows(() =>
        savedQueueFacts(profile, {
          ...result,
          queue: { ...result.queue, ...bad },
        })
      );
    }
    const other: Profile = profile === 'current' ? 'v0.3.0' : 'current';
    assertThrows(() => savedQueueFacts(other, result));
  }
  const old = queueResponse('v0.3.0');
  assertThrows(() => savedQueueFacts('v0.3.0', { ...old, version: 1 }));
  for (const timestamp of [undefined, 'invalid', '2026-12-01', 1234]) {
    assertThrows(() =>
      savedQueueFacts('v0.3.0', {
        ...old,
        queue: { ...old.queue, changedAt: timestamp },
      })
    );
  }
  const current = queueResponse('current');
  for (
    const bad of [
      { updatedAtMs: undefined },
      { updatedAtMs: NaN },
      { updatedAtMs: -1 },
      { positionAtMs: undefined },
      { positionAtMs: queueFacts.changedAtMs + 1 },
    ]
  ) {
    assertThrows(() =>
      savedQueueFacts('current', {
        ...current,
        queue: { ...current.queue, ...bad },
      })
    );
  }
});

Deno.test('production smoke: setting readback requires the exact profile, key and numeric value', () => {
  const item = { key: 'airplay.defaultSpeakerVolume', value: 37 };
  assertSetting('v0.3.0', item);
  assertSetting('current', { setting: item });
  assertThrows(() => assertSetting('current', item));
  assertThrows(() => assertSetting('v0.3.0', { setting: item }));
  for (const profile of ['current', 'v0.3.0'] as const) {
    for (const payload of [undefined, null, false, 37, 'setting', []]) {
      assertThrows(() => assertSetting(profile, payload));
    }
    for (
      const invalid of [
        undefined,
        null,
        false,
        37,
        'setting',
        [],
        {},
        { value: 37 },
        { key: 'other', value: 37 },
        { key: item.key },
        { key: item.key, value: null },
        { key: item.key, value: 38 },
        { key: item.key, value: '37' },
      ]
    ) {
      assertThrows(() =>
        assertSetting(
          profile,
          profile === 'current' ? { setting: invalid } : invalid,
        )
      );
    }
  }
});

Deno.test('production smoke: playlists retain identity, ownership and entries for each profile', () => {
  const saved: Saved = {
    userId: 'user-1',
    libraryId: 'library-1',
    songId: 'song-1',
    playlistId: 'playlist-1',
  };
  const playlist = {
    id: saved.playlistId,
    name: 'Production smoke',
    songCount: 1,
  };
  const old = {
    playlist: { ...playlist, owner: 'production-admin', trackIds: ['song-1'] },
  };
  const current = { playlist: { ...playlist, owner: { id: saved.userId } } };
  const entries = { songs: [{ id: saved.songId }] };
  assertPlaylist('v0.3.0', old, null, saved);
  assertPlaylist('current', current, entries, saved);
  assertThrows(() => assertPlaylist('current', old, entries, saved));
  assertThrows(() => assertPlaylist('v0.3.0', current, null, saved));
  for (
    const bad of [
      { id: 'another-playlist' },
      { name: 'changed' },
      { songCount: 0 },
      { owner: 'other' },
      { trackIds: [] },
      { trackIds: ['other-song'] },
    ]
  ) {
    assertThrows(() =>
      assertPlaylist(
        'v0.3.0',
        {
          playlist: { ...old.playlist, ...bad },
        },
        null,
        saved,
      )
    );
  }
  assertThrows(() =>
    assertPlaylist(
      'current',
      {
        playlist: { ...current.playlist, owner: { id: 'other-user' } },
      },
      entries,
      saved,
    )
  );
  for (
    const badEntries of [null, {}, { songs: [] }, {
      songs: [{ id: 'other-song' }],
    }]
  ) {
    assertThrows(() => assertPlaylist('current', current, badEntries, saved));
  }
});

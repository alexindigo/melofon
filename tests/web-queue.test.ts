import { assert, assertEquals, assertRejects } from '@std/assert';
import { playbackTitle } from '../web/src/client/players.ts';
import { createArtworkCache } from '../web/src/client/artwork-cache.ts';
import { resolveArtwork } from '../web/src/client/catalog-query.ts';
import type { Invalidations } from '../web/src/client/events.ts';
import {
  createQueue,
  enqueueBody,
  queueLabel,
  queueMovePosition,
  queueRows,
  queueWentOn,
} from '../web/src/client/queue.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type {
  QueueItem,
  QueuePage,
  Server,
  Song,
} from '../web/src/protocol/types.ts';
import {
  playbackFixture,
  settled,
  testPlayer,
} from './helpers/web-playback.ts';

const path = '/players/home/queue';
const first = `${path}?view=upNext&offset=0`;

Deno.test('Web playlist queue capture reads the complete household queue in order and fences versions', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const full = { ...page(), view: 'all' as const, total: 4, startIndex: 0 };
  const tail = {
    ...full,
    offset: 2,
    items: [
      { ...full.items[0], reference: { kind: 'station' as const, id: 'fm' } },
      {
        ...full.items[1],
        reference: { kind: 'url' as const, url: 'http://example.test/live' },
      },
    ],
  };
  const read = queue.captureSongs('home');
  const signal = new AbortController().signal;
  const collected = read(signal);
  fixture.take(`${path}?view=all&offset=0`).reply(full);
  await settled();
  fixture.take(`${path}?view=all&offset=2`).reply(tail);
  assertEquals(await collected, ['same', 'same']);
  const changed = read(signal);
  fixture.take(`${path}?view=all&offset=0`).reply(full);
  await settled();
  fixture.take(`${path}?view=all&offset=2`).reply({
    ...tail,
    version: full.version + 1,
  });
  await assertRejects(() => changed, Error, 'queue changed');
  fixture.api.advanceGeneration();
  await assertRejects(() => read(signal), DOMException, 'Session changed');
  assertEquals(fixture.calls.length, 0);
});

function queueFixture(features: string[] = []) {
  const fixture = playbackFixture();
  const covers = createArtworkCache(fixture);
  const queue = createQueue({
    ...fixture,
    server: () => ({ api: { version: 1, features } } as Server),
    covers,
    async readSong(id, signal) {
      const { data, url } = await fixture.api.request<{ song: Song }>(
        `/songs/${encodeURIComponent(id)}`,
        { signal },
      );
      return resolveArtwork(data.song, url);
    },
  });
  return { ...fixture, covers, queue };
}

function page(
  currentEntryId: string | null = 'current',
  version = 1,
): QueuePage {
  return {
    currentEntryId,
    version,
    view: 'upNext',
    startIndex: 2,
    total: 4,
    limit: 2,
    offset: 0,
    items: ['current', 'duplicate'].map((entryId, index) => ({
      entryId,
      kind: 'song',
      position: 2 + index,
      reference: { kind: 'song', id: 'same' },
    } as QueueItem)),
  };
}

Deno.test('Web queue moves use whole-queue positions at visible boundaries', () => {
  const rows = queueRows({
    ...page(),
    total: 12,
    items: [
      ...page().items,
      { ...page().items[1], entryId: 'last loaded', position: 8 },
    ],
  });
  assertEquals(queueMovePosition(rows, 0, 'up'), undefined);
  assertEquals(queueMovePosition(rows, 0, 'next'), undefined);
  assertEquals(queueMovePosition(rows, 0, 'down'), 8);
  assertEquals(queueMovePosition(rows, 1, 'next'), 3);
  assertEquals(queueMovePosition(rows, 1, 'up'), 3);
  assertEquals(queueMovePosition(rows, 1, 'down'), undefined);
  assertEquals(queueMovePosition([], 0, 'down'), undefined);
});

Deno.test('Web queue normalizes inline song artwork and leaves older rows to the artwork fallback', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const snapshot = page(null);
  const artwork = {
    url: '/music/api/v1/artwork/song%3Asame?v=one',
    version: 'one',
    width: 64,
    height: 64,
    thumbHash: null,
    dominantColor: '#123456',
  };
  const shown = queue.show('home');
  fixture.take(first).reply({
    ...snapshot,
    items: [
      { ...snapshot.items[0], song: { id: 'same', artwork } },
      {
        ...snapshot.items[1],
        song: { id: 'legacy' },
        reference: { kind: 'song', id: 'legacy' },
      },
    ],
  });
  await shown;
  const [inline, legacy] = queue.state.page!.items;
  assert(inline.kind === 'song' && legacy.kind === 'song');
  assertEquals(inline.song.artwork, {
    ...artwork,
    url: `http://melofon.home${artwork.url}`,
  });
  assertEquals(fixture.calls.length, 0);
  assertEquals(legacy.song.artwork, undefined);
  const fallback = queue.artwork(legacy.reference);
  fixture.take('/songs/legacy').reply({ song: { artwork } });
  assertEquals(await fallback, inline.song.artwork);
});

Deno.test('Web queue preserves later duplicates and plays intent inserts without a version', () => {
  assertEquals(queueRows(page()).map((row) => [row.entryId, row.position]), [[
    'duplicate',
    3,
  ]]);
  assertEquals(queueRows({ ...page(), view: 'all' }).length, 2);
  const player = testPlayer({ shuffleMethod: 'random' });
  assertEquals(queueLabel(player), 'Up next');
  assertEquals(queueLabel({ ...player, isShuffleEnabled: true }), 'Queue');
  const references = [{ kind: 'song' as const, id: 'same' }];
  for (
    const where of ['end', 'next', 'mix', { afterEntry: 'current' }] as const
  ) {
    assertEquals(enqueueBody(references, { where }, 3), { references, where });
  }
  assertEquals(enqueueBody(references, { where: { position: 5 } }, 3), {
    references,
    where: { position: 5 },
    expectedVersion: 3,
  });
  assertEquals(
    enqueueBody(references, { clear: true, startPlaying: true }, 3),
    { references, clear: true, startPlaying: true, expectedVersion: 3 },
  );
});

Deno.test('Web queue drops drifted pages including current-only changes; a drag goes on in the new queue', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const start = queue.show('home');
  fixture.take(first).reply(page());
  await start;
  queue.beginDrag('duplicate');
  assertEquals(queue.state.dragging, 'duplicate');
  const more = queue.more();
  fixture.take(`${path}?view=upNext&offset=2`).reply({
    ...page('new'),
    offset: 2,
    items: [],
  });
  await settled();
  fixture.take(first).reply(page('new'));
  await more;
  assertEquals(queue.state.dragging, 'duplicate');
  assertEquals(queue.state.page?.currentEntryId, 'new');
  fixture.reconnect();
  fixture.take(first).reply(page('new', 7));
  await settled();
  assertEquals(queue.state.page?.version, 7);
});

Deno.test('Web queue refresh publishes all loaded ranges together, even on the same snapshot', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const later = `${path}?view=upNext&offset=2`;
  const initial = page();
  const tail = {
    ...initial,
    offset: 2,
    items: initial.items.map((item, i) => ({
      ...item,
      entryId: `later-${i}`,
      position: item.position + 2,
    })),
  };
  function titled(data: QueuePage, title: string): QueuePage {
    const items = data.items.map((item) =>
      item.kind === 'song' ? { ...item, song: { ...item.song, title } } : item
    );
    return { ...data, items };
  }
  function titles() {
    return queue.state.page?.items.map((item) =>
      item.kind === 'song' ? item.song.title : playbackTitle(item)
    );
  }
  const start = queue.show('home');
  fixture.take(first).reply(titled(initial, 'old first'));
  await start;
  const more = queue.more();
  fixture.take(later).reply(titled(tail, 'old later'));
  await more;
  fixture.reconnect();
  fixture.take(first).reply(titled(initial, 'new first'));
  await settled();
  assertEquals(titles(), [
    'old first',
    'old first',
    'old later',
    'old later',
  ]);
  fixture.take(later).reply(titled(tail, 'new later'));
  await settled();
  assertEquals(titles(), [
    'new first',
    'new first',
    'new later',
    'new later',
  ]);

  queue.beginDrag('later-0');
  const refresh = queue.refresh();
  fixture.take(first).reply(titled(initial, 'partial'));
  await settled();
  fixture.take(later).reply({ ...tail, currentEntryId: 'duplicate' });
  await settled();
  assertEquals(queue.state.dragging, 'later-0');
  assertEquals(titles()?.[0], 'new first');
  const shrank = { ...initial, total: 2, currentEntryId: 'duplicate' };
  fixture.take(first).reply(titled(shrank, 'latest'));
  await refresh;
  assertEquals(queue.state.page?.currentEntryId, 'duplicate');
  assertEquals(titles(), ['latest', 'latest']);
  assertEquals(fixture.calls.length, 0);
});

Deno.test('Web queue versioned move and clear, ID-only delete, and a refused move keeps its rows and is not repeated', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const start = queue.show('home');
  fixture.take(first).reply(page());
  await start;
  queue.beginDrag('duplicate');
  const move = queue.move('duplicate', 4);
  const request = fixture.take(`${path}/items/duplicate`, 'PATCH');
  assertEquals(request.options.body, { position: 4, expectedVersion: 1 });
  request.reject(new ApiError(409, { code: 'queue_conflict' }));
  await settled();
  // The list decides if it is worth another try, and shows the message.
  assertEquals(queue.state.conflicted, false);
  assertEquals(queue.state.page?.version, 1);
  assertEquals(queue.state.dragging, 'duplicate');
  fixture.take(first).reply(page('current', 2));
  assertEquals(await move, 'conflict');
  assertEquals(fixture.calls.length, 0);
  const remove = queue.remove('duplicate');
  fixture.take(`${path}/items/duplicate`, 'DELETE').reply(undefined);
  await settled();
  fixture.take(first).reply(page('current', 3));
  await remove;
  const clear = queue.clear();
  fixture.take(`${path}?expectedVersion=3`, 'DELETE').reply(undefined);
  await settled();
  fixture.take(first).reply({ ...page(), total: 0, items: [] });
  await clear;
  assertEquals(fixture.calls.length, 0);
});

Deno.test('Web queue moves an entry with its rendered version and current entry; the current one has no drag', async () => {
  const fixture = queueFixture(['queue-move-relative']);
  const { queue } = fixture;
  const start = queue.show('home');
  const initial = page('current', 7);
  const target = { ...initial.items[1], entryId: 'target', position: 8 };
  initial.items.push(target);
  fixture.take(first).reply(initial);
  await start;
  assertEquals(queue.beginDrag('current'), false);
  assertEquals(queue.beginDrag('duplicate'), true);
  queue.cancelDrag();
  assertEquals(queue.state.dragging, null);
  const drop = queue.move('duplicate', target.position);
  const request = fixture.take(`${path}/items/duplicate`, 'PATCH');
  assertEquals(request.options.body, {
    position: 8,
    expectedVersion: 7,
    expectedCurrentEntryId: 'current',
  });
  request.reject(new ApiError(409, { code: 'queue_conflict' }));
  await settled();
  fixture.take(first).reply({ ...initial, version: 8 });
  assertEquals(await drop, 'conflict');
  assertEquals(queue.move('gone', 8), undefined);
  assertEquals(fixture.calls.length, 0);
});

Deno.test('Web queue went on only if another entry plays, not if somebody changed the order', () => {
  assertEquals(queueWentOn(page('a', 1), page('b', 1)), true);
  assertEquals(queueWentOn(page('a', 1), page('b', 2)), true);
  assertEquals(queueWentOn(page('a', 1), page('a', 2)), false);
  assertEquals(queueWentOn(page('a', 1), page('a', 1)), false);
  assertEquals(queueWentOn(page('a', 1), null), false);
  assertEquals(queueWentOn(null, page('a', 1)), false);

  const [item] = page().items;
  function rows(current: string, entries: string, view: 'upNext' | 'all') {
    const items = [...entries].map((entryId) => ({ ...item, entryId }));
    return { ...page(current), view, items };
  }
  for (
    const [view, before, now, expected] of [
      ['upNext', 'abcde', 'bcde', true],
      ['upNext', 'abcde', 'bcdef', true], // one more row is loaded
      ['upNext', 'abcde', 'bdce', false], // somebody swapped c and d
      ['all', 'abcde', 'abcde', true],
      ['all', 'abcde', 'bcde', true], // the played one is removed
      ['all', 'abcde', 'abdce', false],
    ] as const
  ) {
    assertEquals(
      queueWentOn(rows('a', before, view), rows('b', now, view)),
      expected,
      `${view} ${before} -> ${now}`,
    );
  }
});

for (const advertised of [false, true]) {
  Deno.test(`Web queue Move to next ${advertised ? 'uses the relative intent' : 'falls back to a versioned position'}`, async () => {
    const fixture = queueFixture(advertised ? ['queue-move-relative'] : []);
    const { queue } = fixture;
    const shown = queue.show('home');
    const initial = page(null, 7);
    fixture.take(first).reply(initial);
    await shown;
    const result = queue.move('duplicate', 2, 'next');
    const request = fixture.take(`${path}/items/duplicate`, 'PATCH');
    assertEquals(
      request.options.body,
      advertised ? { where: 'next' } : { position: 2, expectedVersion: 7 },
    );
    request.reply(undefined);
    await settled();
    fixture.take(first).reply(initial);
    assertEquals(await result, 'applied');
    assertEquals(fixture.calls.length, 0);
  });
}

for (const conflict of [false, true]) {
  Deno.test(`Web queue move waits for an invalidation that supersedes its ${conflict ? 'conflict' : 'success'} reread`, async () => {
    const fixture = queueFixture();
    const { queue } = fixture;
    const start = queue.show('home');
    const initial = page();
    const tail = {
      ...initial,
      offset: 2,
      items: [
        { ...initial.items[1], entryId: 'other', position: 4 },
        { ...initial.items[1], entryId: 'last', position: 5 },
      ],
    };
    fixture.take(first).reply(initial);
    await start;
    const more = queue.more();
    const later = `${path}?view=upNext&offset=2`;
    fixture.take(later).reply(tail);
    await more;
    const move = queue.move('duplicate', 4);
    const patch = fixture.take(`${path}/items/duplicate`, 'PATCH');
    if (conflict) patch.reject(new ApiError(409, { code: 'queue_conflict' }));
    else patch.reply(undefined);
    await settled();
    const oldRead = fixture.take(first);
    fixture.change({ queue: { ids: ['home'], aspects: [] } });
    const wsRead = fixture.take(first);
    assert(oldRead.options.signal?.aborted);
    oldRead.reply(initial);
    await settled();
    assert(
      queue.state.writing,
      'write settled while the socket read was pending',
    );

    wsRead.reply({
      ...initial,
      version: 2,
      items: [initial.items[0], { ...tail.items[0], position: 3 }],
    });
    await settled();
    assert(queue.state.writing, 'write settled before the loaded tail');
    fixture.take(later).reply({
      ...tail,
      version: 2,
      items: [{ ...initial.items[1], position: 4 }, tail.items[1]],
    });
    assertEquals(await move, conflict ? 'conflict' : 'applied');
    assertEquals(queue.state.writing, false);
    assertEquals(queueRows(queue.state.page).map((row) => row.entryId), [
      'other',
      'duplicate',
      'last',
    ]);
  });
}

Deno.test('Web queue artwork reuses catalog facts and reads visible station details at normal priority', async () => {
  const fixture = queueFixture();
  const { queue, covers } = fixture;
  covers.capture().song('known', null);
  assertEquals(await queue.artwork({ kind: 'song', id: 'known' }), null);
  const ref = { kind: 'station', id: '1' } as const;
  const pending = queue.artwork(ref);
  const request = fixture.take('/radio-stations/1');
  assertEquals(request.options.priority, 'normal');
  request.reply({ radioStation: { artwork: null } });
  assertEquals(await pending, null);
  assertEquals(await queue.artwork(ref), null);
  assertEquals(fixture.calls.length, 0);
});

Deno.test('Web queue reads an episode cover from its episode, never a station', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const ref = { kind: 'episode', id: 'episode-1' } as const;
  const pending = queue.artwork(ref);
  fixture.take('/podcast-episodes/episode-1').reply({
    episode: { artwork: { url: '/api/v1/artwork/podcast%3Ap?v=1' } },
  });
  const art = await pending;
  assertEquals(art?.url, 'http://melofon.home/api/v1/artwork/podcast%3Ap?v=1');
  assertEquals(await queue.artwork(ref), art);
  assertEquals(fixture.calls.length, 0);
});

function episodeRow(
  version: string,
  position = 2,
): Extract<QueueItem, { kind: 'episode' }> {
  return {
    entryId: `episode-${position}`,
    position,
    reference: { kind: 'episode', id: 'episode-1' },
    kind: 'episode',
    episode: {
      id: 'episode-1',
      podcastId: 'podcast-1',
      title: 'Episode',
      podcastTitle: 'Podcast',
      durationMs: 1000,
      artwork: {
        url: `/music/api/v1/artwork/podcast%3Apodcast-1?v=${version}`,
        version,
        width: null,
        height: null,
        thumbHash: null,
        dominantColor: null,
      },
    },
  };
}

function queueEpisodeCover(page: QueuePage | null) {
  const row = page?.items.find((item) => item.kind === 'episode');
  return row?.kind === 'episode' ? row.episode.artwork : null;
}

for (const ids of [['podcast-1'], '*'] satisfies (string[] | '*')[]) {
  Deno.test(`Web queue podcast covers refresh the whole retained window for ${ids}`, async () => {
    const f = queueFixture();
    const shown = f.queue.show('home');
    const initial = page(null);
    f.take(first).reply(initial);
    await shown;
    const more = f.queue.more();
    const later = `${path}?view=upNext&offset=2`;
    const tail = {
      ...initial,
      offset: 2,
      items: [episodeRow('old', 4), episodeRow('old', 5)],
    };
    f.take(later).reply(tail);
    await more;
    const oldCover = queueEpisodeCover(f.queue.state.page);
    assertEquals(oldCover?.version, 'old');
    f.change({});
    assertEquals(f.calls.length, 0);
    f.change({ podcasts: { ids, aspects: [] } });
    f.take(first).reply(initial);
    await settled();
    assertEquals(queueEpisodeCover(f.queue.state.page), oldCover);
    f.take(later).reply({
      ...tail,
      items: [episodeRow('fresh', 4), episodeRow('fresh', 5)],
    });
    await settled();
    assertEquals(f.queue.state.page?.items.length, 4);
    assertEquals(queueEpisodeCover(f.queue.state.page), {
      ...oldCover,
      version: 'fresh',
      url:
        'http://melofon.home/music/api/v1/artwork/podcast%3Apodcast-1?v=fresh',
    });
    assertEquals(f.calls.length, 0);
    f.queue.dispose();
  });
}

Deno.test('Web queue podcast covers do not read absent, pending, empty or song/web-only views', async () => {
  const f = queueFixture();
  const change = () => f.change({ podcasts: { ids: '*', aspects: [] } });
  change();
  assertEquals(f.calls.length, 0);
  const shown = f.queue.show('home');
  const pending = f.take(first);
  change();
  assertEquals(f.calls.length, 0);
  pending.reply(page(null));
  await shown;
  change();
  assertEquals(f.calls.length, 0);
  for (const kind of ['station', 'url'] as const) {
    const refresh = f.queue.refresh();
    f.take(first).reply({
      ...page(null),
      total: 1,
      items: [{
        entryId: kind,
        position: 0,
        kind,
        reference: kind === 'station'
          ? { kind, id: 'station-1' }
          : { kind, url: 'http://radio.test/live' },
        media: {
          title: 'Web',
          artistName: null,
          durationMs: null,
          mode: 'live',
          isSeekable: false,
          streamTitle: null,
        },
      }],
    });
    await refresh;
    change();
    assertEquals(f.calls.length, 0);
  }
  const refresh = f.queue.refresh();
  f.take(first).reply({ ...page(null), items: [], total: 0 });
  await refresh;
  change();
  assertEquals(f.calls.length, 0);
  const episode = f.queue.refresh();
  f.take(first).reply({ ...page(null), items: [episodeRow('old')], total: 1 });
  await episode;
  f.queue.show(null);
  change();
  assertEquals(f.calls.length, 0);
  f.queue.dispose();
});

for (const transition of ['selection', 'hidden', 'session'] as const) {
  Deno.test(`Web queue podcast covers discard a refresh after ${transition} changes`, async () => {
    const f = queueFixture();
    const initial = { ...page(null), items: [episodeRow('old')], total: 1 };
    const shown = f.queue.show('home');
    f.take(first).reply(initial);
    await shown;
    f.change({ podcasts: { ids: '*', aspects: [] } });
    const stale = f.take(first);
    if (transition === 'hidden') {
      f.queue.show(null);
      assertEquals(stale.options.signal?.aborted, true);
    } else {
      if (transition === 'session') f.api.advanceGeneration();
      const id = transition === 'selection' ? 'kitchen' : 'home';
      const switched = f.queue.show(id);
      assertEquals(stale.options.signal?.aborted, true);
      f.take(`/players/${id}/queue?view=upNext&offset=0`).reply({
        ...initial,
        items: [episodeRow('new-selection')],
      });
      await switched;
    }
    stale.reply({ ...initial, items: [episodeRow('stale')] });
    await settled();
    assertEquals(
      queueEpisodeCover(f.queue.state.page)?.version ?? null,
      transition === 'hidden' ? null : 'new-selection',
    );
    assertEquals(f.queue.state.error, null);
    assertEquals(f.calls.length, 0);
    f.queue.dispose();
  });
}

Deno.test('Web queue podcast covers keep the newest invalidation result', async () => {
  const f = queueFixture();
  const initial = { ...page(null), items: [episodeRow('old')], total: 1 };
  const shown = f.queue.show('home');
  f.take(first).reply(initial);
  await shown;
  f.change({ podcasts: { ids: ['podcast-1'], aspects: [] } });
  const stale = f.take(first);
  f.change({ podcasts: { ids: '*', aspects: [] } });
  const latest = f.take(first);
  assertEquals(stale.options.signal?.aborted, true);
  latest.reply({ ...initial, items: [episodeRow('latest')] });
  await settled();
  stale.reply({ ...initial, items: [episodeRow('stale')] });
  await settled();
  assertEquals(queueEpisodeCover(f.queue.state.page)?.version, 'latest');
  assertEquals(f.calls.length, 0);
  f.queue.dispose();
});

for (
  const [kind, path, key, changes] of [
    ['song', '/songs/1', 'song', {
      libraries: { ids: '*', aspects: ['catalog'] },
    }],
    ['station', '/radio-stations/1', 'radioStation', {
      'radio-stations': { ids: '*', aspects: [] },
    }],
  ] satisfies [
    kind: 'song' | 'station',
    path: string,
    key: string,
    changes: Invalidations,
  ][]
) {
  Deno.test(`Web queue drops ${kind} artwork completed after invalidation`, async () => {
    const fixture = queueFixture();
    const { queue } = fixture;
    const ref = { kind, id: '1' } as const;
    const older = queue.artwork(ref);
    const old = fixture.take(path);
    fixture.change(changes);
    const latest = queue.artwork(ref);
    const fresh = fixture.take(path);
    const reply = (version: string) => ({
      [key]: {
        artwork: {
          url: `cover?v=${version}`,
          version,
        },
      },
    });
    fresh.reply(reply('new'));
    assertEquals((await latest)?.version, 'new');
    old.reply(reply('old'));
    assertEquals(await older, null);
    assertEquals((await queue.artwork(ref))?.version, 'new');
    assertEquals(fixture.calls.length, 0);
  });
}

Deno.test('Web queue copy add is an intent; replace checks the destination version and never retries', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const start = queue.show('home');
  fixture.take(first).reply(page());
  await start;

  const add = queue.copyAdd('other room', { where: 'next' });
  const addCall = fixture.take(`${path}/copy/add`, 'POST');
  assertEquals(addCall.options.body, {
    targetPlayerId: 'other room',
    where: 'next',
  });
  addCall.reply(undefined);
  await settled();
  fixture.take(first).reply(page());
  assertEquals(await add, 'applied');
  assertEquals(queue.copyAdd('home'), undefined);
  assertEquals(queue.copyReplace('home', 1), undefined);

  const version = queue.copyTargetVersion('other room');
  fixture.take('/players/other%20room/queue?view=all&limit=1').reply(
    page('r', 9),
  );
  const replace = queue.copyReplace('other room', await version, false);
  const replaceCall = fixture.take(`${path}/copy/replace`, 'POST');
  assertEquals(replaceCall.options.body, {
    targetPlayerId: 'other room',
    startPlaying: false,
    expectedVersion: 9,
  });
  replaceCall.reject(new ApiError(409, { code: 'queue_conflict' }));
  await settled();
  fixture.take(first).reply(page());
  assertEquals(await replace, 'conflict');
  assert(queue.state.conflicted);
  assertEquals(fixture.calls.length, 0);
});

Deno.test('Web queue ignores a copy completion after switching source players', async () => {
  const fixture = queueFixture();
  const { queue } = fixture;
  const start = queue.show('home');
  fixture.take(first).reply(page());
  await start;
  const pending = queue.copyReplace('destination', 3);
  const request = fixture.take(`${path}/copy/replace`, 'POST');
  const switched = queue.show('another');
  fixture.take('/players/another/queue?view=upNext&offset=0').reply(
    page('new', 7),
  );
  await switched;
  request.reply(undefined);
  assertEquals(await pending, undefined);
  assertEquals(queue.state.page?.version, 7);
  assertEquals(fixture.calls.length, 0);
});

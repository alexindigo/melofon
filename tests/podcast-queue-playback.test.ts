import { assert, assertEquals } from '@std/assert';
import { exact, until } from './helpers/concurrent-playback.ts';
import { episodeFixture } from './helpers/episode-playback.ts';
import { mixCrossfade } from '../src/playback-mix.ts';
import { pcmOrigin } from '../src/pcm-origin.ts';
import type { CrossfadeRecord } from '../src/playback-mix.ts';
import { rawSql } from '../src/store/testing.ts';

function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `episode queue: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}

function joined(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
const pcm = (wav: Uint8Array, startMs = 0) =>
  wav.subarray(44 + Number(pcmOrigin({ startMs })) * 4);

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

test('song, episode and song play exactly in order and record no listens', async () => {
  const t = await episodeFixture([44100 + 353, 30000 + 351], [40000 + 77]);
  try {
    const { songs: [first, last], episodes: [episode], f } = t;
    const added = await t.add([first, episode, last]);
    const row = added.items[1];
    assertEquals(row.reference, episode);
    assertEquals(row.kind, 'episode');
    assert(
      row.episode.artwork.url.startsWith(
        `/api/v1/artwork/${encodeURIComponent(`podcast:${t.channel.id}`)}?v=`,
      ),
    );
    delete row.episode.artwork;
    assertEquals(row.episode, {
      id: episode.id,
      title: 'Episode 1',
      podcastId: t.channel.id,
      podcastTitle: 'Test Show',
      durationMs: Math.round(40077 / 44.1),
    });
    await f.server.call('/players/1/play', 'POST', {});
    await t.stopped();
    exact(
      t.played(),
      joined(pcm(f.waves[0]), pcm(t.audio[0]), pcm(f.waves[1])),
    );
    const q = rawSql(f.server.f.store);
    for (const table of ['listens', 'now_playing']) {
      assertEquals(
        await q.all(`SELECT * FROM ${table}`),
        [],
        `${table} stays empty`,
      );
    }
    await f.libraryProof();
  } finally {
    await t.close();
  }
});

test('crossfade skips both episode boundaries and still joins two songs', async () => {
  const records: CrossfadeRecord[] = [];
  const t = await episodeFixture([44100 + 353, 30000 + 351], [40000 + 77], {
    crossfadeObserved: (playerId, record) => {
      if (playerId === 1) records.push(record);
    },
  });
  try {
    const { songs: [first, last], episodes: [episode], f } = t;
    const crossfadeMs = 200;
    await f.server.call('/players/1', 'PATCH', { crossfadeMs });
    await t.add([first, episode, last, first]);
    await f.server.call('/players/1/play', 'POST', {});
    await t.stopped();
    const overlap = 44.1 * crossfadeMs * 4;
    const ending = pcm(f.waves[1]), next = pcm(f.waves[0]);
    exact(
      t.played(),
      joined(
        pcm(f.waves[0]),
        pcm(t.audio[0]),
        ending.subarray(0, -overlap),
        mixCrossfade(ending.subarray(-overlap), next.subarray(0, overlap)),
        next.subarray(overlap),
      ),
    );
    assertEquals(
      records.filter((record) => record.appliedFrames > 0n).length,
      1,
    );
  } finally {
    await t.close();
  }
});

test('seek plays the exact audio from the requested position', async () => {
  const t = await episodeFixture([4410, 4410], [44100 * 3]);
  try {
    const { episodes: [episode], f } = t;
    await t.add([episode]);
    await f.server.call('/players/1/seek', 'POST', { positionMs: 1500 });
    await t.stopped();
    exact(t.played(), pcm(t.audio[0], 1500));
  } finally {
    await t.close();
  }
});

test('pause keeps the exact position and play continues from it', async () => {
  const t = await episodeFixture([4410, 4410], [44100 * 6]);
  try {
    const { episodes: [episode], f } = t;
    await t.add([episode]);
    await f.server.call('/players/1/play', 'POST', {});
    await until(() => t.state().itemProgressMs > 500);
    await f.server.call('/players/1/pause', 'POST', {});
    // Pause answers at once; the sink reports the exact position after that.
    const exactMs = () => {
      const cutoff = f.traces[0].cutoffs[0]?.progress;
      return cutoff && Math.floor(Number(cutoff.sourceFrames) * 1000 / 44100);
    };
    await until(() => t.state().itemProgressMs === exactMs());
    const { player } = await f.server.call('/players/1');
    assertEquals(player.state, 'paused');
    assertEquals([player.current.kind, player.current.episode.title], [
      'episode',
      'Episode 1',
    ]);
    assertEquals(player.durationMs, 6000);
    assertEquals(player.capabilities, { isLive: false, isSeekable: true });
    assertEquals(player.positionMs, exactMs());
    await f.server.call('/players/1/play', 'POST', {});
    await t.stopped();
    exact(t.played(), pcm(t.audio[0], player.positionMs));
  } finally {
    await t.close();
  }
});

test('a restart restores the entry, its position and the audio from there', async () => {
  let ready = Promise.withResolvers<void>();
  ready.resolve();
  const t = await episodeFixture([4410, 4410], [44100 * 6], {
    beforeRecordReply: () => ready.promise,
  });
  try {
    const { songs: [song], episodes: [episode], f } = t;
    await t.add([song, episode]);
    const { items } = f.players.get(1).queueView();
    await f.server.call('/players/1/play', 'POST', {});
    await until(() =>
      t.state().current?.id === items[1].id && t.state().itemProgressMs > 2500
    );
    ready = Promise.withResolvers<void>();
    await f.restart();
    const { player } = await f.server.call('/players/1');
    assertEquals(player.state, 'playing');
    assertEquals(player.current.entryId, String(items[1].id));
    assertEquals(player.current.episode.title, 'Episode 1');
    // Like a song, the saved position can trail by the one-second save tick.
    assert(player.positionMs > 1000 && player.positionMs < 6000);
    ready.resolve();
    await t.stopped();
    exact(
      t.played(),
      pcm(t.audio[0], player.positionMs),
    );
  } finally {
    ready.resolve();
    await t.close();
  }
});

for (const change of ['delete', 'replace'] as const) {
  test(`${change} during playback waits for the playing copy`, async () => {
    const t = await episodeFixture([4410, 4410], [44100 * 8]);
    try {
      const { episodes: [episode], f } = t;
      const old = await t.path(episode.id);
      const before = t.audio[0];
      await t.add([episode]);
      await f.server.call('/players/1/play', 'POST', {});
      await until(() => t.state().itemProgressMs > 0);
      if (change === 'delete') await t.podcasts.deleteEpisode(episode.id);
      else {
        t.audio[0] = t.audio[0].slice();
        t.audio[0].fill(7, 44);
        await t.download(episode.id);
        await t.podcasts.idle();
      }
      assertEquals(t.state().state, 'play');
      assert(await exists(old), 'the playing copy keeps its file');
      await t.stopped();
      exact(t.played(), pcm(before));
      await until(async () => !await exists(old));
      assertEquals(
        await t.podcasts.hasEpisodeCopy(episode.id),
        change === 'replace',
      );
      if (change === 'replace') {
        await f.server.call('/players/1/play', 'POST', {});
        await until(() => t.state().itemProgressMs > 0);
        await t.stopped();
        const replacement = pcm(t.audio[0]);
        exact(t.played().subarray(-replacement.length), replacement);
      }
    } finally {
      await t.close();
    }
  });
}

for (const command of ['next', 'stop', 'remove', 'close'] as const) {
  test(`${command} releases the playing copy`, async () => {
    const t = await episodeFixture([44100, 4410], [44100 * 8]);
    try {
      const { songs: [song], episodes: [episode], f } = t;
      const old = await t.path(episode.id);
      const { items: [entry] } = await t.add([episode, song]);
      await f.server.call('/players/1/play', 'POST', {});
      await until(() => t.state().itemProgressMs > 0);
      await t.podcasts.deleteEpisode(episode.id);
      assert(await exists(old), 'playback still holds the copy');
      if (command === 'close') await f.server.close();
      else if (command === 'remove') {
        await f.server.call(
          `/players/1/queue/items/${entry.entryId}`,
          'DELETE',
        );
      } else await f.server.call(`/players/1/${command}`, 'POST', {});
      await until(async () => !await exists(old));
      if (command === 'close') await f.restart();
    } finally {
      await t.close();
    }
  });
}

test('an unknown or missing episode adds nothing', async () => {
  const t = await episodeFixture([4410, 4410], [4410]);
  try {
    const { songs: [song], episodes: [episode, missing], f } = t;
    await t.add([episode]);
    const before = f.players.get(1).queueView();
    const { credential } = await f.server.f.login('bearer');
    for (
      const [reference, status, code] of [
        [missing, 409, 'episode_not_downloaded'],
        [{ kind: 'episode', id: 'episode-unknown' }, 404, 'missing_reference'],
        [{ kind: 'episode', id: song.id }, 404, 'missing_reference'],
      ] as const
    ) {
      const response = await f.server.f.json(
        '/api/v1/players/1/queue/items',
        'POST',
        { references: [song, reference], clear: true, startPlaying: true },
        credential,
      );
      assertEquals([response.status, (await response.json()).code], [
        status,
        code,
      ]);
      assertEquals(f.players.get(1).queueView(), before);
    }
  } finally {
    await t.close();
  }
});

for (const kind of ['song', 'episode'] as const) {
  test(`${kind} whose file is gone pauses at its turn and next goes on`, async () => {
    const t = await episodeFixture([44100 + 353, 30000 + 351], [4410]);
    try {
      const { songs: [first, second], episodes: [episode], f } = t;
      const gone = kind === 'song' ? second : episode;
      const { items } = await t.add([first, gone, first]);
      if (kind === 'song') await Deno.remove(f.paths[1]);
      else await t.podcasts.deleteEpisode(episode.id);
      await f.server.call('/players/1/play', 'POST', {});
      await until(() => t.state().state !== 'play');
      const { player } = await f.server.call('/players/1');
      assertEquals(
        [player.state, player.positionMs, player.current.entryId],
        ['paused', 0, items[1].entryId],
      );
      assertEquals(f.players.get(1).queueView().items.length, 3);
      await f.restart();
      const { player: restored } = await f.server.call('/players/1');
      assertEquals([
        restored.state,
        restored.positionMs,
        restored.current.entryId,
      ], ['paused', 0, items[1].entryId]);
      assertEquals(
        f.players.get(1).queueView().items.map(({ id }) => String(id)),
        items.map(({ entryId }: { entryId: string }) => entryId),
      );
      await f.server.call('/players/1/next', 'POST', {});
      const { player: after } = await f.server.call('/players/1');
      assertEquals([after.state, after.current.entryId], [
        'playing',
        items[2].entryId,
      ]);
      // Only the sink's completion of the last song ends the queue.
      await until(() => t.state().itemProgressMs > 0);
      await t.stopped();
    } finally {
      await t.close();
    }
  });
}

for (const kind of ['song', 'episode'] as const) {
  test(`appending at the end of a ${kind} keeps the episode boundary plain`, async () => {
    const t = await episodeFixture([44100 * 4, 4410], [44100 * 4]);
    try {
      const { songs: [song], episodes: [episode], f } = t;
      const first = kind === 'song' ? song : episode;
      const last = kind === 'song' ? episode : song;
      const songAudio = pcm(f.waves[0]), episodeAudio = pcm(t.audio[0]);
      await f.server.call('/players/1', 'PATCH', { crossfadeMs: 500 });
      await t.add([first]);
      const original = f.players.get(1).queueView().items[0].id;
      await f.server.call('/players/1/play', 'POST', {});
      await until(() =>
        f.traces.some((trace) =>
          trace.ports.has(f.receivers[0].port) && trace.seals.length > 0
        )
      );
      const trace = f.traces.find((trace) =>
        trace.ports.has(f.receivers[0].port)
      )!;
      assertEquals(trace.seals[0].target, 176400n);
      assertEquals(
        (await trace.native.pollCompletion(trace.seals[0]))?.status,
        'pending',
      );
      assertEquals(trace.completions, [], 'sealed input still awaits playout');
      const state = t.state();
      assertEquals([state.state, state.current?.id], ['play', original]);
      await t.add([last]);
      await t.stopped();
      exact(
        t.played(),
        kind === 'song'
          ? joined(songAudio, episodeAudio)
          : joined(episodeAudio, songAudio),
      );
      assertEquals(
        f.players.get(1).queueView().items.map(({ reference }) => reference),
        [first, last],
      );
    } finally {
      await t.close();
    }
  });
}

test('speakers and OwnTone show the podcast and its cover without a path', async () => {
  const t = await episodeFixture([44100, 4410], [44100 * 5], {
    hats: {
      layersRoot: 'layers',
      extraPorts: 1,
      env: ([port]) => ({ MELOFON_LISTEN_owntone: `${port},${port}` }),
    },
  });
  try {
    const { songs: [song], episodes: [episode, missing], f, channel } = t;
    const base = `http://melofon.home:${f.server.f.extraPorts[0]}`;
    const send = (path: string, method = 'GET') =>
      fetch(`${base}${path}`, { method });
    const read = async (path: string) => {
      const response = await send(path);
      const text = await response.text();
      assertEquals(response.status, 200, `${path}: ${text}`);
      return JSON.parse(text);
    };
    const cover = async (path: string) => {
      const response = await send(path);
      const bytes = new Uint8Array(await response.arrayBuffer());
      assertEquals([response.status, response.headers.get('content-type')], [
        200,
        'image/jpeg',
      ]);
      assertEquals(bytes, t.picture);
    };
    await t.add([episode]);
    await f.server.call('/players/1/play', 'POST', {});
    await until(() => t.state().itemProgressMs > 0);

    const { items: [item] } = await read('/api/queue');
    const uri = `library:episode:${episode.id}`;
    assertEquals(item, {
      id: item.id,
      position: 0,
      title: 'Episode 1',
      artist: 'Test Show',
      artist_sort: 'Test Show',
      album: 'Test Show',
      album_sort: 'Test Show',
      length_ms: 5000,
      media_kind: 'podcast',
      data_kind: 'file',
      uri,
      artwork_url: `./artwork/podcast/${channel.id}`,
    });
    const player = await read('/api/player');
    assertEquals([player.state, player.item_id, player.item_length_ms], [
      'play',
      item.id,
      5000,
    ]);
    await cover(item.artwork_url.slice(1));
    await cover('/artwork/nowplaying');
    const other = await send(`/artwork/podcast/${song.id}`);
    assertEquals([other.status, await other.text()], [404, '']);

    const { parameters } = f.receivers[0].sessions[0];
    const image = parameters.find((p) => p.contentType === 'image/jpeg');
    assertEquals(image?.body, t.picture);
    const tags = parameters.find((p) =>
      p.contentType === 'application/x-dmap-tagged'
    );
    const shown = new TextDecoder().decode(tags?.body);
    assert(shown.includes('Episode 1') && shown.includes('Test Show'));

    // Home Assistant clears the queue for an announcement and replays URIs.
    const before = f.players.get(1).queueView();
    const add = (value: string) =>
      send(`/api/queue/items/add?clear=true&uris=${value}`, 'POST');
    for (const id of [missing.id, 'episode-unknown']) {
      const refused = await add(`library:episode:${id}`);
      assertEquals([refused.status, await refused.text()], [404, '']);
      assertEquals(f.players.get(1).queueView(), before);
    }
    const restored = await add(uri);
    assertEquals(restored.status, 200);
    assertEquals((await restored.json()).items[0].uri, uri);
    assertEquals(f.players.get(1).queueView().items[0].reference, episode);
  } finally {
    await t.close();
  }
});

import { assertEquals } from '@std/assert';
import { createEpisodePlayback } from '../web/src/client/episode-playback.ts';
import type { Episode, Podcast } from '../web/src/protocol/types.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const podcast: Pick<Podcast, 'id' | 'title'> = { id: 'show', title: 'Show' };
const episode = (id: string, status: Episode['status'] = 'new'): Episode => ({
  id,
  podcastId: 'show',
  status,
  title: id,
  streamUrl: status === 'completed' ? `/api/v1/${id}/stream` : null,
} as Episode);

Deno.test('episode admission marks only freshly read download-ready details for resume reuse', async () => {
  const f = playbackFixture();
  const details: { id: string; fresh: boolean }[] = [];
  const pending = createEpisodePlayback({
    events: f.events,
    capture: () => ({
      id: 'local',
      play(value, _podcast, _signal, fresh) {
        details.push({ id: value.id, fresh: !!fresh });
        return Promise.resolve();
      },
    }),
    download: () => Promise.resolve(),
    read: (id) => Promise.resolve(episode(id, 'completed')),
    reportError(error) {
      throw error;
    },
  });
  await pending.play(episode('ready', 'completed'), podcast);
  await pending.play(episode('download'), podcast);
  assertEquals(details, [
    { id: 'ready', fresh: false },
    { id: 'download', fresh: true },
  ]);
  pending.dispose();
});

function fixture() {
  const f = playbackFixture();
  let player = 'local';
  const played: string[] = [],
    downloaded: string[] = [],
    errors: unknown[] = [];
  const rows = new Map<string, Episode>();
  let read: ((id: string) => Promise<Episode>) | undefined;
  const pending = createEpisodePlayback({
    events: f.events,
    capture: () => {
      const id = player;
      return {
        id,
        play(value) {
          played.push(`${id}:${value.id}`);
          return Promise.resolve();
        },
      };
    },
    download(id) {
      downloaded.push(id);
      rows.set(id, episode(id, 'downloading'));
      return Promise.resolve();
    },
    read: (id) => read ? read(id) : Promise.resolve(rows.get(id)!),
    reportError: (error) => errors.push(error),
  });
  async function status(value: Episode) {
    rows.set(value.id, value);
    f.change({ 'podcast-episodes': { ids: [value.id], aspects: [] } });
    await settled();
    await settled();
  }
  return {
    pending,
    played,
    downloaded,
    errors,
    rows,
    status,
    reconnect: f.reconnect,
    setPlayer(id: string) {
      player = id;
    },
    holdRead(value: (id: string) => Promise<Episode>) {
      read = value;
    },
  };
}

Deno.test('episode Play downloads first, follows status, and publishes exactly once', async () => {
  const f = fixture();
  await f.pending.play(episode('one'), podcast);
  assertEquals(f.downloaded, ['one']);
  assertEquals([...f.pending.state.episodes], ['one']);
  assertEquals(f.played, []);
  await f.status(episode('one', 'completed'));
  await f.status(episode('one', 'completed'));
  assertEquals(f.played, ['local:one']);
  assertEquals([...f.pending.state.episodes], []);
  f.pending.dispose();
});

Deno.test('pending Play is player-bound and cancellation waits for download admission', async () => {
  const f = playbackFixture();
  const accepted = Promise.withResolvers<void>();
  let plays = 0;
  const pending = createEpisodePlayback({
    capture: () => ({
      id: 'home',
      play() {
        plays++;
        return Promise.resolve();
      },
    }),
    events: f.events,
    download: () => accepted.promise,
    read: () => Promise.resolve(episode('one', 'completed')),
    reportError(error) {
      throw error;
    },
  });
  const request = pending.play(episode('one'), podcast);
  let cancelled = false;
  const cancel = pending.cancelEpisode('one').then(() => cancelled = true);
  await settled();
  assertEquals(cancelled, false);
  assertEquals([...pending.state.episodes], []);
  accepted.resolve();
  await Promise.all([request, cancel]);
  assertEquals(plays, 0);
  pending.dispose();
});

Deno.test('episode Play uses a downloaded copy immediately or joins an existing download', async () => {
  const f = fixture();
  await f.pending.play(episode('ready', 'completed'), podcast);
  f.rows.set('busy', episode('busy', 'downloading'));
  await f.pending.play(episode('busy', 'downloading'), podcast);
  assertEquals(f.downloaded, []);
  assertEquals(f.played, ['local:ready']);
  await f.status(episode('busy', 'completed'));
  assertEquals(f.played, ['local:ready', 'local:busy']);
  f.pending.dispose();
});

Deno.test('only the last episode pressed starts, without cancelling the first download', async () => {
  const f = fixture();
  await f.pending.play(episode('one'), podcast);
  await f.pending.play(episode('two'), podcast);
  assertEquals([...f.pending.state.episodes], ['two']);
  await f.status(episode('one', 'completed'));
  await f.status(episode('two', 'completed'));
  assertEquals(f.downloaded, ['one', 'two']);
  assertEquals(f.played, ['local:two']);
  f.pending.dispose();
});

for (
  const action of [
    'cancel',
    'pause',
    'reload',
    'close',
    'error',
    'deleted',
  ] as const
) {
  Deno.test(`episode download cannot start after ${action}`, async () => {
    const f = fixture();
    await f.pending.play(episode('one'), podcast);
    if (action === 'cancel') f.pending.cancelEpisode('one');
    if (action === 'pause') f.pending.cancelPlayer('local');
    if (action === 'reload') f.pending.reset();
    if (action === 'close') f.pending.dispose();
    if (action === 'error' || action === 'deleted') {
      await f.status(episode('one', action));
    }
    await f.status(episode('one', 'completed'));
    assertEquals(f.played, []);
    assertEquals([...f.pending.state.episodes], []);
    assertEquals(f.errors.length, action === 'error' ? 1 : 0);
    f.pending.dispose();
  });
}

Deno.test('a late status read cannot revive a cancelled episode Play', async () => {
  const f = fixture();
  const late = Promise.withResolvers<Episode>();
  f.holdRead(() => late.promise);
  const playing = f.pending.play(episode('one'), podcast);
  await settled();
  f.pending.cancelPlayer('local');
  late.resolve(episode('one', 'completed'));
  await playing;
  assertEquals(f.played, []);
  f.pending.dispose();
});

Deno.test('episode Play captures each player independently', async () => {
  const f = fixture();
  await f.pending.play(episode('one'), podcast);
  f.setPlayer('home');
  await f.pending.play(episode('two'), podcast);
  f.setPlayer('another');
  f.pending.cancelPlayer('local');
  await f.status(episode('one', 'completed'));
  await f.status(episode('two', 'completed'));
  assertEquals(f.played, ['home:two']);
  f.pending.dispose();
});

Deno.test('episode readiness survives a coalesced status event and reconnect', async () => {
  const f = fixture();
  const late = Promise.withResolvers<Episode>();
  let first = true;
  f.holdRead((id) => {
    if (!first) return Promise.resolve(f.rows.get(id)!);
    first = false;
    return late.promise;
  });
  const playing = f.pending.play(episode('one'), podcast);
  await settled();
  await f.status(episode('one', 'completed'));
  late.resolve(episode('one', 'downloading'));
  await playing;
  assertEquals(f.played, ['local:one']);
  await f.pending.play(episode('two'), podcast);
  f.rows.set('two', episode('two', 'completed'));
  f.reconnect();
  await settled();
  await settled();
  assertEquals(f.played, ['local:one', 'local:two']);
  f.pending.dispose();
});

for (const failing of ['download', 'read', 'play'] as const) {
  Deno.test(`episode ${failing} failure releases pending intent and reports once`, async () => {
    const f = playbackFixture();
    const errors: unknown[] = [];
    const failure = new Error(failing);
    const pending = createEpisodePlayback({
      events: f.events,
      capture: () => ({
        id: 'home',
        play: () => Promise.reject(failure),
      }),
      download: () =>
        failing === 'download' ? Promise.reject(failure) : Promise.resolve(),
      read: () =>
        failing === 'read'
          ? Promise.reject(failure)
          : Promise.resolve(episode('one', 'completed')),
      reportError: (error) => errors.push(error),
    });
    await pending.play(episode('one'), podcast);
    assertEquals(errors, [failure]);
    assertEquals([...pending.state.episodes], []);
    pending.dispose();
  });
}

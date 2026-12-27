// Saved songs which the catalog does not know before the first scan: the
// queue plays without them, saves them in their places, and takes them back.
import { assert, assertEquals } from '@std/assert';
import { createLibrary, type SongRow } from '../src/library.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPersistence } from '../src/persistence.ts';
import { createPlayback } from '../src/playback.ts';
import { createPlayer, planRestore } from '../src/player.ts';
import { openStore } from '../src/store/index.ts';
import { songQueue, songResolver, stopped } from './helpers/queue.ts';

const song = (id: string): SongRow => ({
  id,
  path: `/music/${id}.mp3`,
  fileName: id,
  libraryId: null,
  libraryPath: null,
  title: id,
  albumId: null,
  albumName: null,
  albumFolderName: null,
  artistId: null,
  artistName: 'Artist',
  track: 1,
  disc: 1,
  durationMs: 180_000,
  size: 1,
  genre: null,
  year: null,
  firstSeenMs: null,
  isVideo: false,
  suffix: 'mp3',
  contentType: 'audio/mpeg',
});

/** A player restored from the queue a b c d (entries 1 to 4), stopped at c,
 * while the catalog knows only the given songs. */
async function restored(
  known: string[],
  targets?: Parameters<typeof createPlayback>[0]['targets'],
) {
  const dir = await Deno.makeTempDir({ prefix: 'withheld-' });
  const store = await openStore(dir);
  const persistence = createPersistence(store);
  const player = createPlayer();
  const catalog = new Set(known);
  const resolve = songResolver((id) =>
    Promise.resolve(catalog.has(id) ? song(id) : null)
  );
  const playback = createPlayback({
    player,
    nowPlaying: createNowPlaying(store),
    library: createLibrary(store),
    cfg: {},
    persistence,
    resolveQueueReference: resolve,
    targets,
  });
  const snapshot = await planRestore({
    queue: songQueue(['a', 'b', 'c', 'd']),
    saved: {
      ...stopped,
      state: 'pause',
      currentIndex: 2,
      positionMs: 7000,
      updatedAtMs: 0,
    },
    resolve,
    nowMs: 0,
    maxAgeMs: 0,
    selectedOutputPresent: true,
    scanned: false,
  });
  assert(snapshot);
  await playback.restore(snapshot);
  const place = () => {
    const { state, current, itemProgressMs } = playback.playerView();
    return [state, current?.id, itemProgressMs];
  };
  return {
    playback,
    player,
    catalog,
    place,
    queued: () => playback.queueView().items.map(({ id }) => id),
    async saved() {
      await persistence.drain();
      const { items } = await store.playback.loadQueue(1);
      const state = await store.playback.loadPlayerState(1);
      const index = state?.currentIndex ?? null;
      return {
        items: items.map(({ id }) => id),
        current: index === null ? null : items[index].id,
        positionMs: state?.positionMs,
      };
    },
    async [Symbol.asyncDispose]() {
      await playback.close();
      await persistence.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('playback returns to its place in a song which the scan found', async () => {
  await using t = await restored(['a', 'd']);
  assertEquals(t.queued(), [1, 4]);
  assertEquals(t.place(), ['pause', 4, 0]);
  const everything = { items: [1, 2, 3, 4], current: 3, positionMs: 7000 };
  assertEquals(await t.saved(), everything);
  t.catalog.add('b').add('c');
  await t.playback.returnWithheld();
  assertEquals(t.queued(), [1, 2, 3, 4]);
  assertEquals(t.place(), ['pause', 3, 7000]);
  assertEquals(await t.saved(), everything);
});

Deno.test('a queue used during the scan keeps its music and its changes', async () => {
  await using t = await restored(['a', 'd']);
  await t.playback.play();
  await t.playback.queueAdd([song('e')]);
  await t.playback.queueRemove(1);
  assertEquals(t.queued(), [4, 5]);
  assertEquals((await t.saved()).items, [2, 3, 4, 5]);
  assertEquals((await t.saved()).current, 4);
  const { generation } = t.playback.playerView();
  t.catalog.add('b').add('c');
  await t.playback.returnWithheld();
  assertEquals(t.queued(), [2, 3, 4, 5]);
  const view = t.playback.playerView();
  assertEquals([view.state, view.current?.id], ['play', 4]);
  assertEquals(view.generation, generation);
  assertEquals((await t.saved()).current, 4);
});

Deno.test('a song which the scan did not find either leaves the saved queue', async () => {
  await using t = await restored(['a', 'd']);
  t.catalog.add('b');
  await t.playback.returnWithheld();
  assertEquals(t.queued(), [1, 2, 4]);
  assertEquals(t.place(), ['pause', 4, 0]);
  assertEquals((await t.saved()).items, [1, 2, 4]);
});

Deno.test('clearing or replacing the queue gives up the songs it waited for', async () => {
  for (const replace of [false, true]) {
    await using t = await restored(['a', 'd']);
    if (replace) await t.playback.queueAdd([song('e')], { clear: true });
    else t.playback.queueClear();
    t.catalog.add('b').add('c');
    await t.playback.returnWithheld();
    const left = replace ? [5] : [];
    assertEquals(t.queued(), left);
    assertEquals((await t.saved()).items, left);
  }
});

Deno.test('clearing what comes next gives up only the songs behind the current one', async () => {
  // Entry 2 waits before the current one, entry 4 behind it.
  await using t = await restored(['a', 'c']);
  assertEquals(t.queued(), [1, 3]);
  const { version } = t.playback.queueView();
  await t.playback.queueClearUpcoming();
  assert(t.playback.queueView().version > version, 'the saved queue changed');
  assertEquals(await t.saved(), {
    items: [1, 2, 3],
    current: 3,
    positionMs: 7000,
  });
  t.catalog.add('b').add('d');
  await t.playback.returnWithheld();
  assertEquals(t.queued(), [1, 2, 3]);
  assertEquals(t.place(), ['pause', 3, 7000]);
});

export async function startWhileReturningWithheld(
  checkPending: (queued: number[]) => void = (queued) =>
    assertEquals(queued, [1, 4]),
) {
  const speaker = Promise.withResolvers<void>();
  const preparing = Promise.withResolvers<void>();
  await using t = await restored(['a', 'd'], {
    preparePlayback() {
      preparing.resolve();
      return speaker.promise;
    },
    hasPlaybackTarget: () => true,
  });
  const starting = t.playback.play();
  let returning: Promise<boolean> | undefined;
  try {
    await preparing.promise;
    t.catalog.add('b').add('c');
    returning = t.playback.returnWithheld();
    await new Promise((done) => setTimeout(done, 0));
    checkPending(t.queued());
    speaker.resolve();
    await starting;
    await returning;
    assertEquals(t.queued(), [1, 2, 3, 4]);
    assertEquals(t.place().slice(0, 2), ['play', 4]);
  } finally {
    speaker.resolve();
    await Promise.allSettled([starting, returning]);
  }
}

Deno.test('songs come back after a start in progress, without cancelling it', () =>
  startWhileReturningWithheld());

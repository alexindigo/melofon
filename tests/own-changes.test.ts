// What Melofon changes itself is looked at right away, without a scan: only
// what it touched, once it is done.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createDecisions } from '../src/decisions.ts';
import { writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createUnify } from '../src/unify.ts';
import { atomic, engineForTesting } from '../src/store/engine.ts';
import type { Store } from '../src/store/index.ts';
import {
  type ArtworkLibrary,
  artworkLibrary,
  picture,
} from './helpers/artwork-library.ts';
import { eventually } from './helpers/lookup.ts';
import { type LookupLibrary, lookupLibrary } from './helpers/lookup-library.ts';
import { engineFor } from './helpers/relocation-library.ts';
import { missingArtwork } from './helpers/whole-library-artwork.ts';

/** Two albums which the source was asked about, and nothing left to look at.
 * `asked` forgets that, does `work` and tells what the source is asked then. */
async function lookups(
  test: (
    f: LookupLibrary,
    asked: (work: () => Promise<unknown>) => Promise<string[]>,
  ) => Promise<void>,
) {
  const f = await lookupLibrary();
  try {
    for (const artist of ['Ann', 'Bob']) {
      await f.song(`${artist}/${artist}s/${artist} 1.mp3`);
    }
    await f.source();
    await f.start();
    await f.scanned('full');
    await test(f, async (work) => {
      await f.forget();
      await work();
      await eventually(async () => {
        const open = await Promise.all(
          (['album', 'artist', 'song'] as const).map((type) =>
            f.store.lookups.looks(type, 9)
          ),
        );
        return open.every(({ looks }) => !looks.length);
      });
      return await f.asked();
    });
  } finally {
    await f.close();
  }
}

Deno.test('own changes: dismissed lyrics are looked for at once', () =>
  lookups(async (f, asked) => {
    const song = (await f.store.catalog.scanFilesSnapshot())
      .find(({ path }) => path.includes('Ann 1'))!;
    const [{ id }] = await f.store.candidates.addCandidates([{
      entityType: 'song',
      entityId: song.id,
      kind: 'lyrics',
      source: 'another',
      confidence: 'strong',
      imageHash: '1'.repeat(64),
      imageExt: 'lyrics',
      libraryId: f.libraryId,
      origin: 'fixture',
    }]);
    assertEquals(
      await asked(() => createDecisions(f.store).reject(id)),
      ['song Ann 1'],
    );
  }));

Deno.test('own changes: albums are asked about with the new name of their library', () =>
  lookups(async (f, asked) => {
    const rename = () =>
      createLibraries(f.store).update(f.libraryId, { name: 'Tunes' });
    assertEquals(await asked(rename), ['album Anns', 'album Bobs']);
  }));

/** Two albums with a cover, each with an own playlist, and one with both.
 * `others` have nothing to do with them. */
async function artwork(
  test: (f: ArtworkLibrary, albums: string[]) => Promise<void>,
  others = 0,
) {
  const f = await artworkLibrary();
  try {
    for (const [n, artist] of ['Ann', 'Bob'].entries()) {
      await f.song(`${artist}/${artist}s/1.mp3`);
      await f.song(`${artist}/${artist}s/2.mp3`);
      await f.write(`${artist}/${artist}s/cover.png`, picture(n));
    }
    for (let n = 1; n <= others; n++) {
      await f.song(`Other ${n}/Others/1.mp3`, picture(20 + n));
    }
    await f.scan();
    const songs = (await f.songIds()).slice(0, 4);
    for (const list of [songs.slice(0, 2), songs.slice(2), songs]) {
      await f.playlists.create('admin', 'List', list, true);
    }
    await f.start();
    const rows = await f.store.catalog.scanFilesSnapshot();
    await test(f, songs.map((id) => rows.find((r) => r.id === id)!.albumId!));
  } finally {
    await f.close();
  }
}
/** Somebody chooses this picture, and Melofon saves it. Only what is announced
 * by that itself is looked at. */
async function choose(
  f: ArtworkLibrary,
  entityType: 'album' | 'artist',
  entityId: string,
  bytes: Uint8Array,
  signal = new AbortController().signal,
) {
  const inLibrary = entityType === 'album';
  const image = (await writeCandidateImage(
    { path: inLibrary ? f.root : f.dir },
    bytes,
    'png',
  ))!;
  const [{ id }] = await f.store.candidates.addCandidates([{
    entityType,
    entityId,
    kind: 'cover',
    source: 'fixture',
    confidence: null,
    imageHash: image.hash,
    imageExt: image.ext,
    libraryId: inLibrary ? f.libraryId : null,
    origin: 'fixture',
  }]);
  await createDecisions(f.store, { dataDir: f.dir, notify: f.notify }).accept(
    id,
  );
  await f.idle();
  const job = (await f.store.lookups.claimNext('core.unify'))!;
  await createUnify(f.store, { dataDir: f.dir })(job, signal);
  await f.idle();
}
const missing = (f: ArtworkLibrary) => missingArtwork(f.store, f.artwork);

Deno.test('own changes: a new cover has its preview at once, in playlists too', () =>
  artwork(async (f, [ann]) => {
    // The cover itself, the collage of its playlist and the one of both.
    assertEquals(
      await f.computed(() => choose(f, 'album', ann, picture(9))),
      3,
    );
    assertEquals(await f.open(), []);
    assertEquals(await missing(f), []);
  }));

Deno.test('own changes: a new cover costs the same in a larger library', async () => {
  const counts: number[] = [];
  for (const others of [0, 12]) {
    await artwork(async (f, [ann]) => {
      const work = () => choose(f, 'album', ann, picture(9));
      counts.push((await f.statements(work)).length);
    }, others);
  }
  assertEquals(counts[1], counts[0]);
});

Deno.test('own changes: a cover which was saved only in part is looked at, too', () =>
  artwork(async (f, [ann]) => {
    // The folder's own picture cannot be replaced, the songs can.
    const cover = `${f.root}/Ann/Anns/cover.png`;
    await Deno.remove(cover);
    await Deno.mkdir(cover);
    await assertRejects(() => choose(f, 'album', ann, picture(9)));
    await f.idle();
    assertEquals(await f.open(), []);
    assertEquals(await missing(f), []);
  }));

Deno.test('own changes: a new photo of an artist has its preview at once', () =>
  artwork(async (f) => {
    await f.write('Ann/artist.png', picture(5));
    await f.scanned();
    const rows = await f.store.catalog.scanFilesSnapshot();
    const { artistId } = rows.find(({ path }) => path.includes('/Ann/'))!;
    await choose(f, 'artist', artistId!, picture(8));
    assertEquals(await f.open(), []);
    assertEquals(await missing(f), []);
  }));

Deno.test('own changes: nothing waits after a library was removed', () =>
  artwork(async (f) => {
    await createLibraries(f.store, { notify: f.notify }).remove(f.libraryId);
    await f.idle();
    assertEquals(await f.open(), []);
  }));

Deno.test('own changes: whoever follows the lists hears of them after the commit, and of a scan only at its end', () =>
  artwork(async (f, [ann]) => {
    const heard: string[] = [];
    const { lookups, artworkLooks, catalog } = f.store;
    const stop = [
      lookups.onLook(() => heard.push('lookups')),
      artworkLooks.onLook(() => heard.push('artwork')),
    ];
    const engine = engineForTesting(f.store);
    await assertRejects(() =>
      atomic(engine, async (q) => {
        await lookups.lookAtIn(q, { albums: [ann] });
        throw new Error('rolled back');
      })
    );
    await atomic(engine, (q) => lookups.lookAtIn(q, {}));
    await f.song('Ann/Anns/3.mp3');
    await f.scan();
    await f.scan('full');
    assertEquals(heard, []);
    await catalog.removeLibrary(f.libraryId);
    assertEquals(heard, ['lookups', 'artwork']);
    for (const end of stop) end();
    await atomic(engine, (q) => artworkLooks.lookAtIn(q, { albums: [ann] }));
    assert(heard.length === 2);
  }));

/** Somebody accepted tidy names for Ann's album: its files move, or go back. */
async function move(
  store: Store,
  libraryId: string,
  files: [kind: 'song' | 'picture', old: string, now: string][],
) {
  const rows = await store.catalog.scanFilesSnapshot();
  const known = (rel: string) => rows.find((row) => row.path.endsWith(rel))!;
  const engine = engineFor(store);
  await engine.add({
    id: 'move',
    albumId: known(files[0][1]).albumId!,
    libraryId,
    otherAccess: false,
    files: files.map(([kind, old, now]) => ({
      kind,
      songId: kind === 'song' ? known(old).id : null,
      old,
      new: now,
    })),
  });
  assertEquals((await engine.move('move'))!.target, 'new');
}
async function moveBack(store: Store) {
  const engine = engineFor(store);
  await engine.addUndo('move');
  assertEquals((await engine.move('move'))!.target, 'old');
}

Deno.test('own changes: an album whose files moved is asked about at once, and once', () =>
  lookups(async (f, asked) => {
    const heard: string[] = [];
    const stop = f.store.lookups.onLook(() => heard.push('look'));
    const all = ['album Anns', 'artist Ann', 'song Ann 1', 'song Ann 2'];
    await f.song('Ann/Anns/Ann 2.mp3');
    await f.scanned();
    assertEquals(
      await asked(() =>
        move(f.store, f.libraryId, [
          ['song', 'Ann/Anns/Ann 1.mp3', 'Ann/Tidy/01.mp3'],
          ['song', 'Ann/Anns/Ann 2.mp3', 'Ann/Tidy/02.mp3'],
        ])
      ),
      all,
    );
    assertEquals(heard, ['look']);
    assertEquals(await asked(() => moveBack(f.store)), all);
    assertEquals(heard, ['look', 'look']);
    stop();
  }));

Deno.test('own changes: a moved cover is known at its new place, without another preview', () =>
  artwork(async (f) => {
    const computed = await f.computed(async () => {
      await move(f.store, f.libraryId, [
        ['song', 'Ann/Anns/1.mp3', 'Ann/Tidy/01.mp3'],
        ['song', 'Ann/Anns/2.mp3', 'Ann/Tidy/02.mp3'],
        ['picture', 'Ann/Anns/cover.png', 'Ann/Tidy/cover.png'],
      ]);
      await f.idle();
    });
    assertEquals(computed, 0);
    assertEquals(await f.open(), []);
    assertEquals(await missing(f), []);
    await moveBack(f.store);
    await f.idle();
    assertEquals(await f.open(), []);
    assertEquals(await missing(f), []);
  }));

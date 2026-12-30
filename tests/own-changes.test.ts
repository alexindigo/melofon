// What Melofon changes itself is looked at right away, without a scan: only
// what it touched, once it is done.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createDecisions } from '../src/decisions.ts';
import { createLibraries } from '../src/libraries.ts';
import { atomic, engineForTesting } from '../src/store/engine.ts';
import {
  type ArtworkLibrary,
  artworkLibrary,
  picture,
} from './helpers/artwork-library.ts';
import { eventually } from './helpers/lookup.ts';
import { type LookupLibrary, lookupLibrary } from './helpers/lookup-library.ts';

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

/** Two albums with a cover, each with an own playlist, and one with both. */
async function artwork(
  test: (f: ArtworkLibrary, albums: string[]) => Promise<void>,
) {
  const f = await artworkLibrary();
  try {
    for (const [n, artist] of ['Ann', 'Bob'].entries()) {
      await f.song(`${artist}/${artist}s/1.mp3`);
      await f.song(`${artist}/${artist}s/2.mp3`);
      await f.write(`${artist}/${artist}s/cover.png`, picture(n));
    }
    await f.scan();
    const songs = await f.songIds();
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

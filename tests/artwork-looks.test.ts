import { assert, assertEquals } from '@std/assert';
import { createArtworkBackground } from '../src/artwork/background.ts';
import { pictureSignature, writeCandidateImage } from '../src/images.ts';
import { inTurn } from '../src/store/artwork-looks.ts';
import { rawSql } from '../src/store/testing.ts';
import {
  type ArtworkLibrary,
  artworkLibrary,
  picture,
} from './helpers/artwork-library.ts';
import { queueClock } from './helpers/queue-clock.ts';
import { missingArtwork } from './helpers/whole-library-artwork.ts';

const DAY = 86400000;

/** Albums of five songs, every second one with a cover file, the others with
 * a picture in each song. */
async function albums(f: ArtworkLibrary, count: number) {
  for (let n = 0; n < count; n++) {
    const album = `Artist ${n}/Album ${n}`;
    for (let track = 0; track < 5; track++) {
      await f.song(`${album}/${track}.mp3`, n % 2 ? picture(n) : undefined);
    }
    if (n % 2 === 0) await f.write(`${album}/cover.png`, picture(n));
  }
}
const nothingMissing = async (f: ArtworkLibrary, message?: string) =>
  assertEquals(await missingArtwork(f.store, f.artwork), [], message);

Deno.test('artwork inventory: its cost follows what a scan changed, not the size of the library', async () => {
  const asked: Record<string, number[]> = {};
  for (const size of [2, 12]) {
    const f = await artworkLibrary();
    const cost = async (name: string, change: () => Promise<unknown>) => {
      await change();
      await f.scan();
      const { length } = await f.statements(f.look);
      (asked[name] ??= []).push(length);
      await nothingMissing(f, name);
    };
    try {
      await albums(f, size);
      await f.scan();
      assertEquals(await f.computed(f.start), size);
      await nothingMissing(f);
      await cost('nothing', () => Promise.resolve());
      await cost(
        'one song',
        () => f.song('Artist 0/Album 0/0.mp3', undefined, 'Other title'),
      );
      await cost(
        'one cover',
        () => f.write('Artist 0/Album 0/cover.png', picture(900)),
      );
    } finally {
      await f.close();
    }
  }
  for (const [name, [small, large]] of Object.entries(asked)) {
    assertEquals(small, large, name);
  }
  assert(asked.nothing[0] <= 5, `nothing: ${asked.nothing[0]}`);
  assert(asked['one song'][0] <= 30, `one song: ${asked['one song'][0]}`);
});

Deno.test('artwork inventory: a kill before any of its writes loses nothing', async () => {
  const f = await artworkLibrary();
  try {
    await albums(f, 2);
    await f.scan();
    await f.playlists.create('admin', 'List', await f.songIds());
    let kills = 0;
    for (let write = 0;; write++) {
      // A new cover, a new song with a picture, and the collage of both.
      await f.write('Artist 0/Album 0/cover.png', picture(100 + write));
      await f.song('Artist 1/Album 1/9.mp3', picture(200 + write));
      let before = write;
      const died = await f.killed(
        (sql) =>
          sql.includes('artwork_') && /^\s*(INSERT|UPDATE|DELETE)/.test(sql) &&
          before-- === 0,
        async () => {
          await f.start();
          await f.scanned();
        },
      );
      if (!died) break;
      kills++;
      // Only the next start looks after it: this scan finds nothing new.
      if (kills % 4 === 0) await f.reopen();
      await f.scan();
      await f.start();
      await nothingMissing(f, `killed before write ${write}`);
    }
    assert(kills >= 8, `${kills} kills`);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: what an older release scanned in between is looked at after the upgrade', async () => {
  const f = await artworkLibrary();
  try {
    await albums(f, 2);
    await f.scan();
    await f.start();
    await f.write('Artist 0/Album 0/cover.png', picture(300));
    await f.song('Artist 1/Album 1/9.mp3', picture(301));
    await f.scanWithRelease();
    assertEquals(await f.open(), [], 'the older release records nothing');
    // The upgraded server may scan before its inventory looks at the list.
    await f.scan();
    assertEquals(await f.computed(f.start), 2);
    await nothingMissing(f);
    // That is over: what this release writes is recorded.
    const statements = await f.statements(f.scanned);
    assert(!statements.some((sql) => sql === 'DELETE FROM artwork_looks'));
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a library which comes back is looked at, and nothing is computed twice', async () => {
  const f = await artworkLibrary();
  const away = `${f.dir}/away`;
  try {
    await albums(f, 4);
    await f.scan();
    await Deno.rename(f.root, away);
    assertEquals(await f.computed(f.start), 0);
    await f.scanned();
    const list = await f.open();
    assert(list.includes('album') && list.includes('song'));
    const waiting = await f.statements(f.look);
    assert(waiting.length <= 5, `${waiting.length} while it is away`);
    await Deno.rename(away, f.root);
    assertEquals(await f.computed(f.scanned), 4);
    assertEquals(await f.open(), []);
    await nothingMissing(f);
    // The second time everything is known.
    await Deno.rename(f.root, away);
    await f.scanned();
    await Deno.rename(away, f.root);
    assertEquals(await f.computed(f.scanned), 0);
    await nothingMissing(f);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: what cannot be read is tried again after a day, a start or a full scan', async () => {
  const f = await artworkLibrary();
  const path = `${f.root}/Artist/Album/1.mp3`;
  try {
    const time = queueClock();
    const retries: Record<string, () => Promise<unknown>> = {
      async 'a day'() {
        time.advance(DAY);
        await f.idle();
      },
      'a start': () => f.start({ clock: time.clock }),
      'a full scan': () => f.scanned('full'),
    };
    await f.start({ clock: time.clock });
    for (const [n, [name, retry]] of Object.entries(retries).entries()) {
      await f.song('Artist/Album/1.mp3', picture(n));
      await f.scan();
      await Deno.chmod(path, 0);
      assertEquals(await f.computed(f.look), 0);
      assertEquals(await f.open(), ['album', 'artist', 'song'], name);
      await Deno.chmod(path, 0o644);
      assertEquals(await f.computed(f.look), 0, 'not after every change');
      assertEquals(await f.computed(retry), 1, name);
      assertEquals(await f.open(), [], name);
      await nothingMissing(f, name);
    }
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a broken picture is one failure a day, not one for each scan', async () => {
  const f = await artworkLibrary();
  try {
    const time = queueClock();
    for (const track of [1, 2, 3]) await f.song(`Artist/Album/${track}.mp3`);
    await f.write('Artist/Album/cover.png', new Uint8Array([1, 2, 3]));
    await f.scan();
    let pixels = 0;
    await f.start({
      clock: time.clock,
      artwork: {
        ...f.artwork,
        pixels: (...args) => (pixels++, f.artwork.pixels(...args)),
      },
    });
    assertEquals(pixels, 1, 'the songs, the album and the artist share it');
    await f.scanned();
    assertEquals(pixels, 1);
    time.advance(DAY);
    await f.idle();
    assertEquals(pixels, 2);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a proposed cover and the end of it reach the album and its playlists', async () => {
  const f = await artworkLibrary();
  try {
    await f.song('Artist/Album/1.mp3');
    await f.song('Other/Other/1.mp3');
    await f.scan();
    const [song, other] = await f.store.catalog.scanFilesSnapshot();
    await f.playlists.create('admin', 'With it', [song.id]);
    await f.playlists.create('admin', 'Without it', [other.id]);
    const looked: string[] = [];
    await f.start({
      artwork: {
        ...f.artwork,
        describePage: (refs, opts) => {
          looked.push(...refs.map((ref) => ref.kind));
          return f.artwork.describePage(refs, opts);
        },
      },
    });
    const after = async (change: () => Promise<unknown>) => {
      looked.length = 0;
      await change();
      f.notify.emit(['proposals'], undefined, 'admins');
      await f.idle();
      return looked.toSorted();
    };
    let id = '';
    assertEquals(
      await after(async () => {
        [{ id }] = await f.store.candidates.addCandidates([{
          entityType: 'album',
          entityId: song.albumId!,
          kind: 'cover',
          source: 'fixture',
          confidence: 'strong',
          imageHash: 'c'.repeat(64),
          imageExt: 'png',
          libraryId: f.libraryId,
          origin: 'https://fixture.test/image',
        }]);
      }),
      ['album', 'playlist'],
    );
    assertEquals(
      await after(() => f.store.candidates.setState(id, 'rejected')),
      ['playlist'],
    );
    assertEquals(await after(() => Promise.resolve()), []);
    assertEquals(
      await after(() => f.state.set('artwork.playlistTileSize', '100')),
      ['playlist', 'playlist'],
    );
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: it stops for a scan and goes on after its end', async () => {
  const f = await artworkLibrary();
  try {
    await albums(f, 12);
    await f.scan();
    let scanning = false, pages = 0;
    const scan = (runs: boolean) => {
      scanning = runs;
      f.notify.emit(['scan'], undefined, 'admins');
    };
    await f.start({
      scanning: () => Promise.resolve(scanning),
      artwork: {
        ...f.artwork,
        describePage: (refs, opts) => {
          if (++pages === 1) scan(true);
          return f.artwork.describePage(refs, opts);
        },
      },
    });
    assertEquals(pages, 1);
    await f.look();
    assertEquals(pages, 1, 'also a change waits for the end');
    scan(false);
    await f.idle();
    assert(pages > 1);
    assertEquals(await f.open(), []);
    await nothingMissing(f);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: another way of computing or another size limit lists everything once', async () => {
  const f = await artworkLibrary();
  try {
    await albums(f, 2);
    await f.scan();
    await f.start();
    // Previews of an older version count as missing.
    await rawSql(f.store).run(
      'UPDATE artwork_previews SET algorithm_version = 1',
    );
    assertEquals(await f.computed(f.scanned), 0);
    await rawSql(f.store).run(
      `UPDATE artwork_looked SET facts = replace(facts, '2 [', '1 [')
      WHERE kind = 'everything'`,
    );
    assertEquals(await f.computed(f.start), 2);
    await nothingMissing(f);
    assertEquals(await f.computed(f.start), 0);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a folder which cannot be listed is not one without a cover', async () => {
  const f = await artworkLibrary();
  const folder = `${f.root}/Artist/Album`;
  try {
    const time = queueClock();
    await f.song('Artist/Album/1.mp3');
    await f.write('Artist/Album/cover.png', picture(1));
    await f.scan();
    // Its songs can still be read, only not their neighbours.
    await Deno.chmod(folder, 0o300);
    assertEquals(await f.computed(() => f.start({ clock: time.clock })), 0);
    assert((await f.open()).includes('album'));
    await Deno.chmod(folder, 0o755);
    time.advance(DAY);
    assertEquals(await f.computed(f.idle), 1);
    await nothingMissing(f);
  } finally {
    await Deno.chmod(folder, 0o755);
    await f.close();
  }
});

Deno.test('artwork inventory: a photo which another artist claimed is looked at when that ends', async () => {
  const f = await artworkLibrary();
  try {
    await f.song('One/One/1.mp3');
    await f.song('Two/Two/1.mp3');
    await f.scan();
    // The first of them may have the photo, but shows one from its folder.
    const artists = await rawSql(f.store).all<{ id: string; name: string }>(
      'SELECT id, name FROM artists ORDER BY id',
    );
    await f.write(`${artists[0].name}/artist.png`, picture(2));
    await f.scan();
    assertEquals(await f.computed(f.start), 1);
    const image = await writeCandidateImage(
      { path: f.dir },
      picture(1),
      'png',
    );
    const claim = async (entityId: string) => {
      const [added] = await f.store.candidates.addCandidates([{
        entityType: 'artist',
        entityId,
        kind: 'cover',
        source: 'fixture',
        confidence: 'strong',
        imageHash: image!.hash,
        imageExt: image!.ext,
        libraryId: null,
        origin: 'https://fixture.test/photo',
      }]);
      return added.id;
    };
    // Nobody can claim it while another one does, unless that one was rejected.
    const first = await claim(artists[0].id);
    await f.store.candidates.setState(first, 'rejected');
    await claim(artists[1].id);
    await f.store.candidates.setState(first, 'open');
    assertEquals(await f.computed(f.look), 0, 'nobody shows it');
    await f.store.candidates.setState(first, 'rejected');
    assertEquals(await f.computed(f.look), 1);
    await nothingMissing(f);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a stop in the middle of a page leaves all of it for the next start', async () => {
  const f = await artworkLibrary();
  try {
    await albums(f, 4);
    await f.scan();
    const closing: Promise<void>[] = [];
    const background = createArtworkBackground({
      artwork: {
        ...f.artwork,
        describePage: async (...args) => {
          const described = await f.artwork.describePage(...args);
          closing.push(background.close());
          return described;
        },
      },
      store: f.store,
      state: f.state,
      notify: f.notify,
    });
    await background.idle();
    await Promise.all(closing);
    assertEquals(closing.length, 1);
    assertEquals(await f.computed(f.start), 4);
    await nothingMissing(f);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a preview which could not be saved is computed again for every item which shows it', async () => {
  const f = await artworkLibrary();
  try {
    // More than one page, all with the same cover.
    for (let track = 0; track < 40; track++) {
      await f.song(`Artist/Album/${track}.mp3`);
    }
    await f.write('Artist/Album/cover.png', picture(1));
    await f.scan();
    const { savePreviews } = f.store.artwork;
    f.store.artwork.savePreviews = () => Promise.reject(new Error('full'));
    await f.start();
    f.store.artwork.savePreviews = savePreviews;
    const waiting = await rawSql(f.store).all('SELECT id FROM artwork_looks');
    assertEquals(waiting.length, 42);
    assertEquals(await f.computed(f.start), 1);
    await nothingMissing(f);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: a cover which the lookups saw before any scan is looked at', async () => {
  const f = await artworkLibrary();
  try {
    await f.song('Artist/Album/1.mp3');
    await f.song('Artist/Other/1.mp3');
    await f.scan();
    await f.start();
    const remember = (...files: string[]) =>
      Promise.all(files.map(async (file) => ({
        path: `${f.root}/${file}`,
        signature: await pictureSignature(`${f.root}/${file}`),
      }))).then((files) => f.store.catalog.rememberPictures(files));
    await f.write('Artist/Album/cover.png', picture(1));
    await remember('Artist/Album/cover.png');
    const { changes } = await f.changes();
    assertEquals(changes, { songs: [], albums: [], artists: [] });
    assertEquals(await f.computed(f.look), 1);
    await f.write('Artist/artist.png', picture(2));
    await remember('Artist/artist.png');
    assertEquals(await f.computed(f.scanned), 1);
    await nothingMissing(f);
    // The lookups name every cover which they come across, not only new ones.
    await remember('Artist/Album/cover.png', 'Artist/artist.png');
    assertEquals(await f.open(), []);
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: what the catalog tells the lookups reaches them in full', async () => {
  // Whatever a later release adds to these calls is passed on as well.
  const calls: unknown[][] = [];
  const told = (name: string) => (...args: unknown[]) => {
    calls.push([name, ...args]);
    return Promise.resolve();
  };
  const tell = inTurn(told('lookups'), told('artwork'));
  await tell('slot', { songs: ['1'] }, 'table', { later: true });
  const args = ['slot', { songs: ['1'] }, 'table', { later: true }];
  assertEquals(calls, [['lookups', ...args], ['artwork', ...args]]);
  // On the real way: the lookups still know which songs a scan has just read.
  const f = await artworkLibrary();
  try {
    await albums(f, 1);
    for (const mode of ['quick', 'full'] as const) {
      await rawSql(f.store).run('DELETE FROM lookup_looks');
      await f.scan(mode);
      assertEquals(
        await rawSql(f.store).all(
          `SELECT DISTINCT scanned FROM lookup_looks WHERE entity_type = 'song'`,
        ),
        [{ scanned: true }],
        mode,
      );
    }
  } finally {
    await f.close();
  }
});

Deno.test('artwork inventory: other permissions of a song change neither its picture nor what is computed', async () => {
  const f = await artworkLibrary();
  try {
    const path = `${f.root}/Artist/Album/1.mp3`;
    await f.song('Artist/Album/1.mp3', picture(1));
    await f.scan();
    await f.start();
    const [id] = await f.songIds();
    const shown = () => f.artwork.describePage([{ kind: 'song', id }]);
    const before = await shown();
    await Deno.chmod(path, 0o600);
    // The scan knows a song by its size and time, so it reports no change.
    assertEquals(await f.computed(f.scanned), 0);
    assertEquals(await shown(), before);
    await nothingMissing(f);
    // Another picture is never taken for the known one.
    await f.song('Artist/Album/1.mp3', picture(2));
    assert((await missingArtwork(f.store, f.artwork)).length > 0);
    assertEquals(await f.computed(f.scanned), 1);
    await nothingMissing(f);
  } finally {
    await f.close();
  }
});

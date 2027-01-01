import { assertEquals, assertRejects } from '@std/assert';
import { createRenames, openSong, type SongPlaces } from '../src/song-file.ts';

/** Nothing was renamed, and the catalog answers this. */
const places = (songPath: SongPlaces['songPath']): SongPlaces => ({
  renamed: (_id, path) => path,
  songPath,
});
const song = { id: 'song', path: 'old' };

Deno.test('a song that is still in its place opens without asking the catalog', async () => {
  let asked = 0;
  const tried: string[] = [];
  const opening = openSong(
    places(() => {
      asked++;
      return new Promise(() => {});
    }),
    song,
    (path) => {
      tried.push(path);
      return Promise.resolve(path);
    },
  );
  // At once, before anything else gets a turn.
  assertEquals(tried, ['old']);
  assertEquals([await opening, asked], ['old', 0]);
});

Deno.test('a song that got another name is found there, also when it moves again', async () => {
  for (const failing of ['throws', 'opens nothing']) {
    const later = ['two', 'three'];
    const tried: string[] = [];
    const result = await openSong(
      places((id) => Promise.resolve(id === 'song' ? later.shift()! : null)),
      song,
      (path) => {
        tried.push(path);
        if (path === 'three') return Promise.resolve('sound');
        return failing === 'throws'
          ? Promise.reject(new Deno.errors.NotFound())
          : Promise.resolve(null);
      },
    );
    assertEquals([result, tried], ['sound', ['old', 'two', 'three']]);
  }
});

Deno.test('a song that stays where it is fails once, with its own error', async () => {
  // Also one that has left the catalog.
  for (const path of ['old', null]) {
    const tried: string[] = [];
    await assertRejects(
      () =>
        openSong(places(() => Promise.resolve(path)), song, (path) => {
          tried.push(path);
          return Promise.reject(new Error('damaged'));
        }),
      Error,
      'damaged',
    );
    assertEquals(tried, ['old']);
  }
  assertEquals(
    await openSong(undefined, song, () => Promise.resolve(null)),
    null,
  );
});

Deno.test('who does not need the song any more does not wait for the catalog', async () => {
  const abort = new AbortController();
  const asked = Promise.withResolvers<void>();
  const opening = openSong(
    places(() => {
      asked.resolve();
      return new Promise(() => {});
    }),
    song,
    () => Promise.resolve(null),
    abort.signal,
  );
  await asked.promise;
  abort.abort(new Error('stopped'));
  await assertRejects(() => opening, Error, 'stopped');
});

Deno.test('a name that Melofon gave a file is known without the catalog', async () => {
  const renames = createRenames();
  renames.add('song', 'old', 'new');
  renames.add('other', 'old', 'elsewhere');
  const tried: string[] = [];
  await openSong(
    { renamed: renames.follow, songPath: () => new Promise(() => {}) },
    song,
    (path) => {
      tried.push(path);
      return Promise.resolve(path);
    },
  );
  assertEquals(tried, ['new']);
});

Deno.test('names are followed through several moves and back', () => {
  const renames = createRenames();
  const follow = (path: string) => renames.follow('song', path);
  renames.add('song', 'a', 'b');
  renames.add('song', 'b', 'c');
  assertEquals([follow('a'), follow('b'), follow('c')], ['c', 'c', 'c']);
  renames.add('song', 'c', 'a');
  assertEquals([follow('a'), follow('b'), follow('c')], ['a', 'a', 'a']);
  renames.add('song', 'a', 'b');
  assertEquals([follow('a'), follow('b'), follow('c')], ['b', 'b', 'b']);
  assertEquals(follow('x'), 'x');
});

Deno.test('a file that another program gave its former name back is found there', async () => {
  const renames = createRenames();
  renames.add('song', 'old', 'new');
  const tried: string[] = [];
  const opened = await openSong(
    { renamed: renames.follow, songPath: () => Promise.resolve('old') },
    song,
    (path) => {
      tried.push(path);
      return Promise.resolve(path === 'old' ? path : null);
    },
  );
  assertEquals([opened, tried], ['old', ['new', 'old']]);
});

import { assertEquals, assertRejects } from '@std/assert';
import { openSong } from '../src/song-file.ts';

const song = { id: 'song', path: 'old' };

Deno.test('a song that is still in its place opens without asking the catalog', async () => {
  let asked = 0;
  const tried: string[] = [];
  const opening = openSong(
    () => {
      asked++;
      return new Promise(() => {});
    },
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
    const places = ['two', 'three'];
    const tried: string[] = [];
    const result = await openSong(
      (id) => Promise.resolve(id === 'song' ? places.shift()! : null),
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
        openSong(() => Promise.resolve(path), song, (path) => {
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
    () => {
      asked.resolve();
      return new Promise(() => {});
    },
    song,
    () => Promise.resolve(null),
    abort.signal,
  );
  await asked.promise;
  abort.abort(new Error('stopped'));
  await assertRejects(() => opening, Error, 'stopped');
});

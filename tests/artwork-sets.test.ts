import { assert, assertEquals } from '@std/assert';
import { artworkLibrary, picture } from './helpers/artwork-library.ts';

Deno.test('artwork: a collage asks as much for a long playlist as for a short one', async () => {
  const f = await artworkLibrary();
  try {
    for (let n = 0; n < 40; n++) {
      const album = `Artist/Album ${n % 5}`;
      await f.song(`${album}/${n}.mp3`);
      if (n < 5) await f.write(`${album}/cover.png`, picture(n));
    }
    await f.scan();
    const ids = await f.songIds();
    const asked = async (tracks: string[]) => {
      const { id } = await f.playlists.create('admin', 'List', tracks);
      const ref = { kind: 'playlist' as const, id };
      const describe = () => f.artwork.describe(ref, { username: 'admin' });
      assertEquals((await describe()).kind, 'image', 'drawn once');
      return (await f.statements(describe)).length;
    };
    const five = ids.filter((_, at) => at % 8 === 0);
    assertEquals(await asked(ids), await asked(five));
  } finally {
    await f.close();
  }
});

Deno.test('artwork: the facts of a page of new pictures are saved together', async () => {
  const f = await artworkLibrary();
  try {
    for (let n = 0; n < 6; n++) {
      await f.song(`Artist/Album/${n}.mp3`, picture(n));
    }
    await f.scan();
    const refs = (await f.songIds()).map((id) => ({
      kind: 'song' as const,
      id,
    }));
    const described = () => f.artwork.describePage(refs);
    const saved = (asked: string[]) =>
      asked.filter((sql) => sql.includes('INSERT INTO artwork_sources')).length;
    assertEquals(saved(await f.statements(described)), 1);
    assertEquals(saved(await f.statements(described)), 0, 'nothing is new');
    const paths = (await f.store.catalog.scanFilesSnapshot()).map((song) =>
      `embedded-v1:${song.path}`
    );
    assertEquals((await f.store.artwork.sources(paths)).size, 6);
  } finally {
    await f.close();
  }
});

Deno.test('artwork: pictures are shown also when their facts cannot be saved', async () => {
  const f = await artworkLibrary();
  try {
    await f.song('Artist/Album/1.mp3', picture(1));
    await f.scan();
    const [id] = await f.songIds();
    f.store.artwork.putAll = () => Promise.reject(new Error('disk is full'));
    const [described] = await f.artwork.describePage([{ kind: 'song', id }]);
    assert(described.kind === 'image');
    assertEquals(described.descriptor.sourceKind, 'embedded');
  } finally {
    await f.close();
  }
});

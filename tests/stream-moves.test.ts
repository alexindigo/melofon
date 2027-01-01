// A file gets another name after the catalog has told its place, and before it
// is opened. Whoever asked for the song gets it all the same.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createFileSource } from '../src/file-source.ts';
import { createLibrary } from '../src/library.ts';
import { createLyrics } from '../src/lyrics.ts';
import { createMedia, type Media } from '../src/media.ts';
import type { SongPlaces } from '../src/song-file.ts';
import { createState } from '../src/state.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { createStream, type StreamService } from '../src/stream.ts';
import { hlsPlaylist } from '../layers/melofon/hls.ts';
import subsonicPlaylist from '../layers/opensubsonic/rest/hls.m3u8/get.ts';
import { engineFor, relocationLibrary } from './helpers/relocation-library.ts';

const direct = {
  name: 'Test',
  platform: 'test',
  directPlayProfiles: [{
    containers: ['mp3'],
    audioCodecs: ['mp3'],
    protocols: ['http' as const],
  }],
  transcodingProfiles: [],
};

interface Fixture {
  store: Store;
  id: string;
  /** Asks for the song, and gives the album other names before this returns. */
  toldBeforeTheMove(): ReturnType<Store['catalog']['getSong']>;
  move(): Promise<void>;
  /** `places` is what the catalog tells whoever did not find the file. */
  stream(places: SongPlaces, media?: Media): StreamService;
}
function movingTest(name: string, work: (f: Fixture) => Promise<void>) {
  Deno.test(name, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-stream-moves-' });
    try {
      const { plan } = await relocationLibrary(dir);
      const store = await openStore(`${dir}/db`);
      try {
        await work(fixture(store, plan));
      } finally {
        await store.close();
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
function fixture(store: Store, plan: NewRelocation): Fixture {
  const relocations = engineFor(store);
  const id = plan.files[0].songId!;
  const library = createLibrary(store);
  async function move() {
    await relocations.add(plan);
    assertEquals((await relocations.move(plan.id))?.target, 'new');
  }
  return {
    store,
    id,
    move,
    async toldBeforeTheMove() {
      const song = await library.getSong(id);
      await move();
      await assertRejects(() => Deno.stat(song!.path), Deno.errors.NotFound);
      return song;
    },
    stream: (places, media = createMedia()) =>
      createStream(
        media,
        undefined,
        undefined,
        createFileSource(library),
        { playbackCapabilities: () => Promise.resolve(direct) },
        places,
      ),
  };
}
const request = () => new Request('http://melofon.test/');
/** A process which has just started remembers no names. */
const forgetful = ({ catalog }: Store): SongPlaces => ({
  renamed: (_id, path) => path,
  songPath: catalog.songPath,
});
const size = async (response: Response | null) => {
  assert(response?.ok, `${response?.status}`);
  return (await response.arrayBuffer()).byteLength;
};

movingTest(
  'every way to a stream finds a song which has just moved',
  async (f) => {
    const song = (await f.toldBeforeTheMove())!;
    const expected = (await Deno.stat((await f.store.catalog.songPath(f.id))!))
      .size;
    for (const places of [f.store.catalog, forgetful(f.store)]) {
      const stream = f.stream(places);
      assertEquals(await size(await stream.file(request(), song)), expected);
      assertEquals(
        await size(await stream.play(request(), song, 'raw')),
        expected,
      );
      assertEquals(
        await size(await stream.session(request(), song, 'mira', 'session')),
        expected,
      );
      const decision = await stream.decision(song, direct, 'mira');
      assert(decision?.transcodeParams);
      const token = decision.transcodeParams;
      assertEquals(
        await size(
          await stream.negotiated(request(), song, token, 'mira', undefined),
        ),
        expected,
      );
    }
  },
);

movingTest(
  'a song which moves while its stream is prepared is played',
  async (f) => {
    const song = (await createLibrary(f.store).getSong(f.id))!;
    const media = createMedia();
    let moved = false;
    const stream = f.stream(forgetful(f.store), {
      ...media,
      async probe(path) {
        const probe = await media.probe(path);
        if (!moved) {
          moved = true;
          await f.move();
        }
        return probe;
      },
    });
    const response = await stream.session(request(), song, 'mira', 'session');
    assert(await size(response) > 0);
    assert(moved);
  },
);

movingTest(
  'a song whose file is gone is asked for once more, and then missing',
  async (f) => {
    const song = (await createLibrary(f.store).getSong(f.id))!;
    await Deno.remove(song.path);
    let asked = 0;
    const stream = f.stream({
      renamed: f.store.catalog.renamed,
      songPath(id) {
        asked++;
        return f.store.catalog.songPath(id);
      },
    });
    const response = await stream.file(request(), song);
    await response.body?.cancel();
    assertEquals([response.status, asked], [404, 1]);
  },
);

movingTest(
  'lyrics are found beside a song which moves while they are looked for',
  async (f) => {
    const { catalog } = f.store;
    let moved = false;
    const store = {
      ...f.store,
      catalog: {
        ...catalog,
        ...forgetful(f.store),
        async songPath(id: string) {
          const path = await catalog.songPath(id);
          if (!moved) {
            moved = true;
            await f.move();
          }
          return path;
        },
      },
    };
    const lyrics = createLyrics(store, createState(f.store));
    assertEquals((await lyrics.bySongId(f.id)).length, 1);
  },
);

movingTest(
  'a video which has just moved gets its playlist, in both APIs',
  async (f) => {
    const song = { ...(await f.toldBeforeTheMove())!, isVideo: true };
    const now = await f.store.catalog.songPath(f.id);
    const asked: (string | null)[] = [];
    const view = {
      bandwidth: 1,
      width: 2,
      height: 2,
      layoutId: 'a',
      targetDuration: 6,
      segments: [{ duration: 6 }],
      release: () => Promise.resolve(),
    };
    const library = {
      ...createLibrary({
        ...f.store,
        catalog: { ...f.store.catalog, ...forgetful(f.store) },
      }),
      getSong: () => Promise.resolve(song),
      getVideoSnapshot: () =>
        Promise.resolve({ detail: { song, details: null } }),
    };
    const context = {
      state: { params: new URLSearchParams({ id: f.id }), format: 'json' },
      app: {
        library,
        cfg: { dataDir: '/nowhere' },
        media: {
          hlsRenditions(path: string) {
            asked.push(path);
            return Promise.resolve(path === now ? [view] : null);
          },
        },
      },
    };
    const given = {
      params: { id: f.id },
      query: new URLSearchParams(),
      _raw: request(),
    };
    for (const answer of [hlsPlaylist, subsonicPlaylist]) {
      asked.length = 0;
      // deno-lint-ignore no-explicit-any
      const response = await (answer as any)(given, context) as Response;
      assertEquals(response.status, 200);
      assert((await response.text()).startsWith('#EXTM3U'));
      assertEquals(asked, [song.path, now]);
    }
  },
);

import { assertEquals, assertNotEquals } from '@std/assert';
import {
  type ArtworkDescription,
  type ArtworkRef,
  createArtwork,
} from '../src/artwork.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPersistence } from '../src/persistence.ts';
import { createPlaybackCapacity } from '../src/playback-capacity.ts';
import { createPlaybackReports } from '../src/playback-reports.ts';
import { createPlayers } from '../src/players.ts';
import { createOutputs } from '../src/player.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createRadio } from '../src/radio.ts';
import { createFolders } from '../src/folders.ts';
import { createQueueExpansion } from '../src/queue-expansion.ts';
import { createQueueResolver } from '../src/queue-source.ts';
import { writeCandidateImage } from '../src/images.ts';
import { scanLibrary } from '../src/scan.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { apiFixture } from './helpers/api.ts';
import { pictured } from './helpers/pictured.ts';
import { pixelPng } from './helpers/pixel-image.ts';

/** Every place a song's cover can come from. Six songs show all of them. */
const kinds = [
  'own picture',
  'album file',
  'no picture',
  'proposal',
  'shared disc folder',
  'first track',
] as const;
const groups = 4;

/** A different valid image for every number. */
function image(n: number): Uint8Array {
  return pixelPng(1, 1, new Uint8Array([n, 255 - n, 7, 255]));
}

const podcastImage = image(200);

async function setup() {
  const root = await Deno.makeTempDir({ prefix: 'melofon-query-count-' });
  let players!: Awaited<ReturnType<typeof createPlayers>>;
  let reports!: ReturnType<typeof createPlaybackReports>;
  let persistence!: ReturnType<typeof createPersistence>;
  let artwork!: ReturnType<typeof createArtwork>;
  let playlists!: ReturnType<typeof createPlaylists>;
  const f = await apiFixture({
    services: async (f) => {
      await createLibraries(f.store).add('Music', root);
      for (let n = 0; n < groups * kinds.length; n++) {
        const kind = kinds[n % kinds.length];
        const album = `Album ${String(n).padStart(2, '0')}`;
        const tags = {
          TIT2: `Song ${String(n).padStart(2, '0')}`,
          TALB: album,
          TRCK: '2',
        };
        const extra = { ...tags, TIT2: `Track of ${n}`, TRCK: '1' };
        if (kind === 'shared disc folder') {
          await pictured(`${root}/${album}/CD1/a.mp3`, undefined, {
            ...tags,
            TPOS: '1',
          });
          await pictured(`${root}/${album}/CD2/b.mp3`, undefined, {
            ...extra,
            TPOS: '2',
          });
          await Deno.writeFile(`${root}/${album}/cover.png`, image(n));
          continue;
        }
        await pictured(
          `${root}/${album}/song.mp3`,
          kind === 'own picture' ? image(n) : undefined,
          tags,
        );
        if (kind === 'first track') {
          await pictured(`${root}/${album}/first.mp3`, image(n), extra);
        }
        if (kind === 'album file') {
          await Deno.writeFile(`${root}/${album}/cover.png`, image(n));
        }
      }
      await scanLibrary(f.store);
      const [row] = await f.store.catalog.listLibraries();
      for (
        const album of await f.store.catalog.listAlbums({
          sort: 'name',
          size: 100,
          offset: 0,
        })
      ) {
        const n = Number(album.name!.slice('Album '.length));
        if (kinds[n % kinds.length] !== 'proposal') continue;
        const written = (await writeCandidateImage(row, image(n), 'png'))!;
        await f.store.candidates.addCandidates([{
          entityType: 'album',
          entityId: album.id,
          kind: 'cover',
          source: 'fixture',
          confidence: 'strong',
          imageHash: written.hash,
          imageExt: written.ext,
          libraryId: row.id,
          origin: 'https://fixture.test/image',
        }]);
      }
      const library = createLibrary(f.store);
      const nowPlaying = createNowPlaying(f.store);
      playlists = createPlaylists(f.store);
      artwork = createArtwork(library, {
        state: f.state,
        dataDir: f.cfg.dataDir,
        facts: f.store.artwork,
        playlists,
        radio: createRadio(f.store, { state: f.state }),
        podcasts: {
          coverPaths: () => Promise.resolve(new Map()),
          cover: async (id, _maxBytes, read) =>
            id === 'podcast'
              ? await read(
                `${root}/podcast.png`,
                'image-v1',
                () =>
                  Promise.resolve({
                    bytes: podcastImage,
                    format: 'image/png',
                  }),
              )
              : id === 'podcast without cover'
              ? null
              : 'unknown',
        },
      });
      persistence = createPersistence(f.store);
      reports = createPlaybackReports({
        nowPlaying,
        library,
        notify: f.notify,
        serverRows: () => players.serverRows(),
      });
      players = await createPlayers({
        store: f.store,
        persistence,
        outputs: createOutputs({ notify: f.notify, persistence }),
        reports,
        notify: f.notify!,
        maxResumeAgeMs: 300000,
        capacity: createPlaybackCapacity({ protocol: 'AirPlay' }),
        playback: {
          library,
          nowPlaying,
          cfg: {},
          state: f.state,
          expandQueueReference: createQueueExpansion({
            library,
            playlists,
            folders: createFolders(f.store),
          }),
          resolveQueueReference: createQueueResolver({
            getSong: library.getSong,
            getStation: f.store.radio.get,
          }),
        },
        targets: () => ({
          hasPlaybackTarget: () => false,
          preparePlayback: () => Promise.resolve(),
        }),
      });
      return {
        library,
        artwork,
        players,
        playlists,
        playback: players.playback,
      };
    },
  });
  // Count statements where every store operation passes: at the engine.
  const engine = engineForTesting(f.store);
  const { exclusive } = engine;
  let queries = 0;
  engine.exclusive = (fn) =>
    exclusive((q) =>
      fn({
        ...q,
        run: (...args) => (queries++, q.run(...args)),
        all: (...args) => (queries++, q.all(...args)),
        rawAll: (...args) => (queries++, q.rawAll(...args)),
        prepare: (...args) => (queries++, q.prepare(...args)),
      })
    );
  const { credential } = await f.login('bearer');
  const read = async (path: string) => {
    const before = queries;
    const response = await f.get(`/api/v1${path}`, credential);
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    return { body, queries: queries - before };
  };
  return {
    f,
    root,
    library: createLibrary(f.store),
    credential,
    read,
    artwork,
    playlists,
    async close() {
      await players.close();
      await reports.close();
      await persistence.drain();
      await f.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}
type Page = {
  songs: { id: string; title: string; artwork: { version: string } | null }[];
};

Deno.test('a page of songs, albums or queue entries takes as many queries as a short one', async () => {
  const t = await setup();
  try {
    const { body } = await t.read('/songs?limit=100');
    const songs = (body as Page).songs.filter((song) =>
      song.title.startsWith('Song ')
    );
    assertEquals(songs.length, groups * kinds.length);
    await t.f.json('/api/v1/players/1/queue/items', 'POST', {
      references: songs.map(({ id }) => ({ kind: 'song', id })),
    }, t.credential).then((response) => response.body?.cancel());
    for (
      const path of ['/songs?', '/albums?', '/players/1/queue?view=all&']
    ) {
      // The first look at a picture stores its facts; later ones only read.
      await t.read(`${path}limit=100`);
      const short = await t.read(`${path}limit=${kinds.length}`);
      const long = await t.read(`${path}limit=${groups * kinds.length}`);
      const rows = (body: Record<string, unknown[]>) =>
        (body.songs ?? body.albums ?? body.items).length;
      assertEquals([rows(short.body), rows(long.body)], [
        kinds.length,
        groups * kinds.length,
      ]);
      assertEquals(long.queries, short.queries, path);
    }
  } finally {
    await t.close();
  }
});

Deno.test('24 artists read their pictures together', async () => {
  const t = await setup();
  try {
    for (let n = 0; n < 24; n++) {
      const artist = `Artist ${String(n).padStart(2, '0')}`;
      await pictured(`${t.root}/${artist}/Album/song.mp3`, image(n), {
        TPE1: artist,
        TPE2: artist,
        TALB: 'Album',
      });
    }
    await scanLibrary(t.f.store);
    await t.read('/artists?limit=100');
    const short = await t.read('/artists?limit=8');
    const long = await t.read('/artists?limit=24');
    assertEquals([short.body.artists.length, long.body.artists.length], [
      8,
      24,
    ]);
    console.log(`artist statements: 8=${short.queries}, 24=${long.queries}`);
    assertEquals(long.queries, short.queries);
  } finally {
    await t.close();
  }
});

Deno.test('an authenticated request opens no transaction to read its session', async () => {
  const t = await setup();
  try {
    await t.read('/me');
    const statements: string[] = [];
    const engine = engineForTesting(t.f.store);
    const { exclusive } = engine;
    engine.exclusive = (fn) =>
      exclusive((q) =>
        fn({
          ...q,
          run(sql) {
            statements.push(sql);
            return q.run(sql);
          },
        })
      );
    await t.read('/me');
    assertEquals(
      statements.filter((sql) => /^(BEGIN|COMMIT)/.test(sql)),
      [],
    );
  } finally {
    await t.close();
  }
});

Deno.test('a signed-in players read sends no statement within the touch interval', async () => {
  const t = await setup();
  try {
    await t.read('/players');
    await engineForTesting(t.f.store).exclusive(async () => {});
    assertEquals((await t.read('/players')).queries, 0);
  } finally {
    await t.close();
  }
});

Deno.test('artwork described for a page equals each description on its own', async () => {
  const t = await setup();
  try {
    const { body } = await t.read('/songs?limit=100');
    const albums = (await t.read('/albums?limit=100')).body.albums as {
      id: string;
      name: string;
    }[];
    const { songs } = body as Page;
    const playlist = await t.playlists.create(
      'admin',
      'Mix',
      songs.slice(0, 3).map((song) => song.id),
    );
    const refs = [
      ...songs.map(({ id }) => ({ kind: 'song' as const, id })),
      ...albums.map(({ id }) => ({ kind: 'album' as const, id })),
      { kind: 'song' as const, id: 'unknown' },
      { kind: 'album' as const, id: songs[0].id },
      { kind: 'playlist' as const, id: playlist.id },
      { kind: 'song' as const, id: songs[0].id },
    ];
    const user = { username: 'admin' };
    const single: ArtworkDescription[] = [];
    for (const ref of refs) single.push(await t.artwork.describe(ref, user));
    assertEquals(await t.artwork.describePage(refs, user), single);
    assertEquals(await t.artwork.describePage([], user), []);
    const sources = Object.fromEntries(
      kinds.map((kind, n) => {
        const song = songs.findIndex((song) =>
          song.title === `Song ${String(n).padStart(2, '0')}`
        );
        const found = single[song];
        return [
          kind,
          found.kind === 'image' ? found.descriptor.sourceKind : found.kind,
        ];
      }),
    );
    assertEquals(sources, {
      'own picture': 'embedded',
      'album file': 'album-file',
      'no picture': 'missing',
      proposal: 'album-candidate',
      'shared disc folder': 'album-file',
      'first track': 'embedded',
    });
  } finally {
    await t.close();
  }
});

Deno.test('describing pictures which are already known reads no image, even after the cache is gone', async () => {
  const t = await setup();
  try {
    const { songs } = (await t.read('/songs?limit=100')).body as Page;
    const { albums } = (await t.read('/albums?limit=100')).body as {
      albums: { id: string; artistId: string }[];
    };
    const playlist = await t.playlists.create(
      'admin',
      'Mix',
      songs.slice(0, 12).map((song) => song.id),
    );
    const station = await t.f.store.radio.create({
      name: 'Station',
      streamUrl: 'http://radio.home/stream',
      homePageUrl: null,
    });
    const refs = [
      ...songs.map(({ id }) => ({ kind: 'song' as const, id })),
      ...albums.map(({ id }) => ({ kind: 'album' as const, id })),
      { kind: 'artist' as const, id: albums[0].artistId },
      { kind: 'playlist' as const, id: playlist.id },
      { kind: 'radio' as const, id: station.id },
    ];
    const user = { username: 'admin' };
    // The first look reads each picture and keeps its facts.
    const first = await t.artwork.describePage(refs, user);
    assertEquals(
      first.slice(-3).map((description) => description.kind),
      ['image', 'image', 'image'],
    );
    const { readFile } = Deno;
    const images: string[] = [];
    Deno.readFile = (path, options) => {
      images.push(String(path));
      return readFile(path, options);
    };
    try {
      assertEquals(await t.artwork.describePage(refs, user), first);
      const single = [];
      for (const ref of refs) single.push(await t.artwork.describe(ref, user));
      assertEquals(single, first);
      assertEquals(images, []);
      await Deno.remove(`${t.f.cfg.dataDir}/cache`, { recursive: true });
      assertEquals(await t.artwork.describePage(refs, user), first);
      assertEquals(images, []);
    } finally {
      Deno.readFile = readFile;
    }
    // The picture itself is still served, and still the described one.
    for (const [i, ref] of refs.entries()) {
      const picture = await t.artwork.snapshot(ref, user);
      assertEquals(
        picture.kind === 'image' ? picture.descriptor : picture.kind,
        first[i].kind === 'image' ? first[i].descriptor : first[i].kind,
      );
    }
  } finally {
    await t.close();
  }
});

Deno.test('a single cover reads as much from the store whatever the size of its album', async () => {
  const t = await setup();
  try {
    const sizes = { Small: 2, Large: 40 };
    const covers = ['own picture', 'album file', 'no picture'] as const;
    for (const [name, size] of Object.entries(sizes)) {
      for (const kind of covers) {
        const folder = `${t.root}/${name} ${kind}`;
        for (let n = 1; n <= size; n++) {
          await pictured(
            `${folder}/${String(n).padStart(2, '0')}.mp3`,
            kind === 'own picture' ? image(n) : undefined,
            { TIT2: `${n}`, TALB: `${name} ${kind}`, TRCK: `${n}` },
          );
        }
        if (kind === 'album file') {
          await Deno.writeFile(`${folder}/cover.png`, image(99));
        }
      }
    }
    await scanLibrary(t.f.store);
    const songs = await t.library.listSongs({ size: 500, offset: 0 });
    const engine = engineForTesting(t.f.store);
    const { exclusive } = engine;
    let read = { statements: 0, rows: 0 };
    engine.exclusive = (fn) =>
      exclusive((q) =>
        fn({
          ...q,
          async all<T>(...args: Parameters<typeof q.all>) {
            const rows = await q.all<T>(...args);
            read.statements++;
            read.rows += rows.length;
            return rows;
          },
        })
      );
    for (const kind of covers) {
      const cost = async (name: string) => {
        const song = songs.find((song) =>
          song.albumName === `${name} ${kind}` && song.title === '2'
        )!;
        const costs = [];
        for (
          const ref of [
            { kind: 'song' as const, id: song.id },
            { kind: 'album' as const, id: song.albumId! },
            song.id,
            song.albumId!,
          ]
        ) {
          // The first look at a picture stores its facts; later ones only read.
          await t.artwork.get(ref);
          read = { statements: 0, rows: 0 };
          const { kind: result } = await t.artwork.get(ref);
          assertEquals(result, kind === 'no picture' ? 'placeholder' : 'image');
          costs.push({ ...read });
        }
        return costs;
      };
      assertEquals(await cost('Large'), await cost('Small'), kind);
    }
  } finally {
    await t.close();
  }
});

Deno.test('a single song resolves its own picture before reading album facts', async () => {
  const t = await setup();
  try {
    const songs = await t.library.listSongs({ size: 100, offset: 0 });
    const own = songs.find((song) => song.title === 'Song 00')!;
    const fallback = songs.find((song) => song.title === 'Song 01')!;
    const statements: string[] = [];
    const engine = engineForTesting(t.f.store);
    const { exclusive } = engine;
    engine.exclusive = (fn) =>
      exclusive((q) =>
        fn({
          ...q,
          all<T>(sql: string) {
            statements.push(sql);
            return q.all<T>(sql);
          },
        })
      );
    const albumReads = () =>
      statements.filter((sql) =>
        /\b(?:FROM|JOIN) (?:albums|candidates)\b|\bPARTITION BY album_id\b/i
          .test(
            sql,
          )
      );
    for (const ref of [{ kind: 'song' as const, id: own.id }, own.id]) {
      statements.length = 0;
      const result = await t.artwork.get(ref);
      assertEquals(result.kind, 'image');
      if (result.kind === 'image') {
        assertEquals(
          new Uint8Array(await result.response.arrayBuffer()),
          image(0),
        );
        assertEquals(result.descriptor.sourceKind, 'embedded');
      }
      assertEquals(albumReads(), []);
    }
    statements.length = 0;
    assertEquals(
      (await t.artwork.describe({ kind: 'song', id: own.id })).kind,
      'image',
    );
    assertEquals(albumReads(), []);
    statements.length = 0;
    const result = await t.artwork.snapshot({ kind: 'song', id: fallback.id });
    assertEquals(result.kind, 'image');
    if (result.kind === 'image') {
      assertEquals(result.bytes, image(1));
      assertEquals(result.descriptor.sourceKind, 'album-file');
    }
    assertNotEquals(albumReads(), []);
  } finally {
    await t.close();
  }
});

Deno.test('single covers: every kind answers with its own picture, the placeholder or 404', async () => {
  const t = await setup();
  try {
    await pictured(`${t.root}/Bare/song.mp3`, undefined, {
      TALB: 'Bare',
      TPE1: 'Nobody',
      TPE2: 'Nobody',
    });
    await scanLibrary(t.f.store);
    await t.f.auth.users.create(t.f.admin.id, {
      username: 'alice',
      password: 'password-alice',
      role: 'user',
    });
    const songs = await t.library.listSongs({ size: 100, offset: 0 });
    const albums = await t.library.listAlbums({
      sort: 'name',
      size: 100,
      offset: 0,
    });
    const own = songs.find((song) => song.title === 'Song 00')!;
    const bare = songs.find((song) => song.albumName === 'Bare')!;
    const artistOf = (albumId: string | null) =>
      albums.find(({ id }) => id === albumId)!.artistId!;
    const playlist = async (public_: boolean, ids = [own.id]) =>
      (await t.playlists.create('admin', 'Mix', ids, public_)).id;
    const [open, hidden, empty] = [
      await playlist(true),
      await playlist(false),
      await playlist(true, [bare.id]),
    ];
    const station = await t.f.store.radio.create({
      name: 'Station',
      streamUrl: 'http://radio.home/stream',
      homePageUrl: null,
    });
    /** The picture's bytes and type; null is the placeholder. */
    type Answer = [Uint8Array, string] | 'drawn' | null | 'unknown';
    const cases: [ArtworkRef['kind'], string, Answer][] = [];
    for (const [n, kind] of kinds.entries()) {
      const album = albums.find(({ name }) => name === `Album 0${n}`)!;
      const embedded = kind === 'own picture' || kind === 'first track';
      const answer: Answer = kind === 'no picture'
        ? null
        : [image(n), embedded ? 'image/jpeg' : 'image/png'];
      cases.push(['album', album.id, answer]);
      for (const song of songs) {
        if (song.albumId === album.id) cases.push(['song', song.id, answer]);
      }
    }
    assertEquals(cases.length, 2 * kinds.length + 2);
    cases.push(
      ['artist', artistOf(own.albumId), [image(0), 'image/jpeg']],
      ['artist', artistOf(bare.albumId), null],
      ['podcast', 'podcast', [podcastImage, 'image/png']],
      ['podcast', 'podcast without cover', null],
      ['radio', station.id, 'drawn'],
      ['playlist', open, 'drawn'],
      ['playlist', hidden, 'unknown'],
      ['playlist', empty, null],
    );
    for (
      const kind of [
        'song',
        'album',
        'artist',
        'podcast',
        'radio',
        'playlist',
      ] as const
    ) cases.push([kind, 'no such id', 'unknown']);
    // An id belongs to its kind only.
    cases.push(['album', own.id, 'unknown'], ['song', own.albumId!, 'unknown']);

    const placeholder = new Uint8Array(
      await t.artwork.placeholder().arrayBuffer(),
    );
    const { credential } = await t.f.login('bearer', 'alice', 'password-alice');
    const unknown = await (await t.f.get(
      '/api/v1/artwork/song:missing',
      credential,
    )).json();
    const check = async (
      response: Response,
      answer: Exclude<Answer, 'unknown'>,
      where: string,
    ) => {
      assertEquals(response.status, 200, where);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (answer === 'drawn') {
        assertEquals(response.headers.get('content-type'), 'image/png', where);
        assertNotEquals(bytes, placeholder, where);
      } else {
        assertEquals(bytes, answer?.[0] ?? placeholder, where);
        if (answer) {
          assertEquals(response.headers.get('content-type'), answer[1], where);
        }
      }
    };
    for (const [kind, id, answer] of cases) {
      const where = `${kind} ${id}`;
      const response = await t.f.get(
        `/api/v1/artwork/${encodeURIComponent(`${kind}:${id}`)}`,
        credential,
      );
      if (answer === 'unknown') {
        assertEquals(response.status, 404, where);
        // Nothing tells a hidden item from one which does not exist.
        assertEquals(await response.json(), unknown, where);
      } else {
        assertEquals(
          response.headers.get('cache-control'),
          answer === null ? 'no-store' : 'private, no-cache',
          where,
        );
        assertEquals(response.headers.has('etag'), answer !== null, where);
        await check(response, answer, where);
      }
      // The ids of the older protocols don't name their kind.
      if (id === own.id || id === own.albumId) continue;
      const old = await t.artwork.cover(
        kind === 'playlist' ? `pl-${id}` : id,
        { username: 'alice' },
      );
      if (answer === 'unknown') {
        assertEquals(old.status, 404, where);
        await old.body?.cancel();
      } else await check(old, answer, where);
    }
    for (const id of [own.id, own.albumId!]) {
      await check(await t.artwork.cover(id), [image(0), 'image/jpeg'], id);
    }
  } finally {
    await t.close();
  }
});

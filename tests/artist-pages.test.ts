import { assertEquals } from '@std/assert';
import { stableId } from '../src/albums.ts';
import { type ArtworkRef, createArtwork } from '../src/artwork.ts';
import { writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { scanLibrary } from '../src/scan.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { apiFixture } from './helpers/api.ts';
import { pictured } from './helpers/pictured.ts';
import { pixelPng } from './helpers/pixel-image.ts';

/** Every place an artist's picture can come from, or fail to. */
const kinds = [
  'folder photo',
  'folder photo too large',
  'shared folder photo',
  'accepted photo',
  'suggested photo',
  'suggestion shown by another artist',
  'first album',
  'first album without a picture',
] as const;
const groups = 3;
const count = groups * kinds.length;
const nameOf = (n: number) => `Artist ${String(n).padStart(2, '0')}`;

/** Different valid images: the artist's own, and those of the two albums. */
const image = (n: number, use: 'photo' | 'first' | 'second') =>
  pixelPng(
    1,
    1,
    new Uint8Array([n, { photo: 1, first: 2, second: 3 }[use], 7, 255]),
  );

async function setup() {
  const root = await Deno.makeTempDir({ prefix: 'melofon-artist-pages-' });
  let artwork!: ReturnType<typeof createArtwork>;
  const f = await apiFixture({
    services: async (f) => {
      await createLibraries(f.store).add('Music', root);
      await f.state.set('artwork.maxSourceMegabytes', '1');
      for (let n = 0; n < count; n++) {
        const kind = kinds[n % kinds.length];
        const folder = `${root}/${nameOf(n)}`;
        for (const album of ['first', 'second'] as const) {
          await pictured(`${folder}/${album}/song.mp3`, undefined, {
            TALB: album,
            TPE1: nameOf(n),
            TPE2: nameOf(n),
          });
          if (album === 'first' && kind === 'first album without a picture') {
            continue;
          }
          await Deno.writeFile(
            `${folder}/${album}/cover.png`,
            image(n, album),
          );
        }
        if (kind === 'folder photo') {
          await Deno.writeFile(`${folder}/artist.png`, image(n, 'photo'));
        }
        if (kind === 'folder photo too large') {
          await Deno.writeFile(`${folder}/artist.png`, image(n, 'photo'));
          await Deno.truncate(`${folder}/artist.png`, 2 * 1024 * 1024);
        }
        if (kind === 'shared folder photo') {
          const shared = `${root}/Together ${n}`;
          await pictured(`${shared}/song.mp3`, undefined, {
            TALB: `Together ${n}`,
            TPE1: `${nameOf(n)}\0Guest`,
            TPE2: `${nameOf(n)}\0Guest`,
          });
          await Deno.writeFile(`${shared}/artist.png`, image(n, 'photo'));
        }
      }
      await scanLibrary(f.store);
      const suggest = async (n: number, picture: number) => {
        const written = (await writeCandidateImage(
          { path: f.cfg.dataDir },
          image(picture, 'photo'),
          'png',
        ))!;
        const [candidate] = await f.store.candidates.addCandidates([{
          entityType: 'artist',
          entityId: await stableId('artist', nameOf(n)),
          kind: 'cover',
          source: 'fixture',
          confidence: 'strong',
          imageHash: written.hash,
          imageExt: written.ext,
          libraryId: null,
          origin: 'https://fixture.test/image',
        }]);
        return candidate;
      };
      for (let n = 0; n < count; n++) {
        const kind = kinds[n % kinds.length];
        const accepted = n - n % kinds.length + kinds.indexOf('accepted photo');
        if (kind === 'suggested photo') await suggest(n, n);
        if (kind === 'suggestion shown by another artist') {
          await suggest(n, accepted);
          const { id } = await suggest(accepted, accepted);
          await f.store.candidates.setState(id, 'accepted');
        }
      }
      const library = createLibrary(f.store, undefined, {
        dataDir: f.cfg.dataDir,
        state: f.state,
      });
      artwork = createArtwork(library, {
        state: f.state,
        dataDir: f.cfg.dataDir,
        facts: f.store.artwork,
      });
      return { library, artwork };
    },
  });
  const { credential } = await f.login('bearer');
  return {
    f,
    artwork,
    async read(path: string) {
      const response = await f.get(`/api/v1${path}`, credential);
      const body = await response.json();
      assertEquals(response.status, 200, JSON.stringify(body));
      return body;
    },
    get: (path: string) => f.get(`/api/v1${path}`, credential),
    async close() {
      await f.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

type Artist = {
  id: string;
  name: string;
  artwork: { url: string; width: number } | null;
};

Deno.test('a page of artists takes as many queries as a short one', async () => {
  const t = await setup();
  try {
    const engine = engineForTesting(t.f.store);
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
    const read = async (limit: number) => {
      queries = 0;
      const { artists } = await t.read(`/artists?limit=${limit}`);
      return { artists: artists.length, queries };
    };
    // The first look at a picture stores its facts; later ones only read.
    await read(100);
    const short = await read(kinds.length);
    const long = await read(count);
    assertEquals([short.artists, long.artists], [kinds.length, count]);
    assertEquals(long.queries, short.queries);
  } finally {
    await t.close();
  }
});

Deno.test('a page of artists shows the picture which each of them has', async () => {
  const t = await setup();
  try {
    const { artists } = await t.read('/artists?limit=100') as {
      artists: Artist[];
    };
    // Twice: before and after the facts of the pictures are stored.
    for (let round = 0; round < 2; round++) {
      const refs: ArtworkRef[] = [];
      const expected: string[] = [];
      for (let n = 0; n < count; n++) {
        const kind = kinds[n % kinds.length];
        const artist = artists.find(({ name }) => name === nameOf(n))!;
        refs.push({ kind: 'artist', id: artist.id });
        const [picture, source] = {
          'folder photo': [image(n, 'photo'), 'artist-photo'],
          'folder photo too large': [image(n, 'first'), 'album-file'],
          'shared folder photo': [image(n, 'photo'), 'artist-photo'],
          'accepted photo': [image(n, 'photo'), 'artist-photo'],
          'suggested photo': [image(n, 'photo'), 'artist-photo'],
          'suggestion shown by another artist': [
            image(n, 'first'),
            'album-file',
          ],
          'first album': [image(n, 'first'), 'album-file'],
          'first album without a picture': [null, 'missing'],
        }[kind] as [Uint8Array | null, string];
        expected.push(source);
        assertEquals(artist.artwork === null, picture === null, kind);
        if (!picture) continue;
        const response = await t.get(
          artist.artwork!.url.replace('/api/v1', ''),
        );
        assertEquals(response.status, 200);
        assertEquals(
          new Uint8Array(await response.arrayBuffer()),
          picture,
          `${nameOf(n)}, ${kind}`,
        );
      }
      refs.push({ kind: 'artist', id: 'unknown' }, refs[0]);
      expected.push('unknown', expected[0]);
      const page = await t.artwork.describePage(refs);
      assertEquals<string[]>(
        page.map((item) =>
          item.kind === 'image' ? item.descriptor.sourceKind : item.kind
        ),
        expected,
      );
      const single = [];
      for (const ref of refs) single.push(await t.artwork.describe(ref));
      assertEquals(page, single);
    }
  } finally {
    await t.close();
  }
});

// What was read from a picture is answered first and stored afterwards.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createArtworkCache } from '../src/artwork-cache.ts';
import { createArtworkSources } from '../src/artwork-sources.ts';
import type { ArtworkRef } from '../src/artwork.ts';
import type {
  ArtworkSource,
  KeyedArtworkSource,
} from '../src/store/artwork.ts';
import { artworkLibrary, picture } from './helpers/artwork-library.ts';
import { createHolds } from './helpers/holds.ts';
import { eventually } from './helpers/lookup.ts';

const LIMIT = 1024 * 1024;
const settled = () => new Promise((done) => setTimeout(done, 20));

/** Sources over a store whose writes wait for `free`. */
async function heldSources(
  test: (t: {
    sources: ReturnType<typeof createArtworkSources>;
    rows: Map<string, ArtworkSource>;
    /** The keys of every write, in order. */
    writes: string[][];
    announced: string[];
    failures: unknown[];
    free(error?: Error): void;
    file(name: string, n?: number): Promise<string>;
    /** Reads this file through `reader`, and counts it. */
    ask(path: string): Promise<string | undefined>;
    reads: string[];
    /** Runs `then` when the next query has its rows, before anybody gets them. */
    duringQuery(then: () => Promise<void>): void;
    /** How often the store was asked. */
    queries(): number;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'artwork-late-' });
  const rows = new Map<string, ArtworkSource>();
  const writes: string[][] = [];
  const announced: string[] = [];
  const failures: unknown[] = [];
  const reads: string[] = [];
  let gate = Promise.withResolvers<void>();
  let meanwhile: (() => Promise<void>) | undefined;
  let queries = 0;
  async function query<T>(found: T): Promise<T> {
    queries++;
    const then = meanwhile;
    meanwhile = undefined;
    await then?.();
    return found;
  }
  const store = {
    get: (key: string) => query(rows.get(key) ?? null),
    sources: (keys: readonly string[]) =>
      query(
        new Map(keys.flatMap((key) => {
          const row = rows.get(key);
          return row ? [[key, row] as const] : [];
        })),
      ),
    async putAll(sources: readonly KeyedArtworkSource[]) {
      writes.push(sources.map(({ key }) => key));
      await gate.promise;
      for (const { key, ...source } of sources) rows.set(key, source);
    },
  };
  const sources = createArtworkSources(
    store as unknown as Parameters<typeof createArtworkSources>[0],
    createArtworkCache(`${dir}/cache`),
    () => Promise.resolve(LIMIT),
    (key) => announced.push(key),
    (error) => failures.push(error),
  );
  const free = (error?: Error) => {
    if (error) gate.reject(error);
    else gate.resolve();
    gate = Promise.withResolvers();
    gate.promise.catch(() => {});
  };
  gate.promise.catch(() => {});
  try {
    await test({
      sources,
      rows,
      writes,
      announced,
      failures,
      free,
      reads,
      duringQuery: (then) => meanwhile = then,
      queries: () => queries,
      async file(name, n = 1) {
        const path = `${dir}/${name}`;
        await Deno.writeFile(path, picture(n));
        return path;
      },
      async ask(path) {
        const image = await sources.images(LIMIT).file(
          path,
          'image-v1',
          async () => {
            reads.push(path);
            return { bytes: await Deno.readFile(path), format: 'image/png' };
          },
        );
        return image?.facts.sourceHash;
      },
    });
  } finally {
    free();
    await settled();
    free();
    await sources.idle();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test('late facts: ten requests at once read a file once, and so do later ones', () =>
  heldSources(async ({ ask, file, reads, writes, rows, free, sources }) => {
    const path = await file('a.png');
    const hashes = await Promise.all(
      Array.from({ length: 10 }, () => ask(path)),
    );
    assertEquals(new Set(hashes).size, 1);
    assert(hashes[0]);
    // Its facts are not stored yet, and known all the same.
    assertEquals(await ask(path), hashes[0]);
    assertEquals([reads.length, rows.size], [1, 0]);
    free();
    await sources.idle();
    assertEquals(rows.size, 1);
    assertEquals(await ask(path), hashes[0]);
    assertEquals([reads.length, writes.length], [1, 1]);
  }));

Deno.test('late facts: one write at a time, and only the latest of a picture waits', () =>
  heldSources(async ({ ask, file, writes, rows, free, sources }) => {
    const a = await file('a.png'), b = await file('b.png', 2);
    await ask(a);
    await ask(b);
    for (const n of [3, 4]) {
      await file('b.png', n);
      await ask(b);
    }
    assertEquals(writes, [[`image-v1:${a}`]]);
    const latest = await ask(b);
    free();
    await settled();
    assertEquals(writes.slice(1), [[`image-v1:${b}`]]);
    free();
    await sources.idle();
    assertEquals(rows.get(`image-v1:${b}`)?.facts?.sourceHash, latest);
  }));

Deno.test('late facts: a drawn picture is announced once it is stored', () =>
  heldSources(async ({ sources, announced, free }) => {
    const draw = () =>
      sources.images(LIMIT).generated(
        'playlist:one',
        'stamp',
        () => Promise.resolve({ bytes: picture(5), format: 'image/png' }),
      );
    assert(await draw());
    assert(await draw());
    await settled();
    assertEquals(announced, []);
    free();
    await sources.idle();
    assertEquals(announced, ['playlist:one']);
  }));

Deno.test('late facts: if they cannot be stored that is logged, and the file is read again', () =>
  heldSources(async (t) => {
    const path = await t.file('a.png');
    using page = t.sources.page(LIMIT);
    await page.reader.file(path, 'image-v1', async () => ({
      bytes: await Deno.readFile(path),
      format: 'image/png',
    }));
    const saved = page.save();
    // Somebody else relies on the same facts without having read them.
    using other = t.sources.page(LIMIT);
    await other.reader.file(path, 'image-v1', () => {
      throw new Error('read twice');
    });
    const alsoSaved = other.save();
    t.free(new Error('disk is full'));
    await assertRejects(() => saved, Error, 'disk is full');
    await assertRejects(() => alsoSaved, Error, 'disk is full');
    assertEquals([t.failures.length, t.rows.size], [1, 0]);
    await t.ask(path);
    assertEquals(t.reads, [path]);
    t.free();
    await t.sources.idle();
    assertEquals(t.rows.size, 1);
  }));

/** A page's look at a file which nobody has to read any more. */
const unread = () => {
  throw new Error('read twice');
};
/** Whoever asks for one picture asks the store only if nobody holds its facts. */
const single = {
  'a single request': (sources) => sources.images(LIMIT).file,
  'a speaker': (sources) => sources.cachedFile(LIMIT),
} satisfies Record<
  string,
  (sources: ReturnType<typeof createArtworkSources>) => unknown
>;
for (const [who, reader] of Object.entries(single)) {
  Deno.test(`late facts: a picture whose facts wait to be stored is known to ${who} without asking the store`, () =>
    heldSources(async (t) => {
      const path = await t.file('a.png');
      await t.ask(path);
      const before = t.queries();
      assert(await reader(t.sources)(path, 'image-v1', unread));
      assertEquals([t.queries(), t.rows.size], [before, 0]);
      assertEquals(t.reads, [path]);
    }));
}
for (
  const [when, look] of Object.entries(
    {
      'while a page asks the store': async (t, path, save) => {
        using page = t.sources.page(LIMIT);
        t.duringQuery(save);
        await page.know('image-v1', [path]);
        assertEquals(page.hasImage('image-v1', path), true);
        return await page.reader.file(path, 'image-v1', unread);
      },
      'after a page has asked the store': async (t, path, save) => {
        using page = t.sources.page(LIMIT);
        await page.know('image-v1', [path]);
        await save();
        return await page.reader.file(path, 'image-v1', unread);
      },
      'while a single request asks the store': async (t, path, save) => {
        t.duringQuery(save);
        return await single['a single request'](t.sources)(
          path,
          'image-v1',
          unread,
        );
      },
      'while a speaker asks for a cover': async (t, path, save) => {
        t.duringQuery(save);
        return await single['a speaker'](t.sources)(path, 'image-v1', unread);
      },
    } satisfies Record<
      string,
      (
        t: Parameters<Parameters<typeof heldSources>[0]>[0],
        path: string,
        save: () => Promise<void>,
      ) => Promise<unknown>
    >,
  )
) {
  for (const isRead of [false, true]) {
    // Facts which wait already answer these two: see above.
    if (!isRead && /single request|speaker/.test(when)) continue;
    const what = isRead ? 'read and stored' : 'stored';
    Deno.test(`late facts: a picture ${what} ${when} is known`, () =>
      heldSources(async (t) => {
        const path = await t.file('a.png');
        if (!isRead) await t.ask(path);
        // A speaker is not kept waiting for a file which has just been written.
        else await new Promise((done) => setTimeout(done, 1100));
        let isStored = false;
        assert(
          await look(t, path, async () => {
            if (isRead) await t.ask(path);
            t.free();
            await t.sources.idle();
            assertEquals(t.rows.size, 1);
            isStored = true;
          }),
        );
        assert(isStored, 'the facts were stored in between');
        assertEquals(t.reads, [path]);
      }));
  }
}

Deno.test('late facts: a drawing stored while a page asks for it is drawn and announced once', () =>
  heldSources(async ({ sources, announced, duringQuery, free }) => {
    let drawings = 0;
    const draw = () => {
      drawings++;
      return Promise.resolve({ bytes: picture(5), format: 'image/png' });
    };
    using page = sources.page(LIMIT);
    duringQuery(async () => {
      await sources.images(LIMIT).generated('playlist:one', 'stamp', draw);
      free();
      await sources.idle();
    });
    await page.know('playlist', ['one']);
    assert(page.generatedBefore('playlist:one', 'stamp'));
    assert(await page.images.generated('playlist:one', 'stamp', draw));
    const saved = page.save();
    await settled();
    free();
    await saved;
    assertEquals([drawings, announced], [1, ['playlist:one']]);
  }));

Deno.test('late facts: whoever acts on a drawing which is not stored yet waits for it', () =>
  heldSources(async ({ sources, free }) => {
    await sources.images(LIMIT).generated(
      'playlist:one',
      'stamp',
      () => Promise.resolve({ bytes: picture(5), format: 'image/png' }),
    );
    using page = sources.page(LIMIT);
    await page.know('playlist', ['one']);
    assert(page.generatedBefore('playlist:one', 'stamp'));
    let isSaved = false;
    const saved = page.save().then(() => isSaved = true);
    await settled();
    assertEquals(isSaved, false);
    free();
    await saved;
  }));

/** Ten albums, each with a new cover beside its song. */
async function albums(
  test: (t: {
    f: Awaited<ReturnType<typeof artworkLibrary>>;
    refs: ArtworkRef[];
    occupy(): () => Promise<void>;
  }) => Promise<void>,
) {
  const f = await artworkLibrary();
  const holds = createHolds();
  try {
    for (let n = 0; n < 10; n++) {
      await f.song(`Artist/Album ${n}/song.mp3`);
      await f.write(`Artist/Album ${n}/cover.png`, picture(n));
    }
    await f.scan();
    await f.store.openViews();
    const { rows } = await f.library.albumsPage({
      sort: 'name',
      offset: 0,
      limit: 10,
    });
    assertEquals(rows.length, 10);
    await test({
      f,
      refs: rows.map(({ id }) => ({ kind: 'album', id })),
      occupy: () => holds.occupy(f.store),
    });
  } finally {
    holds.releaseAll();
    await f.close();
  }
}

Deno.test('late facts: a page with ten new covers answers while a write is stuck, but not whoever acts on it', () =>
  albums(async ({ f, refs, occupy }) => {
    const free = occupy();
    const page = await f.artwork.describePage(refs);
    assertEquals(page.map(({ kind }) => kind), Array(10).fill('image'));
    assertEquals((await f.artwork.get(refs[0])).kind, 'image');
    let isDone = false;
    const uncertain: ArtworkRef[] = [];
    let isOneDone = false;
    const one = f.artwork.describe(refs[1], { uncertain: () => {} })
      .then(() => isOneDone = true);
    const inventory = f.artwork.describePage(refs, {
      uncertain: (ref) => uncertain.push(ref),
    }).then((described) => {
      isDone = true;
      return described;
    });
    await settled();
    assertEquals([isDone, isOneDone], [false, false]);
    await free();
    await one;
    assertEquals(await inventory, page);
    assertEquals(uncertain, []);
  }));

Deno.test('late facts: a stop waits for them, and stores what was answered', () =>
  albums(async ({ f, refs, occupy }) => {
    const free = occupy();
    await f.artwork.describePage(refs);
    let isClosed = false;
    const closing = f.artwork.close().then(() => isClosed = true);
    await settled();
    assertEquals(isClosed, false);
    await free();
    await closing;
    const covers = refs.map((_, n) =>
      `image-v1:${f.root}/Artist/Album ${n}/cover.png`
    );
    assertEquals(
      new Set((await f.store.artwork.sources(covers)).keys()),
      new Set(covers),
    );
  }));

Deno.test('late facts: a changed cover in a queue is answered at once and announced once it is stored', () =>
  albums(async ({ f, refs, occupy }) => {
    const { rows: [song] } = await f.library.songsPage({
      sort: 'name',
      offset: 0,
      limit: 1,
    });
    const ref = { kind: 'song' as const, id: song.id };
    const events: string[][] = [];
    f.notify.subscribe((types) => {
      if (types.includes('queue')) events.push(types);
    });
    f.artwork.followQueues(() => [{
      playerId: 1,
      currentEntryId: 1,
      items: [{
        id: 1,
        reference: ref,
        facts: { kind: 'song', song },
      }],
    }], f.notify);
    const [before] = await f.artwork.lastKnown([ref]);
    await f.artwork.idle();
    void refs;
    await f.write(`Artist/${song.albumName}/cover.png`, picture(77));
    const free = occupy();
    // The first answer is the last known one and asks for a check.
    assertEquals(await f.artwork.lastKnown([ref]), [before]);
    await eventually(async () => {
      const [after] = await f.artwork.lastKnown([ref]);
      return JSON.stringify(after) !== JSON.stringify(before);
    });
    await settled();
    assertEquals(events, []);
    await free();
    await f.artwork.idle();
    assertEquals(events.length, 1);
  }));

import { assert, assertEquals, assertRejects } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { createDecisions } from '../src/decisions.ts';
import { writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createTurns } from '../src/library-upload.ts';
import type { Log } from '../src/logging.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { createMedia } from '../src/media.ts';
import { createNotify } from '../src/notify.ts';
import type { LibrarySave, RelocationStep } from '../src/relocate.ts';
import { scanLibrary } from '../src/scan.ts';
import { createState } from '../src/state.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { RelocationBusyError } from '../src/store/relocations.ts';
import { rawSql } from '../src/store/testing.ts';
import { createTidyFiles } from '../src/tidy-files.ts';
import { eventually } from './helpers/lookup.ts';
import { pictured } from './helpers/pictured.ts';
import { queueClock } from './helpers/queue-clock.ts';
import {
  engineFor,
  places,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';
import { tidyFilesApi } from './helpers/tidy-files-api.ts';

const PNG = decodeBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
);

for (const step of ['named', 'recorded', 'aside'] as const) {
  Deno.test(`a save that waited through a kill (${step}) finishes the interrupted move first`, async () => {
    const killed = Promise.withResolvers<void>();
    const t = await tidyFilesApi({
      async step(at) {
        if (at !== step) return;
        killed.resolve();
        await new Promise(() => {});
      },
    });
    const { store, state, cfg } = t.f;
    await t.song('In/a.mp3');
    await t.song('In/b.mp3', { TIT2: 'Two', TRCK: '2' });
    await t.scan.run();
    await t.tidyFiles.names.change(t.library.id, { enabled: true });
    await eventually(async () => (await t.proposals()).length === 1);
    const [names] = await t.proposals();
    // Nobody saves yet, so the job stays for the next start.
    const image = (await writeCandidateImage(t.library, PNG, 'png'))!;
    const [cover] = await store.candidates.addCandidates([{
      entityType: 'album',
      entityId: names.entityId,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: t.library.id,
      origin: 'fixture',
    }]);
    const decisions = createDecisions(store, {
      dataDir: cfg.dataDir,
      moves: t.tidyFiles.moves,
    });
    await decisions.accept(cover.id);
    await decisions.accept(names.id);
    await killed.promise;

    // The next start: jobs go on before the first scan has begun.
    const next = createTidyFiles({
      store,
      media: createMedia(),
      folders: createTurns(),
    });
    const runner = await createLookupRunner({
      store,
      state,
      dataDir: cfg.dataDir,
      save: next.save,
      builtin: `${cfg.dataDir}/no-plugins`,
    });
    try {
      await eventually(async () => {
        const job = (await store.candidates.proposal(cover.id))!.publication;
        assertEquals(job.error, null);
        return job.state === 'none';
      });
      next.moves.wake();
      await eventually(async () =>
        !(await store.relocations.unfinished()).length
      );
      const to = 'Mira/Tide (2011)';
      assertEquals(Object.keys((await tree(t.root)).files).sort(), [
        `${to}/01 One.mp3`,
        `${to}/02 Two.mp3`,
        `${to}/cover.png`,
      ]);
      assertEquals(Object.values(await places(store, t.root)).sort(), [
        `${to}/01 One.mp3`,
        `${to}/02 Two.mp3`,
      ]);
    } finally {
      await runner.close();
      await next.moves.close();
      await next.names.close();
      void t.tidyFiles.moves.close();
      await t.tidyFiles.names.close();
      await t.scan.close();
      await t.f.close();
    }
  });
}

Deno.test('nothing is saved where files still have two names, and everything elsewhere', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-save-' });
  const { plan } = await relocationLibrary(dir);
  const store = await openStore(`${dir}/db`);
  let broken = true;
  const failing = {
    log: { event() {} } as unknown as Log,
    step: (step: RelocationStep) =>
      broken && step === 'folders removed'
        ? Promise.reject(new Error('EIO: i/o error'))
        : Promise.resolve(),
  };
  const files = createTidyFiles({
    store,
    media: createMedia(),
    folders: createTurns(),
    ...failing,
  });
  const saved: string[] = [];
  const save = async (libraryId: LibrarySave['libraryId'], name: string) => {
    let isRefused = false;
    await files.save({
      libraryId,
      albumId: null,
      work: () => Promise.resolve(void saved.push(name)),
      refused: () => Promise.resolve(void (isRefused = true)),
    });
    return isRefused;
  };
  try {
    await save(plan.libraryId, 'before');
    const engine = engineFor(store, failing);
    await engine.add(plan);
    assertEquals((await engine.move('plan'))!.state, 'moving');
    assertEquals(await save(plan.libraryId, 'between'), true);
    await save('another library', 'elsewhere');
    await save(null, 'nothing in a library');
    const photoIn = (id: string) => () => Promise.resolve(id);
    assertEquals(await save(photoIn(plan.libraryId), 'photo'), true);
    await save(photoIn('another library'), 'photo elsewhere');
    broken = false;
    // The save itself brings the move to its end.
    await save(plan.libraryId, 'after');
    assertEquals(await store.relocations.unfinished(), []);
    assertEquals(saved, [
      'before',
      'elsewhere',
      'nothing in a library',
      'photo elsewhere',
      'after',
    ]);
  } finally {
    await files.moves.close();
    await files.names.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** Two libraries, each with an album of two songs. The names of the first one's
 * are accepted, and its move can't be finished. A runner saves what somebody
 * accepts; its time passes only when a test says so. */
async function stuckLibrary(
  options: {
    /** What keeps the move open. */
    stuck?: (step: RelocationStep, t: { root: string }) => Promise<void>;
    seen?: (store: Store) => Store;
  } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-save-' });
  const { root, plan } = await relocationLibrary(dir);
  const store = await openStore(`${dir}/db`);
  const other = `${dir}/other`;
  await Deno.mkdir(`${other}/Nika/Ebb`, { recursive: true });
  for (const n of [1, 2]) {
    await pictured(`${other}/Nika/Ebb/${n}.mp3`, undefined, {
      TIT2: `Song ${n}`,
      TPE1: 'Nika',
      TPE2: 'Nika',
      TALB: 'Ebb',
    });
  }
  const second = await createLibraries(store).add('Other', other);
  const media = createMedia();
  await scanLibrary(store, media);
  const albums = Object.fromEntries(
    (await rawSql(store).all<{ id: string; library: string }>(
      'SELECT id, library_id AS library FROM albums',
    )).map(({ id, library }) => [library, id]),
  );
  let broken = true;
  const errors: string[] = [];
  const log = {
    event: (_name: string, { error }: { error?: unknown } = {}) =>
      void errors.push(String(error)),
  } as unknown as Log;
  const files = createTidyFiles({
    store,
    media,
    folders: createTurns(),
    log,
    step: async (step) => {
      if (broken) await options.stuck?.(step, { root });
    },
  });
  const time = queueClock();
  const notify = createNotify();
  const news: string[][] = [];
  notify.subscribe((names, keys) => {
    if (names.includes('proposals')) news.push(keys?.proposals ?? ['*']);
  });
  const state = createState(store);
  const start = () =>
    createLookupRunner({
      store: options.seen?.(store) ?? store,
      state,
      notify,
      log,
      dataDir: dir,
      save: files.save,
      clock: time.clock,
      builtin: `${dir}/no-plugins`,
    });
  let runner = await start();
  const decisions = createDecisions(store, { dataDir: dir });
  const job = async (id: string) => {
    const [row] = await rawSql(store).all<{ state: string; attempts: number }>(
      `SELECT j.state, j.attempts FROM lookup_jobs j JOIN candidates c
        ON c.publication_job_id = j.id WHERE c.id = '${id}'`,
    );
    return [row.state, row.attempts];
  };
  return {
    store,
    root,
    other,
    plan,
    files,
    time,
    errors,
    news,
    job,
    first: { library: { id: plan.libraryId, path: root } },
    second: { library: second },
    /** Leaves the move open, as whatever keeps it so does. */
    async stick() {
      const engine = engineFor(store, {
        log,
        step: async (step) => {
          await options.stuck?.(step, { root });
        },
      });
      await engine.add(plan);
      assertEquals((await engine.move('plan'))!.state, 'moving');
    },
    /** Somebody accepts a cover for the album of this library. */
    async cover(library: { id: string; path: string }): Promise<string> {
      const image = (await writeCandidateImage(library, PNG, 'png'))!;
      const [cover] = await store.candidates.addCandidates([{
        entityType: 'album',
        entityId: albums[library.id],
        kind: 'cover',
        source: 'fixture',
        confidence: 'strong',
        imageHash: image.hash,
        imageExt: image.ext,
        libraryId: library.id,
        origin: 'fixture',
      }]);
      await decisions.accept(cover.id);
      return cover.id;
    },
    /** Somebody accepts a photo for the artist of this library. */
    async photo(library: { id: string }): Promise<string> {
      const image = (await writeCandidateImage({ path: dir }, PNG, 'png'))!;
      const [{ id }] = await rawSql(store).all<{ id: string }>(
        `SELECT album_artist_id AS id FROM albums WHERE id = '${
          albums[library.id]
        }'`,
      );
      const [photo] = await store.candidates.addCandidates([{
        entityType: 'artist',
        entityId: id,
        kind: 'cover',
        source: 'fixture',
        confidence: 'strong',
        imageHash: image.hash,
        imageExt: image.ext,
        libraryId: null,
        origin: 'fixture',
      }]);
      await decisions.accept(photo.id);
      return photo.id;
    },
    /** Nobody else writes until the returned function is called. */
    async holdSaves(): Promise<() => Promise<void>> {
      const held = Promise.withResolvers<void>();
      const begun = Promise.withResolvers<void>();
      const holding = files.save({
        libraryId: null,
        albumId: null,
        work() {
          begun.resolve();
          return held.promise;
        },
        refused: () => Promise.reject(new Error('refused')),
      });
      await begun.promise;
      return () => {
        held.resolve();
        return holding;
      };
    },
    publication: async (id: string) =>
      (await store.candidates.proposal(id))!.publication,
    isSaved: (id: string) =>
      eventually(async () => (await job(id))[0] === 'done'),
    repair: () => broken = false,
    async restart() {
      await runner.close();
      runner = await start();
    },
    async close() {
      broken = false;
      await runner.close();
      await files.moves.close();
      await files.names.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
const waits = 'Waiting until the files of this library have finished moving';
/** A disk that fails at the end of every attempt. */
const failingDisk = (step: RelocationStep) =>
  step === 'folders removed'
    ? Promise.reject(new Error('EIO: i/o error'))
    : Promise.resolve();

Deno.test('a refused save waits with its reason, holds up nobody, and goes on when the move has ended', async () => {
  let broken = true;
  const t = await stuckLibrary({
    stuck: (step) => broken ? failingDisk(step) : Promise.resolve(),
  });
  try {
    const release = await t.holdSaves();
    const refused = await t.cover(t.first.library);
    const elsewhere = await t.cover(t.second.library);
    await t.stick();
    await release();
    await t.isSaved(elsewhere);
    assertEquals(await t.job(refused), ['waiting', 0]);
    const { state, error, attempts } = await t.publication(refused);
    assertEquals([state, error, attempts], [
      'pending',
      { code: 'files_moving', message: `${waits}.` },
      0,
    ]);
    assert(t.news.some((ids) => ids.includes(refused)));
    // Not tried again and again meanwhile.
    assert(t.time.delays().every((delay) => delay >= 60_000));

    // The disk works again, and the move ends without any save.
    broken = false;
    t.repair();
    t.files.moves.wake();
    await t.isSaved(refused);
    assertEquals(await t.store.relocations.unfinished(), []);
    assertEquals((await t.publication(refused)).state, 'none');
    assertEquals(
      Object.keys((await tree(t.root)).files).filter((path) =>
        path.endsWith('.png')
      ),
      ['Mira/Tide (2011)/cover.png'],
    );
  } finally {
    broken = false;
    await t.close();
  }
});

Deno.test("an artist's photo waits only for the library which has their folder", async () => {
  let broken = true;
  const t = await stuckLibrary({
    stuck: (step) => broken ? failingDisk(step) : Promise.resolve(),
  });
  try {
    await t.stick();
    const waiting = await t.photo(t.first.library);
    await eventually(async () =>
      (await t.publication(waiting)).error?.code === 'files_moving'
    );
    const photos = async () =>
      Object.keys((await tree(t.root)).files).filter((path) =>
        path.endsWith('/artist.png')
      );
    assertEquals(await photos(), []);
    await t.isSaved(await t.photo(t.second.library));
    assertEquals(
      (await tree(t.other)).files['Nika/artist.png'] !== undefined,
      true,
    );
    broken = false;
    t.repair();
    t.files.moves.wake();
    await t.isSaved(waiting);
    // The album went back, and the artist's folder with it.
    assertEquals(await photos(), ['Inbox/artist.png']);
  } finally {
    broken = false;
    await t.close();
  }
});

Deno.test('without any news a refused save tries again by itself', async () => {
  let broken = true;
  const t = await stuckLibrary({
    stuck: (step) => broken ? failingDisk(step) : Promise.resolve(),
  });
  try {
    const release = await t.holdSaves();
    const refused = await t.cover(t.first.library);
    await t.stick();
    await release();
    await eventually(async () =>
      (await t.publication(refused)).error?.code === 'files_moving'
    );
    broken = false;
    t.repair();
    await eventually(() => t.time.delays().length > 0);
    t.time.advance(Math.min(...t.time.delays()));
    // The save itself brings the move to its end.
    await t.isSaved(refused);
    assertEquals(await t.store.relocations.unfinished(), []);
    assertEquals(await t.job(refused), ['done', 1]);
  } finally {
    broken = false;
    await t.close();
  }
});

Deno.test('a cover waits while other files have the names of its album, and tags of other albums do not', async () => {
  let removed = 0;
  const t = await stuckLibrary({
    async stuck(step, { root }) {
      if (step !== 'removed' || ++removed !== 1) return;
      await Deno.writeTextFile(`${root}/Mira/Tide (2011)/02 Two.mp3`, 'other');
      await Deno.writeTextFile(`${root}/Inbox/in/a.mp3`, 'other');
    },
  });
  try {
    // Accepted before the move, and its turn comes after that.
    const release = await t.holdSaves();
    const cover = await t.cover(t.first.library);
    await t.stick();
    await release();
    await eventually(async () =>
      (await t.publication(cover)).error?.code === 'files_moving'
    );
    assertEquals(await t.job(cover), ['waiting', 0]);
    // Another yes now is told to wait, too.
    await assertRejects(
      () => createDecisions(t.store).accept(cover),
      RelocationBusyError,
    );
    const saved: string[] = [];
    await t.files.save({
      libraryId: t.first.library.id,
      albumId: 'another album',
      work: () => Promise.resolve(void saved.push('tags')),
      refused: () => Promise.resolve(void saved.push('refused')),
    });
    assertEquals(saved, ['tags']);
    await Deno.remove(`${t.root}/Mira/Tide (2011)/02 Two.mp3`);
    await Deno.remove(`${t.root}/Inbox/in/a.mp3`);
    t.files.moves.wake();
    await t.isSaved(cover);
  } finally {
    await t.close();
  }
});

Deno.test('a library that is removed in the middle of a move leaves nothing that waits', async () => {
  const t = await stuckLibrary({ stuck: failingDisk });
  try {
    await t.stick();
    await t.store.catalog.removeLibrary(t.first.library.id);
    t.files.moves.wake();
    await eventually(async () =>
      !(await t.store.relocations.unfinished()).length
    );
  } finally {
    await t.close();
  }
});

for (
  const [name, fails] of [
    ['before the work', { byId: 1 }],
    ['before the work and while that is stored', { byId: 1, finish: 3 }],
    ['when the outcome is stored', { finish: 3 }],
  ] as const
) {
  Deno.test(`a database that fails ${name} leaves no job without an outcome`, async () => {
    const left = { byId: 0, finish: 0, ...fails };
    const maybe = <T>(what: 'byId' | 'finish', work: () => Promise<T>) =>
      left[what]-- > 0
        ? Promise.reject(new Error('IO Error: no space left'))
        : work();
    const t = await stuckLibrary({
      seen: (store) => ({
        ...store,
        candidates: {
          ...store.candidates,
          byId: (id) => maybe('byId', () => store.candidates.byId(id)),
        },
        lookups: {
          ...store.lookups,
          finish: (...args) =>
            maybe('finish', () => store.lookups.finish(...args)),
        },
      }),
    });
    try {
      const cover = await t.cover(t.second.library);
      // Without a restart, whose reset would hide it.
      for (let n = 0; n < 8; n++) {
        await eventually(async () =>
          (await t.job(cover))[0] === 'done' || t.time.delays().length > 0
        );
        if ((await t.job(cover))[0] === 'done') break;
        t.time.advance(Math.min(...t.time.delays()));
      }
      await t.isSaved(cover);
      // What failed before the work was no attempt.
      if ('byId' in fails) assertEquals(await t.job(cover), ['done', 1]);
    } finally {
      await t.close();
    }
  });
}

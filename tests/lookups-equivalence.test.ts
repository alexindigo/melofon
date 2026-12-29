import { assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { parseManifest } from '../src/lookups/manifest.ts';
import { createLyrics, lyricsCollectionHash } from '../src/lyrics.ts';
import { rawSql } from '../src/store/testing.ts';
import {
  type LookupLibrary,
  lookupLibrary,
  sourceManifest,
  TYPES,
} from './helpers/lookup-library.ts';
import { lookupLyrics } from './helpers/lyrics-lookup.ts';
import { queueClock } from './helpers/queue-clock.ts';
import {
  bringBack,
  exists,
  fileChanges,
  filesIn,
  randomFrom,
  removeFiles,
  toggleReach,
} from './helpers/random-library.ts';
import { wholeLibraryLookups } from './helpers/whole-library-lookups.ts';

/** The second one needs IDs, which come and go with other items. */
const MANIFESTS = {
  one: {},
  two: {
    capabilities: TYPES.map((type) => ({
      ...type,
      requires: type.accepts === 'album' ? [] : ['artist.id.mbid'],
    })),
  },
};
const SOURCES = Object.entries(MANIFESTS).map(([id, overrides]) => ({
  id,
  capabilities: parseManifest(sourceManifest(overrides), id).capabilities,
}));
const reference = (f: LookupLibrary, before?: string) =>
  wholeLibraryLookups(f.store, f.state, `${f.dir}/data`, SOURCES, before);

async function asked(f: LookupLibrary): Promise<Set<string>> {
  const rows = await rawSql(f.store).all<{ job: string }>(
    `SELECT DISTINCT concat_ws(' ', plugin, entity_type, entity_id, facts_hash)
      AS job FROM lookup_jobs`,
  );
  return new Set(rows.map((row) => row.job));
}

/** Names what is in a job, for a readable failure. */
async function named(f: LookupLibrary, jobs: Iterable<string>) {
  const names = new Map(
    (await rawSql(f.store).all<{ id: string; name: string }>(
      `SELECT id, coalesce(name, '?') AS name FROM albums
      UNION ALL SELECT id, name FROM artists
      UNION ALL SELECT id, path FROM files`,
    )).map((row) => [row.id, row.name]),
  );
  return [...jobs].map((job) => {
    const [plugin, type, id] = job.split(' ');
    return `${plugin} ${type} ${names.get(id) ?? 'gone'}`;
  }).sort();
}

/** A strong proposal from elsewhere, or a decision against the one there is. */
async function decide(
  { store }: LookupLibrary,
  entityType: 'artist' | 'song',
  entityId: string,
) {
  const [known] = await store.candidates.candidatesFor(entityType, entityId);
  const lyrics = entityType === 'song';
  if (known) {
    await store.candidates.setState(
      known.id,
      known.state === 'rejected' ? lyrics ? 'open' : 'accepted' : 'rejected',
    );
    return;
  }
  const origin = 'https://provenance.invalid/elsewhere';
  const [added] = await store.candidates.addCandidates([{
    entityType,
    entityId,
    kind: lyrics ? 'lyrics' : 'cover',
    source: 'elsewhere',
    confidence: 'strong',
    // Artists may share one, as after a duet.
    imageHash: lyrics ? await lyricsCollectionHash(lookupLyrics) : 'photo',
    imageExt: lyrics ? 'lyrics' : 'jpg',
    libraryId: null,
    origin,
    details: lyrics ? { lyrics: { origin, entries: lookupLyrics } } : {},
  }]);
  if (!lyrics) await store.candidates.setState(added.id, 'accepted');
}

for (const seed of [1, 2, 6]) {
  Deno.test(`a random series of changes, scans, settings and restarts asks for what looking everywhere asks for (seed ${seed})`, async () => {
    const f = await lookupLibrary();
    const random = randomFrom(seed);
    const pick = <T>(values: readonly T[]): T =>
      values[Math.floor(random() * values.length)];
    const log: string[] = [];
    const time = queueClock();
    const everAsked = new Set<string>();
    const more = `${f.dir}/more`;
    await Deno.mkdir(more);
    const roots = [f.root, more];
    const [files, others] = roots.map((root) => fileChanges(root, random));
    for (const [id, overrides] of Object.entries(MANIFESTS)) {
      await f.source(id, overrides);
    }
    await f.state.set('lookups.plugin.one.settings.finding', 'Title 2');
    let runner = await f.start(time.clock);
    const libraryAt = async (path: string) =>
      (await f.store.catalog.listLibraries()).find((l) => l.path === path);
    async function scanFolder(mode: 'quick' | 'full') {
      const folder = files.folder();
      if (await exists(`${f.root}/${folder}`)) await f.scan(mode, folder);
    }
    const actions: Record<string, () => Promise<unknown>> = {
      ...files.changes,
      'change the other library': () => pick(Object.values(others.changes))(),
      'change it more': () => others.changes['write a song'](),
      async 'other library on or off'() {
        const libraries = createLibraries(f.store);
        const known = await libraryAt(more);
        if (known) await libraries.remove(known.id);
        else if ((await Deno.stat(more)).mode! & 0o400) {
          await libraries.add('More', more);
        }
      },
      async 'move to the other library'() {
        const folder = files.folder();
        const [from, to] = random() < 0.5 ? roots : roots.toReversed();
        if (!await exists(`${from}/${folder}`)) return;
        if (await exists(`${to}/${folder}`)) return;
        await Deno.mkdir(`${to}/${folder}/..`, { recursive: true });
        await Deno.rename(`${from}/${folder}`, `${to}/${folder}`);
      },
      'rename the library': () =>
        createLibraries(f.store).update(f.libraryId, {
          name: `Music ${pick([0, 1, 2])}`,
        }),
      async 'decide on a photo'() {
        const ids = await f.store.catalog.artistIds();
        if (ids.length) await decide(f, 'artist', pick(ids));
      },
      async 'decide on lyrics'() {
        const songs = await f.store.catalog.listSongs({ offset: 0, size: 100 });
        if (songs.length) await decide(f, 'song', pick(songs).id);
      },
      'source on or off': () =>
        f.state.set(
          `lookups.plugin.${pick(SOURCES).id}.enabled`,
          pick(['true', 'false']),
        ),
      'source fails for some': () =>
        f.state.set(
          `lookups.plugin.${pick(SOURCES).id}.settings.failing`,
          pick(['', 'Ann,Title 1', 'First,Title 2']),
        ),
      'room for lyrics': () =>
        f.state.set('lyrics.maxBytes', pick(['20', '1048576'])),
      'a day later': () => Promise.resolve(time.advance(86400000)),
      'answers expire': () => f.store.lookups.purgeFinished(Date.now() + 1000),
      async 'read-only or not'() {
        await Deno.chmod(f.root, pick([0o755, 0o755, 0o555]));
      },
      'folder in reach or not': () =>
        toggleReach(`${f.root}/${files.folder()}`),
      async 'song in reach or not'() {
        const songs = await filesIn(f.root, '.mp3');
        if (songs.length) await toggleReach(pick(songs));
      },
      'other library in reach or not': () => toggleReach(more),
      async restart() {
        if (random() < 0.5) await f.reopen();
        runner = await f.start(time.clock);
      },
      quick: () => f.scan('quick'),
      full: () => f.scan('full'),
      'quick again': () => f.scan('quick'),
      'quick, one folder': () => scanFolder('quick'),
      'full, one folder': () => scanFolder('full'),
    };
    const got = new Set<string>();
    const record = async () => {
      // The first source may have found lyrics since the others were asked.
      for (const job of await reference(f, 'one')) everAsked.add(job);
      for (const job of await asked(f)) got.add(job);
    };
    try {
      for (let step = 0; step < 80; step++) {
        const name = pick(Object.keys(actions));
        log.push(name);
        try {
          await actions[name]();
        } catch (error) {
          // A read-only folder refuses some of the changes.
          if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
        }
        await record();
        // Sometimes the next step comes while the pass is still running.
        if (random() < 0.7) await runner.afterScan();
      }
      const steps = `seed ${seed}: ${log.join(', ')}`;
      // Everything can be asked and seen again. No full scan helps out.
      for (const root of roots) await bringBack(root);
      for (const { id } of SOURCES) {
        await f.state.set(`lookups.plugin.${id}.enabled`, 'true');
      }
      await record();
      const compare = async (when: string) => {
        await f.scan('quick');
        await runner.afterScan();
        const wanted = await reference(f);
        assertEquals(
          await named(f, wanted.difference(await asked(f))),
          [],
          `forgotten ${when}, ${steps}`,
        );
        await record();
        assertEquals(
          await named(f, got.difference(everAsked)),
          [],
          `needless ${when}, ${steps}`,
        );
      };
      await compare('in the end');
      // What was there until now is the hardest to miss: no song changes.
      for (const name of [/^cover/, /^artist/, /\.lrc$/]) {
        for (const root of roots) await removeFiles(root, name);
        await compare(`without ${name}`);
      }
      for (
        const { id } of await rawSql(f.store).all<{ id: string }>(
          `SELECT id FROM candidates WHERE source IN ('elsewhere', 'one')`,
        )
      ) await f.store.candidates.setState(id, 'rejected');
      await compare('without proposals');
      // A full scan looks at everything again, but it can't read all of it.
      const lyrics = createLyrics(f.store, f.state);
      const embedded = new Set<string>();
      for (const root of roots) {
        for (const song of await filesIn(root, '.mp3')) {
          const found = await lyrics.sources(song);
          if (found.some(({ origin }) => origin === 'embedded')) {
            embedded.add(song);
          }
          await Deno.writeTextFile(
            song.replace(/mp3$/, 'lrc'),
            '[00:01.00]Words',
          );
        }
      }
      await compare('with lyrics everywhere');
      for (const root of roots) {
        for (const song of await filesIn(root, '.mp3')) {
          if (random() < 0.4) await toggleReach(song);
        }
      }
      await toggleReach(`${f.root}/${files.folder()}`);
      if (random() < 0.5) await toggleReach(more);
      for (const root of roots) {
        for (const path of await filesIn(root, '.lrc')) await Deno.remove(path);
      }
      await f.scan('full');
      await runner.afterScan();
      const paths = new Map(
        (await f.store.catalog.listSongs({ offset: 0, size: 1000 })).map((
          { id, path },
        ) => [id, path]),
      );
      const readable = (read: Promise<unknown>) =>
        read.then(() => true, () => false);
      /** Whether nobody can tell now if the song still has lyrics. */
      const unknown = async (path: string) =>
        !await readable(
          Deno.stat(`${path.slice(0, path.lastIndexOf('/'))}/.`),
        ) ||
        embedded.has(path) && !await readable(Deno.readFile(path));
      const forgotten = [];
      for (const job of (await reference(f)).difference(await asked(f))) {
        const [, , id] = job.split(' ');
        const path = paths.get(id);
        // A picture is known to be there while its song has not changed.
        const pictures = (await f.store.catalog.songFileFacts({ albums: [id] }))
          .filter((song) => song.hasPicture);
        if (!pictures.length && (!path || !await unknown(path))) {
          forgotten.push(job);
        }
      }
      assertEquals(
        await named(f, forgotten),
        [],
        `forgotten out of reach, ${steps}`,
      );
    } finally {
      await f.close();
    }
  });
}

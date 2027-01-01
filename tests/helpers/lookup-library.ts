/** A library with one or two sources which take albums, artists and songs, and
 * everything a test needs to see what they were asked. */
import { createLibraries } from '../../src/libraries.ts';
import { createLookupRunner } from '../../src/lookups/runner.ts';
import type { QueueClock } from '../../src/lookups/queue.ts';
import type { Log } from '../../src/logging.ts';
import { createNotify } from '../../src/notify.ts';
import { scanLibrary } from '../../src/scan.ts';
import { createState } from '../../src/state.ts';
import { engineForTesting } from '../../src/store/engine.ts';
import { openStore } from '../../src/store/index.ts';
import { rawSql } from '../../src/store/testing.ts';
import { eventually, lookupManifest, lookupPlugin } from './lookup.ts';
import { bringBack } from './random-library.ts';
import { tagged } from './tagged.ts';

export const TYPES = [
  {
    id: 'cover',
    accepts: 'album',
    provides: ['album.image.front'],
    requires: [],
  },
  {
    id: 'photo',
    accepts: 'artist',
    provides: ['artist.image.primary'],
    requires: [],
  },
  { id: 'words', accepts: 'track', provides: ['track.lyrics'], requires: [] },
];

/** It fails for whatever its one setting names, finds lyrics for what the
 * other one names, and nothing otherwise. */
const CODE = `const named = (item, names) => names.split(',').some((name) =>
  name && (item.name ?? item.title ?? '').startsWith(name));
const answer = (item, { settings }) => {
  if (named(item, settings.failing)) throw new Error('fixture failure');
  return { candidates: [] };
};
const words = (item, ctx) => {
  const nothing = answer(item, ctx);
  if (!named(item, ctx.settings.finding)) return nothing;
  return { candidates: [{
    target: { type: 'track', id: item.id },
    confidence: 'strong',
    values: { 'track.lyrics': {
      url: 'https://provenance.invalid/found',
      entries: [{ language: 'eng', synced: false, lines: [{ text: 'Found' }] }],
    } },
  }] };
};
export default { cover: answer, photo: answer, words, more: answer };`;

export const sourceManifest = (overrides: Record<string, unknown> = {}) =>
  lookupManifest({
    capabilities: TYPES,
    network: { hosts: [], ratePerMinute: 600000 },
    settings: {
      type: 'object',
      properties: {
        failing: { type: 'string', default: '' },
        finding: { type: 'string', default: '' },
      },
    },
    ...overrides,
  });

export async function lookupLibrary() {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'lookup-library-' }),
  );
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  let store = await openStore(`${dir}/data`);
  let state = createState(store);
  const notify = createNotify();
  const library = await createLibraries(store).add('Music', root);
  await state.set('lookups.maxAttempts', '1');
  let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
  let statements = 0;
  const count = () => {
    const engine = engineForTesting(store);
    const exclusive = engine.exclusive;
    engine.exclusive = (work) =>
      exclusive((q) =>
        work({
          ...q,
          run: (sql) => (statements++, q.run(sql)),
          all: (sql, values) => (statements++, q.all(sql, values)),
        })
      );
  };
  count();
  let cut = 0;
  const f = {
    dir,
    root,
    libraryId: library.id,
    get store() {
      return store;
    },
    get state() {
      return state;
    },
    source: (id = 'fixture', overrides?: Record<string, unknown>) =>
      lookupPlugin(`${dir}/lookups`, CODE, id, sourceManifest(overrides)),
    async start(clock?: QueueClock, log?: Log) {
      await runner?.close();
      runner = await createLookupRunner({
        store,
        state,
        dataDir: `${dir}/data`,
        builtin: `${dir}/lookups`,
        notify,
        clock,
        log,
      });
      return runner;
    },
    /** Ends the runner at once, as a stop of the server does. */
    async stop() {
      await runner?.close();
      runner = undefined;
    },
    /** Closes the database too, and opens it again. */
    async reopen() {
      await f.stop();
      await store.close();
      store = await openStore(`${dir}/data`);
      state = createState(store);
      count();
    },
    /** A song whose audio nobody else has. */
    async song(rel: string, tags: Record<string, string> = {}) {
      const path = `${root}/${rel}`;
      const parts = rel.split('/');
      await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), {
        recursive: true,
      });
      await tagged(path, {
        TIT2: parts.at(-1)!.replace(/\.mp3$/, ''),
        TPE1: parts[0],
        TALB: parts.at(-2)!,
        ...tags,
      });
      const { size } = await Deno.stat(path);
      await Deno.truncate(path, size - 100 * ++cut);
    },
    write: (rel: string, text: string) =>
      Deno.writeTextFile(`${root}/${rel}`, text),
    remove: (rel: string) => Deno.remove(`${root}/${rel}`, { recursive: true }),
    scan: (
      mode: 'quick' | 'full' = 'quick',
      folder?: string,
      signal?: AbortSignal,
    ) =>
      scanLibrary(store, undefined, undefined, undefined, {
        mode,
        signal,
        ...(folder === undefined
          ? {}
          : { scope: { folder: { libraryId: library.id, path: folder } } }),
      }),
    /** Scans, and waits until everything found is asked and answered. */
    async scanned(mode?: 'quick' | 'full', folder?: string) {
      await f.scan(mode, folder);
      await runner!.afterScan();
      await f.answered();
    },
    answered: () =>
      eventually(async () =>
        (await rawSql(store).all(
          `SELECT id FROM lookup_jobs WHERE state IN ('waiting', 'active')
          AND not_before <= now()`,
        )).length === 0
      ),
    /** What was asked, in readable form and without repetitions. */
    async asked(plugin = 'fixture', state?: string): Promise<string[]> {
      const rows = await rawSql(store).all<{ name: string }>(
        `SELECT DISTINCT j.entity_type || ' ' || coalesce(al.name, ar.name,
          s.title, 'gone') AS name
        FROM lookup_jobs j
        LEFT JOIN albums al ON j.entity_type = 'album' AND al.id = j.entity_id
        LEFT JOIN artists ar ON j.entity_type = 'artist' AND ar.id = j.entity_id
        LEFT JOIN files s ON j.entity_type = 'song' AND s.id = j.entity_id
        WHERE j.plugin = '${plugin}'
          ${state ? `AND j.state = '${state}'` : ''} ORDER BY name`,
      );
      return rows.map((row) => row.name);
    },
    /** Every job there is, also repeated ones. */
    async jobs(): Promise<number> {
      const [{ n }] = await rawSql(store).all<{ n: bigint }>(
        'SELECT count(*) AS n FROM lookup_jobs',
      );
      return Number(n);
    },
    /** Forgets what was asked, so that a test sees what comes next. */
    async forget() {
      await rawSql(store).run('DELETE FROM lookup_jobs');
    },
    async statements(work: () => Promise<unknown>) {
      const before = statements;
      await work();
      return statements - before;
    },
    async close() {
      await runner?.close();
      await store.close();
      await bringBack(dir);
      await Deno.remove(dir, { recursive: true });
    },
  };
  return f;
}
export type LookupLibrary = Awaited<ReturnType<typeof lookupLibrary>>;

// The API with everything that moves files, on a library with real songs.
import { assertEquals } from '@std/assert';
import { dirname } from 'node:path';
import type { Proposal } from '../../web/src/protocol/admin.ts';
import { createDecisions } from '../../src/decisions.ts';
import { createLibraries } from '../../src/libraries.ts';
import { createLibraryUpload, createTurns } from '../../src/library-upload.ts';
import { createLibrary } from '../../src/library.ts';
import { createLookupRunner } from '../../src/lookups/runner.ts';
import { createMedia } from '../../src/media.ts';
import { createScan } from '../../src/scan.ts';
import { createStream } from '../../src/stream.ts';
import { createTidyFiles } from '../../src/tidy-files.ts';
import { apiFixture } from './api.ts';
import { pictured } from './pictured.ts';

export const proposalsPath = '/api/v1/admin/proposals';

/** Everything that a restart makes anew. */
async function startServices(
  { store, state, notify, cfg }: Fixture,
  options: Options,
) {
  const media = createMedia();
  const folders = createTurns();
  const tidyFiles = createTidyFiles({
    store,
    media,
    notify,
    folders,
    ...options,
  });
  const scan = createScan(store, media, {
    state,
    notify,
    log: options.log,
    relocations: tidyFiles.relocations,
  });
  tidyFiles.follow(scan);
  const libraries = createLibraries(store, { scan, notify });
  // Saves tags and covers, one job at a time and in turn with the moves.
  const saves = options.saves
    ? await createLookupRunner({
      store,
      state,
      dataDir: cfg.dataDir,
      notify,
      scan,
      save: tidyFiles.save,
      builtin: `${cfg.dataDir}/no-plugins`,
    })
    : null;
  return {
    saves,
    tidyFiles,
    scan,
    libraries,
    libraryUpload: await createLibraryUpload({
      libraries,
      state,
      media,
      scan,
      turns: folders,
    }),
    decisions: createDecisions(store, {
      dataDir: cfg.dataDir,
      notify,
      moves: tidyFiles.moves,
      fixDismissed: () => void tidyFiles.names.refresh(),
    }),
  };
}
type Options = Partial<Parameters<typeof createTidyFiles>[0]> & {
  /** Accepted tag fixes and covers are saved too. */
  saves?: boolean;
};
type Services = Awaited<ReturnType<typeof startServices>>;
type Fixture = Parameters<
  NonNullable<NonNullable<Parameters<typeof apiFixture>[0]>['services']>
>[0];

export async function tidyFilesApi(options: Options = {}) {
  let now!: Services;
  let given!: Fixture;
  /** Requests reach whatever runs now. */
  const running = <T extends object>(service: () => T): T =>
    new Proxy({} as T, { get: (_, key) => Reflect.get(service(), key) });
  const f = await apiFixture({
    async services(fixture) {
      given = fixture;
      now = await startServices(fixture, options);
      return {
        scan: running(() => now.scan),
        libraries: running(() => now.libraries),
        libraryUpload: running(() => now.libraryUpload),
        decisions: running(() => now.decisions),
        tidyFiles: running(() => now.tidyFiles.service),
        library: createLibrary(fixture.store),
        stream: createStream(createMedia(), fixture.cfg),
      };
    },
  });
  async function stop({ tidyFiles, scan, libraryUpload, saves }: Services) {
    await saves?.close();
    await libraryUpload.close();
    await tidyFiles.names.close();
    await scan.close();
  }
  const root = `${f.dir}/music`;
  await Deno.mkdir(root);
  const library = await createLibraries(f.store).add('Music', root);
  const { credential } = await f.login('bearer');
  let songs = 0;
  async function call(path: string, method = 'GET', body?: unknown) {
    const response = method === 'GET'
      ? await f.get(path, credential)
      : await f.json(path, method, body ?? {}, credential);
    const value = await response.json();
    return { status: response.status, ...value };
  }
  return {
    f,
    root,
    library,
    get scan() {
      return now.scan;
    },
    get tidyFiles() {
      return now.tidyFiles;
    },
    /** After a step that never went on, as after a kill: what ran is left as it
     * is, and everything starts again on the same files and database. */
    async restartAfterKill() {
      // Nothing waits for what will never end.
      void now.tidyFiles.moves.close();
      void now.saves?.close();
      now.libraryUpload.cancel();
      now.scan.cancel();
      await now.tidyFiles.names.close();
      now = await startServices(given, options);
      // Like the server does it, so that the next kill can come at once.
      await now.scan.request({ mode: 'full' });
      now.tidyFiles.moves.wake();
    },
    /** Whatever is not saved by now stays as it is. */
    endSaves: () => now.saves?.close(),
    call,
    async song(path: string, tags: Record<string, string> = {}) {
      const place = `${root}/${path}`;
      await Deno.mkdir(dirname(place), { recursive: true });
      await pictured(place, undefined, {
        TIT2: 'One',
        TRCK: '1',
        TALB: 'Tide',
        TPE1: 'Mira',
        TPE2: 'Mira',
        TDRC: '2011',
        ...tags,
      });
      const { size } = await Deno.stat(place);
      await Deno.truncate(place, size - 420 * ++songs);
    },
    async file(path: string) {
      await Deno.mkdir(dirname(`${root}/${path}`), { recursive: true });
      await Deno.writeTextFile(`${root}/${path}`, path);
    },
    async proposals(query = 'state=open'): Promise<Proposal[]> {
      const page = await call(`${proposalsPath}?kind=path&${query}`);
      assertEquals(page.status, 200, JSON.stringify(page));
      return page.proposals;
    },
    async close() {
      await now.tidyFiles.moves.close();
      await stop(now);
      await f.close();
    },
  };
}

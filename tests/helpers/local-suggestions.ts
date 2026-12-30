import { assert, assertEquals } from '@std/assert';
import { createDecisions } from '../../src/decisions.ts';
import { createLibraries } from '../../src/libraries.ts';
import {
  createLyrics,
  lyricsCollectionHash,
  type LyricsEntry,
} from '../../src/lyrics.ts';
import { createNotify, type NotifyAudience } from '../../src/notify.ts';
import { scanLibrary } from '../../src/scan.ts';
import type { ScanMode } from '../../src/store/scan.ts';
import { openStore } from '../../src/store/index.ts';
import { createUnify } from '../../src/unify.ts';
import { tagged } from './tagged.ts';

export type Announced = { ids?: string[]; audience: NotifyAudience };

/** One album with one song. */
async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'local-suggestions-' });
  const root = `${dir}/music`;
  const album = `${root}/Artist/Album`;
  await Deno.mkdir(album, { recursive: true });
  const store = await openStore(`${dir}/db`);
  /** The song as another program would save it, with these lyrics alone. */
  const embed = (...lyrics: string[]) =>
    tagged(`${album}/song.mp3`, [
      ['TIT2', 'Song'],
      ['TPE1', 'Artist'],
      ['TALB', 'Album'],
      ...lyrics.map((text): [string, string] => ['USLT', text]),
    ]);
  await embed();
  await createLibraries(store).add('Fixture', root);
  /** The `proposals` events of one scan. */
  const scan = async (mode: ScanMode = 'full', signal?: AbortSignal) => {
    const events: Announced[] = [];
    const notify = createNotify();
    notify.subscribe((types, keys, audience) => {
      if (types.includes('proposals')) {
        events.push({ ids: keys?.proposals, audience });
      }
    });
    try {
      await scanLibrary(store, undefined, undefined, undefined, {
        mode,
        notify,
        signal,
      });
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
    return events;
  };
  await scan();
  const [song] = await store.catalog.scanFilesSnapshot();
  const suggested = async (
    type: 'song' | 'album' | 'artist' = 'song',
    id = song.id,
  ) =>
    (await store.candidates.candidatesFor(type, id)).filter((row) =>
      row.state === 'open' && row.source === 'local'
    );
  return {
    root,
    album,
    store,
    song,
    embed,
    scan,
    suggested,
    write: (name: string, text: string) =>
      Deno.writeTextFile(`${album}/${name}`, text),
    /** What nobody has archived or decided yet. */
    news: async () =>
      (await suggested()).filter((row) => !row.details.preserved),
    async found(entries: LyricsEntry[]) {
      const [added] = await store.candidates.addCandidates([{
        entityType: 'song',
        entityId: song.id,
        kind: 'lyrics',
        source: 'online',
        confidence: 'strong',
        imageHash: await lyricsCollectionHash(entries),
        imageExt: 'lyrics',
        libraryId: song.libraryId,
        origin: 'https://lyrics.invalid/song',
        details: { lyrics: { entries } },
      }]);
      return added;
    },
    async accept(id: string, lyricsEntries?: number[]) {
      const accepted = await createDecisions(store).accept(
        id,
        lyricsEntries && { lyricsEntries },
      );
      const job = await store.lookups.claimNext('core.unify');
      assert(job);
      await createUnify(store)(job, new AbortController().signal);
      await store.lookups.finish(job.id, { state: 'done' });
      assertEquals(
        (await store.candidates.byId(accepted.id))?.state,
        'accepted',
      );
      return accepted;
    },
    shown: () => createLyrics(store).bySongId(song.id),
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

export function suggestionTest(
  name: string,
  run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  Deno.test(`local suggestions: ${name}`, async () => {
    const f = await setup();
    try {
      await run(f);
    } finally {
      await f.close();
    }
  });
}

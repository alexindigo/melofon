/** What the lookups asked for before they knew what had changed: after every
 * scan they read every album, artist and song again, one by one. It is kept as
 * the reference, since looking only at changes must ask for the same. */
import { readDirect } from '../../src/artwork-sources.ts';
import { libraryImagesWritable } from '../../src/images.ts';
import { createLibrary } from '../../src/library.ts';
import { albumFacts, factsHash } from '../../src/lookups/album-facts.ts';
import type { Capability } from '../../src/lookups/manifest.ts';
import { referenceFacts } from '../../src/lookups/reference-facts.ts';
import { createLyrics } from '../../src/lyrics.ts';
import type { State } from '../../src/state.ts';
import type { Store } from '../../src/store/index.ts';

export async function wholeLibraryLookups(
  store: Store,
  state: State,
  dataDir: string,
  sources: { id: string; capabilities: Capability[] }[],
  /** As if this source had not found any lyrics yet. */
  before?: string,
): Promise<Set<string>> {
  const library = createLibrary(store, undefined, { dataDir, state });
  const lyrics = createLyrics(store, state);
  const jobs = new Set<string>();
  const ask = async (
    accepts: Capability['accepts'],
    type: string,
    facts: Parameters<typeof factsHash>[1],
  ) => {
    for (const { id, capabilities } of sources) {
      for (const capability of capabilities) {
        if (capability.accepts !== accepts) continue;
        const known: Record<string, Record<string, string>> =
          facts.type === 'track'
            ? { track: facts.ids, artist: facts.artistIds }
            : { [facts.type]: facts.ids };
        if (
          !capability.requires.every((name) => {
            const [type, , id] = name.split('.');
            return known[type]?.[id];
          })
        ) continue;
        jobs.add(
          [id, type, facts.id, await factsHash(capability, facts)].join(' '),
        );
      }
    }
  };
  const all = { offset: 0, size: 10000 };
  const libraries = await store.catalog.listLibraries();
  for (const { id } of await library.listAlbums({ ...all, sort: 'name' })) {
    const facts = await albumFacts(store, id);
    if (!facts) continue;
    const owner = libraries.find((l) => l.id === facts.library.id)!;
    // One which is away failed the whole pass. Now its albums wait for it.
    if (!await libraryImagesWritable(owner).catch(() => false)) continue;
    if (await library.albumCoverPath(id)) continue;
    let embedded = false;
    for (const track of facts.tracks) {
      embedded ||= !!await library.embeddedCover(
        String(track.id),
        Infinity,
        readDirect,
      );
    }
    if (!embedded) await ask('album', 'album', facts);
  }
  for (const id of await library.artistIds()) {
    const facts = await referenceFacts(store, 'artist', id);
    if (facts && await library.artistPhotoMissing(id)) {
      await ask('artist', 'artist', facts);
    }
  }
  for (const { id } of await library.listSongs(all)) {
    if ((await lyrics.bySongId(id)).length) {
      const path = await store.catalog.songPath(id);
      const others = (await store.candidates.candidatesFor('song', id)).filter(
        ({ kind, state, confidence, source }) =>
          kind === 'lyrics' && state === 'open' && confidence === 'strong' &&
          source !== before,
      );
      if (
        before === undefined || others.length ||
        (await lyrics.sources(path!)).length
      ) continue;
    }
    const facts = await referenceFacts(store, 'track', id);
    if (facts) await ask('track', 'song', facts);
  }
  return jobs;
}

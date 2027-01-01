/** The artwork inventory from before it knew what had changed: after every scan
 * it described everything there is. It is kept as the reference, since looking
 * only at changes must leave nothing missing which this one would have found. */
import { equal } from '@std/assert';
import type { ArtworkService } from '../../src/artwork.ts';
import { artworkPages } from '../../src/artwork/background.ts';
import type { ArtworkReference } from '../../src/store/artwork.ts';
import type { Store } from '../../src/store/index.ts';
import { rawSql } from '../../src/store/testing.ts';

export function everyArtwork(store: Store): Promise<ArtworkReference[]> {
  return rawSql(store).all<ArtworkReference>(
    `SELECT 'song' AS kind, id, NULL::VARCHAR AS username FROM files
     UNION ALL SELECT 'album', id, NULL FROM albums
     UNION ALL SELECT 'artist', id, NULL FROM artists
     UNION ALL SELECT 'radio', id, NULL FROM radio_stations
     UNION ALL SELECT 'podcast', id, NULL FROM podcast_channels
     UNION ALL SELECT 'playlist', p.id, u.name FROM playlists p
       JOIN users u ON u.id = p.user_id`,
  );
}

/** Under a size limit which was there only for a moment, another item found this
 * file too large. It is read once more when it is shown, and not missing. */
const tooLargeOnce = (
  before: { signature: string; facts: unknown } | undefined,
  signature: string,
) =>
  before?.facts === null &&
  before.signature.split(':')[0] !== signature.split(':')[0];

/** The items for which it would have computed a preview, and the files whose
 * facts are not known or not true any more. It also read files again of which
 * only the change time had moved, and found the same: nothing was missing. */
export async function missingArtwork(
  store: Store,
  artwork: ArtworkService,
): Promise<string[]> {
  const missing: string[] = [];
  const { putAll } = store.artwork;
  for (const page of artworkPages(await everyArtwork(store))) {
    const read: string[] = [];
    store.artwork.putAll = async (sources) => {
      const known = await store.artwork.sources(sources.map(({ key }) => key));
      for (const { key, signature, facts } of sources) {
        const before = known.get(key);
        if (
          !equal(before?.facts, facts) && !tooLargeOnce(before, signature)
        ) read.push(`read ${key}`);
      }
    };
    try {
      const username = page[0].username ?? undefined;
      const described = await artwork.describePage(page, { username });
      for (const [i, item] of described.entries()) {
        if (item.kind !== 'image' || item.descriptor.thumbHash) continue;
        // One which nobody can decode has none, however often it is tried.
        const pixels = await artwork.pixels(page[i], { username, size: 100 });
        if (pixels.kind === 'pixels') {
          missing.push(`${page[i].kind} ${page[i].id}`);
        }
      }
      // What was read is stored after the answer.
      await artwork.idle();
    } finally {
      store.artwork.putAll = putAll;
    }
    missing.push(...read);
  }
  return missing.sort();
}

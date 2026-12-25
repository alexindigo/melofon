import { browseArtwork } from './browse-payloads.ts';
import { invalidField } from './errors.ts';
import type { HatContext, SongBookmark } from './types.ts';
import type * as wire from '#protocol/types.ts';
import type { Sent } from '#protocol/compatibility.ts';

export function bookmarkInput(body: Record<string, unknown>) {
  const { positionMs, comment = null } = body;
  if (
    typeof positionMs !== 'number' || !Number.isSafeInteger(positionMs) ||
    positionMs < 0
  ) invalidField('positionMs', 'positionMs must be a nonnegative safe integer');
  if (comment !== null && typeof comment !== 'string') {
    invalidField('comment', 'comment must be a string or null');
  }
  return { positionMs, comment };
}

export function bookmarkPayloads(
  context: HatContext,
  rows: SongBookmark[],
): Promise<Sent<wire.Bookmark>[]> {
  const { song } = browseArtwork(context, {
    songs: rows.map((row) => row.song),
  });
  return Promise.all(rows.map(async function bookmarkPayload(row) {
    return {
      songId: row.trackId,
      positionMs: row.positionMs,
      comment: row.comment,
      createdAtMs: row.createdAtMs,
      updatedAtMs: row.changedAtMs,
      song: await song(row.song),
    };
  }));
}

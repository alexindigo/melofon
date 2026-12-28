// layers/opensubsonic/rest/getBookmarks/get.ts — GET /rest/getBookmarks.
import { ok } from '#opensubsonic/envelope.ts';
import { childOf } from '#opensubsonic/id3.ts';
import { loadPersonal } from '#opensubsonic/personal.ts';
import {
  episodePerson,
  podcastEpisodeOf,
  privateEpisodes,
} from '#opensubsonic/podcasts.ts';
import type {
  BookmarkRow,
  HatContext,
  HatRequest,
  SongRow,
} from '#opensubsonic/types.ts';

export default async (_request: HatRequest, context: HatContext) => {
  const username = context.state.user!.username;
  const rows = await context.app.bookmarks.list(username);
  const resolved: { row: BookmarkRow; song: SongRow }[] = [];
  for (const row of rows) {
    const song = await context.app.library.getSong(row.trackId);
    if (song === null) continue; // bookmarked-then-removed track — skip
    resolved.push({ row, song });
  }
  const positions = new Map(
    resolved.map(({ row, song }) => [song.id, row.positionMs]),
  );
  const p = await loadPersonal(
    context,
    { songs: [...positions.keys()] },
    positions,
  );
  const bookmarks = resolved.map(({ row, song }) => ({
    entry: childOf(song, p),
    position: row.positionMs,
    username,
    comment: row.comment ?? undefined,
    created: new Date(row.createdAtMs).toISOString(),
    changed: new Date(row.changedAtMs).toISOString(),
  }));
  const places = await context.app.podcastProgress.started(
    await episodePerson(context),
  );
  const channels = new Map(
    (places.length ? await context.app.podcasts.channels() : []).map((
      row,
    ) => [row.id, row]),
  );
  const episodes = [];
  for (const place of places) {
    const episode = await context.app.podcasts.episode(place.episodeId);
    if (!episode?.streamId) continue;
    const changed = new Date(place.changedAtMs).toISOString();
    episodes.push({
      entry: podcastEpisodeOf(episode, channels.get(episode.channelId), place),
      position: place.positionMs,
      username,
      created: changed,
      changed,
    });
  }
  return privateEpisodes(
    ok(context, { bookmarks: { bookmark: [...bookmarks, ...episodes] } }),
  );
};

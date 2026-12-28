import { fail } from '#opensubsonic/envelope.ts';
import type {
  EpisodePlace,
  HatContext,
  PodcastChannelRow,
  PodcastEpisodeRow,
} from '#opensubsonic/types.ts';

/** App media IDs are episode identities, including the released stream alias. */
export function appEpisodeId(id: string): string | null {
  const canonical = id.startsWith('stream-episode-') ? id.slice(7) : id;
  return canonical.startsWith('episode-') && canonical.length > 8
    ? canonical
    : null;
}

export function resolveEpisode(context: HatContext, id: string) {
  const canonical = appEpisodeId(id);
  return canonical
    ? context.app.podcasts.episode(canonical)
    : Promise.resolve(null);
}

export async function episodePerson(context: HatContext): Promise<string> {
  const name = context.state.user!.username;
  const id = await context.app.user.idForName(name);
  if (!id) throw new Error('Authenticated person not found');
  return id;
}

export async function episodePlaces(
  context: HatContext,
  rows: PodcastEpisodeRow[],
) {
  return await context.app.podcastProgress.getMany(
    await episodePerson(context),
    rows.map((row) => row.id),
  );
}

export function privateEpisodes(response: Response) {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

// Protocol-only administration, like radio: core has no user/role rule.
export async function podcastWriteGuard(
  context: HatContext,
): Promise<Response | undefined> {
  const username = context.state.user!.username;
  const user = await context.app.user.get(username, username);
  if (!user || user === 'forbidden' || user.role !== 'admin') {
    return fail(context, 50, 'User is not authorized for the given operation');
  }
}

// PodcastChannel.md:82–92; keep optional unknown facts absent on the wire.
export function podcastChannelOf(channel: PodcastChannelRow) {
  return {
    id: channel.id,
    url: channel.feedUrl,
    title: channel.title ?? undefined,
    description: channel.description ?? undefined,
    coverArt: channel.imagePath ? channel.id : undefined,
    originalImageUrl: channel.imageUrl ?? undefined,
    status: channel.status,
    errorMessage: channel.errorMessage ?? undefined,
  };
}

// PodcastEpisode.md:65-74 extends Child. Channel labels are not catalog artist
// identities; the private place never introduces song play counts or dates.
export function podcastEpisodeOf(
  episode: PodcastEpisodeRow,
  channel: PodcastChannelRow | undefined,
  place?: EpisodePlace,
) {
  const playable = !!episode.streamId;
  return {
    id: episode.id,
    isDir: false,
    title: episode.title ?? '[Untitled Episode]',
    album: channel?.title ?? undefined,
    artist: channel?.title ?? undefined,
    bookmarkPosition: place && !place.isPlayed && place.positionMs > 0
      ? place.positionMs
      : undefined,
    type: 'podcast',
    duration: episode.duration === null
      ? undefined
      : Math.round(episode.duration),
    coverArt: channel?.imagePath ? channel.id : undefined,
    contentType: playable ? episode.fileContentType ?? undefined : undefined,
    suffix: playable ? episode.filePath?.split('.').pop() : undefined,
    size: playable ? episode.size ?? undefined : undefined,
    channelId: episode.channelId,
    description: episode.description ?? undefined,
    status: episode.status,
    publishDate: episode.publishDate ?? undefined,
    streamId: episode.streamId,
  };
}

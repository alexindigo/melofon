import type { Artwork, PlaybackMedia } from '../protocol/types.ts';
import { resolveMediaUrl } from '../protocol/urls.ts';

type Param = string | number | boolean;
export type QueryParams = Record<string, Param | undefined>;
export type LibraryScope = readonly string[];

export function catalogUrl(path: string, params: QueryParams = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.size ? `${path}?${query}` : path;
}

export function libraryParam(
  ids: LibraryScope | undefined,
): string | undefined {
  return ids?.length ? ids.join(',') : undefined;
}

export function artworkUrl(
  art: Artwork,
  responseUrl: string,
  size?: number,
): URL | null {
  try {
    const url = resolveMediaUrl(responseUrl, art.url);
    if (
      !/^https?:$/.test(url.protocol) || url.username || url.password ||
      url.origin !== new URL(responseUrl).origin
    ) return null;
    if (size) url.searchParams.set('size', String(size));
    return url;
  } catch {
    return null;
  }
}

export function resolveArtwork<T extends { artwork?: Artwork | null }>(
  item: T,
  url: string,
): T {
  if (!item.artwork) return item;
  const resolved = artworkUrl(item.artwork, url);
  return {
    ...item,
    artwork: resolved ? { ...item.artwork, url: resolved.href } : null,
  };
}

export function resolvePlaybackArtwork<T extends PlaybackMedia>(
  item: T,
  url: string,
): T {
  if (item.kind === 'song' && item.song?.artwork) {
    return { ...item, song: resolveArtwork(item.song, url) };
  }
  if (item.kind === 'episode' && item.episode.artwork) {
    return { ...item, episode: resolveArtwork(item.episode, url) };
  }
  return item;
}

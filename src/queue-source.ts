// Queue identity belongs to the occurrence, not the referenced media. These
// plain facts own no open reader/decoder; those lifetimes belong to playback.
import type { SongRow } from './library.ts';

export type QueueReference =
  | { kind: 'song'; id: string }
  | { kind: 'station'; id: string }
  | { kind: 'episode'; id: string }
  | { kind: 'url'; url: string };

/** Collection references are commands, not durable occurrence identities. */
export type QueueAddReference =
  | QueueReference
  | { kind: 'album'; id: string }
  | { kind: 'artist'; id: string }
  | { kind: 'playlist'; id: string }
  | { kind: 'folder'; libraryId: string; path: string };

export interface WebPlaybackFacts {
  kind: 'web';
  /** Resolved playback address; the reference retains the entered identity. */
  url: string;
  title: string | null;
  artistName: string | null;
  durationMs: number | null;
  mode: 'live' | 'finite' | 'unknown';
  seekable: boolean;
  /** Raw ICY facts, separate from the station title and hat interpretations. */
  streamTitle: string | null;
  streamUrl: string | null;
}

/** A downloaded podcast episode. The file is never a fact: a replacement moves
 * it, so each open leases the current copy through the podcast owner. */
export interface EpisodePlaybackFacts {
  kind: 'episode';
  channelId: string;
  title: string | null;
  /** The podcast's name, shown where a song shows its artist. */
  artistName: string | null;
  durationMs: number | null;
}

/** Source observations, not display labels or catalog metadata. Omitted fields
 * leave the prior fact alone; an empty string is an explicit broadcast update. */
export type SourceMetadata = Partial<
  Pick<WebPlaybackFacts, 'title' | 'streamTitle' | 'streamUrl'>
>;

export type QueueMedia =
  | {
    reference: Extract<QueueReference, { kind: 'song' }>;
    facts: { kind: 'song'; song: SongRow };
  }
  | {
    reference: Extract<QueueReference, { kind: 'episode' }>;
    facts: EpisodePlaybackFacts;
  }
  | {
    reference: Extract<QueueReference, { kind: 'station' | 'url' }>;
    facts: WebPlaybackFacts;
  };

export type QueueEntry = QueueMedia & {
  /** Occurrence id, independent of source identity (including duplicates). */
  id: number;
};

/** Durable identity only. Resolved URLs, decoder facts and broadcast metadata
 * belong to an activation, never to the saved queue. */
export interface QueueSnapshot {
  items: { id: number; reference: QueueReference; originalPos?: number }[];
  nextId: number;
  version: number;
}

type WebReference = Extract<QueueReference, { kind: 'station' | 'url' }>;

/** The media behind a web reference is a network address, not a local file. */
export function isWebReference(
  reference: QueueReference,
): reference is WebReference {
  return reference.kind === 'station' || reference.kind === 'url';
}

function webMedia(
  reference: WebReference,
  source: Pick<WebPlaybackFacts, 'url' | 'title' | 'mode'>,
): QueueMedia {
  return {
    reference: { ...reference },
    facts: {
      kind: 'web',
      ...source,
      artistName: null,
      durationMs: null,
      seekable: false,
      streamTitle: null,
      streamUrl: null,
    },
  };
}

export function createQueueResolver(deps: {
  getSong(id: string): Promise<SongRow | null>;
  getStation(id: string): Promise<{ name: string; streamUrl: string } | null>;
  getEpisode?(id: string): Promise<Omit<EpisodePlaybackFacts, 'kind'> | null>;
}) {
  return async (reference: QueueReference): Promise<QueueMedia | null> => {
    switch (reference.kind) {
      case 'song': {
        const song = await deps.getSong(reference.id);
        return song ? catalogMedia(song) : null;
      }
      case 'episode': {
        const episode = await deps.getEpisode?.(reference.id);
        return !episode ? null : {
          reference: { ...reference },
          facts: { kind: 'episode', ...episode },
        };
      }
      case 'station': {
        const station = await deps.getStation(reference.id);
        return station && webMedia(reference, {
          url: station.streamUrl,
          title: station.name,
          mode: 'live',
        });
      }
      case 'url':
        return webMedia(reference, {
          url: reference.url,
          title: null,
          mode: 'unknown',
        });
    }
  };
}

/** Whether queued facts can go stale before the entry starts playing. */
export function resolvesAtActivation(reference: QueueReference): boolean {
  switch (reference.kind) {
    case 'station':
    case 'episode':
      return true;
    case 'song':
    case 'url':
      return false;
  }
}

/** Refresh an entry's facts as it starts. A station that is gone has no address
 * to play. An episode that is gone keeps its entry, like a song whose file is
 * gone: opening it reports the failure. */
export async function activationMedia(
  media: QueueMedia,
  resolve: (reference: QueueReference) => Promise<QueueMedia | null>,
): Promise<QueueMedia | null> {
  const resolved = await resolve(media.reference);
  if (media.facts.kind !== 'episode') return resolved;
  if (resolved?.facts.kind !== 'episode') return media;
  const before = media.facts, after = resolved.facts;
  // Unchanged facts must not publish a new queue revision.
  return before.title === after.title &&
      before.artistName === after.artistName &&
      before.durationMs === after.durationMs
    ? media
    : resolved;
}

/** Compatibility adapter for existing catalog enqueue callers. */
export function catalogMedia(song: SongRow): QueueMedia {
  return {
    reference: { kind: 'song', id: song.id },
    facts: { kind: 'song', song },
  };
}

export function queueSong(media: QueueMedia | null): SongRow | null {
  return media?.facts.kind === 'song' ? media.facts.song : null;
}

export function queueDuration(media: QueueMedia): number | null {
  return media.facts.kind === 'song'
    ? media.facts.song.durationMs
    : media.facts.durationMs;
}

export function queueCapabilities(
  media: QueueMedia | null,
): { live: boolean; seekable: boolean } {
  if (!media) return { live: false, seekable: false };
  switch (media.facts.kind) {
    case 'song':
    case 'episode':
      return { live: false, seekable: true };
    case 'web':
      return {
        live: media.facts.mode === 'live',
        seekable: media.facts.mode === 'finite' && media.facts.seekable,
      };
  }
}

/** Whether the source ends by itself, so the queue continues after it. */
export function endsNaturally(media: QueueMedia): boolean {
  switch (media.facts.kind) {
    case 'song':
      // An unknown-length song has never advanced the queue on its own.
      return (queueDuration(media) ?? 0) > 0;
    case 'episode':
      return true;
    case 'web':
      return media.facts.mode === 'finite';
  }
}

/** Whether the player's crossfade applies. Speech never fades. */
export function crossfades(media: QueueMedia): boolean {
  switch (media.facts.kind) {
    case 'song':
      return true;
    case 'episode':
      return false;
    case 'web':
      return media.facts.mode === 'finite';
  }
}

export function queueDisplay(media: QueueMedia) {
  return media.facts.kind === 'song' ? media.facts.song : media.facts;
}

/** The album line a speaker shows; a podcast stands in for one. */
export function queueAlbum(media: QueueMedia): string | null {
  switch (media.facts.kind) {
    case 'song':
      return media.facts.song.albumName;
    case 'episode':
      return media.facts.artistName;
    case 'web':
      return null;
  }
}

/** Whose cover an entry shows. A direct URL has none. */
export function queueCover(
  media: QueueMedia,
): { kind: 'song' | 'radio' | 'podcast'; id: string } | null {
  switch (media.reference.kind) {
    case 'song':
      return { kind: 'song', id: media.reference.id };
    case 'station':
      return { kind: 'radio', id: media.reference.id };
    case 'episode':
      return media.facts.kind === 'episode'
        ? { kind: 'podcast', id: media.facts.channelId }
        : null;
    case 'url':
      return null;
  }
}

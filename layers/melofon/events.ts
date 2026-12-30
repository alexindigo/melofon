import type { NoneMissing } from '#protocol/compatibility.ts';
import type { EventCollection, Invalidation } from '#protocol/types.ts';

export type { Invalidation };

const collections = {
  players: ['players', 'list'],
  player: ['players', 'state'],
  volume: ['players', 'volume'],
  options: ['players', 'options'],
  queue: ['queue'],
  outputs: ['speakers'],
  nowPlaying: ['now-playing'],
  library: ['libraries', 'catalog'],
  playlists: ['playlists'],
  radioStations: ['radio-stations'],
  podcasts: ['podcasts'],
  episodes: ['podcast-episodes'],
  'podcast-progress': ['podcast-progress'],
  shares: ['shares'],
  libraries: ['libraries', 'configuration'],
  scan: ['scans'],
  hats: ['hats'],
  settings: ['settings'],
  plugins: ['plugins'],
  proposals: ['proposals'],
  users: ['users'],
  me: ['me'],
  sessions: ['sessions'],
  preferences: ['preferences'],
  personal: ['personal'],
  bookmarks: ['bookmarks'],
  savedQueue: ['saved-queue'],
} as const satisfies Record<string, readonly [EventCollection, string?]>;

// Core already publishes entity keys with library changes. Project only the
// allow-listed keys, using the same audience as the source library event.
const libraryCollections = {
  playlists: 'playlists',
  radioStations: 'radio-stations',
} as const satisfies Record<string, EventCollection>;

type Collection =
  | typeof collections[keyof typeof collections][0]
  | typeof libraryCollections[keyof typeof libraryCollections];

export type UnsentCollections = NoneMissing<
  Exclude<EventCollection, Collection>
>;

export type PendingEvents = Map<Collection, Invalidation>;

export function projectEvent(name: string, ids?: string[]) {
  if (!Object.hasOwn(collections, name)) return;
  const [collection, aspect] = collections[name as keyof typeof collections];
  const change: Invalidation = {
    ids: ids?.length ? ids : '*',
    aspects: aspect ? [aspect] : [],
  };
  return { collection, change };
}

export function projectEvents(
  names: string[],
  ids: Record<string, string[]> | undefined,
) {
  const events = names.flatMap((name) => projectEvent(name, ids?.[name]) ?? []);
  if (names.includes('library') && ids?.podcasts?.length) {
    events.push(projectEvent('podcasts', ids.podcasts)!);
    // A feed refresh or artwork change can affect any episode in a channel.
    events.push(projectEvent('episodes', ids.episodes)!);
  }
  return events;
}

export function mergeLibraryEvents(
  target: PendingEvents,
  keys: Record<string, string[]> | undefined,
  maxIds: number,
) {
  for (const [key, collection] of Object.entries(libraryCollections)) {
    const ids = keys?.[key];
    if (ids?.length) {
      mergeEvent(target, collection, { ids, aspects: [] }, maxIds);
    }
  }
}

export function mergeEvent(
  target: PendingEvents,
  collection: Collection,
  incoming: Invalidation,
  maxIds: number,
) {
  const previous = target.get(collection);
  const aspects = [
    ...new Set([...(previous?.aspects ?? []), ...incoming.aspects]),
  ];
  if (previous?.ids === '*' || incoming.ids === '*') {
    target.set(collection, { ids: '*', aspects });
  } else {
    const ids = [...new Set([...(previous?.ids ?? []), ...incoming.ids])];
    target.set(collection, { ids: ids.length > maxIds ? '*' : ids, aspects });
  }
}

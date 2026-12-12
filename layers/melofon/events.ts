const collections = {
  players: ['players', 'list'],
  player: ['players', 'state'],
  volume: ['players', 'volume'],
  options: ['players', 'options'],
  queue: ['queue'],
  outputs: ['speakers'],
  nowPlaying: ['now-playing'],
  library: ['libraries', 'catalog'],
  libraries: ['libraries', 'configuration'],
  scan: ['scans'],
  hats: ['hats'],
  settings: ['settings'],
  plugins: ['plugins'],
  users: ['users'],
  me: ['me'],
  sessions: ['sessions'],
  preferences: ['preferences'],
  savedQueue: ['saved-queue'],
} as const;

type Collection = typeof collections[keyof typeof collections][0];

export interface Invalidation {
  ids: string[] | '*';
  aspects: string[];
}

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

import type { LibraryScope, MediaKind } from './catalog.ts';
import type { Enqueue } from '../protocol/playback.ts';
import type { EnqueueOptions, MediaReference } from './players.ts';

export type MediaAction = 'play' | 'next' | 'end' | 'mix' | 'instant';
type ActionReference = MediaReference | {
  kind: 'playlist' | 'episode';
  id: string;
};

export const mediaActions = {
  play: {
    label: 'Play now (replaces queue)',
    options: { clear: true, startPlaying: true },
  },
  next: { label: 'Play next', options: { where: 'next' } },
  end: { label: 'Add to queue', options: { where: 'end' } },
  mix: { label: 'Mix into queue', options: { where: 'mix' } },
  instant: {
    label: 'Instant Mix (replaces queue)',
    options: { clear: true, startPlaying: true },
  },
} as const satisfies Record<
  MediaAction,
  { label: string; options: EnqueueOptions }
>;

type Identified = { id: string };
export interface MediaActionCatalog {
  album(
    id: string,
    scope: LibraryScope,
    signal: AbortSignal,
  ): Promise<{ songs: readonly Identified[] }>;
  artistAlbums(
    id: string,
    scope: LibraryScope,
  ): (offset: number, signal: AbortSignal) => Promise<{
    items: readonly Identified[];
    offset: number;
    total: number;
  }>;
  mix(
    kind: MediaKind,
    id: string,
    scope: LibraryScope,
    signal: AbortSignal,
  ): Promise<readonly Identified[]>;
}

async function scopedReferences(
  catalog: MediaActionCatalog,
  item: ActionReference,
  scope: LibraryScope,
  signal: AbortSignal,
): Promise<ActionReference[]> {
  if (!scope.length || (item.kind !== 'album' && item.kind !== 'artist')) {
    return [item];
  }
  const album = async (id: string) =>
    (await catalog.album(id, scope, signal)).songs.map(songReference);
  if (item.kind === 'album') return await album(item.id);

  // Mirror the native artist reference's album order without losing the scope.
  const read = catalog.artistAlbums(item.id, scope);
  const references: MediaReference[] = [];
  for (let offset = 0;;) {
    const page = await read(offset, signal);
    if (page.offset !== offset) {
      throw new Error("The artist's albums changed. Try again.");
    }
    for (const entry of page.items) {
      signal.throwIfAborted();
      for (const song of await album(entry.id)) references.push(song);
    }
    offset += page.items.length;
    if (offset >= page.total) return references;
    if (!page.items.length) {
      throw new Error("The artist's albums changed. Try again.");
    }
  }
}

function songReference(song: { id: string }): MediaReference {
  return { kind: 'song', id: song.id };
}

type MediaActionPorts = {
  catalog: MediaActionCatalog;
  capturePlayer(): Enqueue | null;
};

export async function runMediaAction(
  ports: MediaActionPorts,
  action: MediaAction,
  item: ActionReference,
  scope: LibraryScope,
  signal: AbortSignal,
): Promise<void> {
  const enqueue = ports.capturePlayer();
  if (!enqueue) throw new Error('Choose an available player first.');
  signal.throwIfAborted();
  let references: ActionReference[];
  if (action === 'instant') {
    if (
      item.kind === 'folder' || item.kind === 'playlist' ||
      item.kind === 'episode'
    ) {
      throw new Error(`Instant Mix is not available for ${item.kind}s.`);
    }
    references = (await ports.catalog.mix(item.kind, item.id, scope, signal))
      .map(songReference);
  } else {
    references = await scopedReferences(ports.catalog, item, scope, signal);
  }
  signal.throwIfAborted();
  if (!references.length) {
    throw new Error('No songs are available for this action.');
  }
  await enqueue(references, mediaActions[action].options, signal);
}

/** Admitted queue intents belong to the session, not to the presenting menu. */
export function createMediaActions(
  ports: MediaActionPorts & { reportError(error: unknown): void },
) {
  const pending = new Map<string, AbortController>();

  async function run(
    action: MediaAction,
    item: ActionReference,
    scope: LibraryScope,
  ): Promise<void> {
    const key = JSON.stringify([
      item.kind,
      ...(item.kind === 'folder' ? [item.libraryId, item.path] : [item.id]),
      scope,
    ]);
    if (pending.has(key)) {
      ports.reportError(
        new Error('A queue action for this item is still in progress.'),
      );
      return;
    }
    const request = new AbortController();
    pending.set(key, request);
    try {
      await runMediaAction(
        ports,
        action,
        { ...item },
        [...scope],
        request.signal,
      );
    } catch (error) {
      if (!request.signal.aborted) ports.reportError(error);
    } finally {
      if (pending.get(key) === request) pending.delete(key);
    }
  }

  function reset(): void {
    for (const request of pending.values()) request.abort();
    pending.clear();
  }

  return { run, reset };
}

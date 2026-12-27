import type { Artwork } from '../protocol/types.ts';
import type { ApiClient } from './api.ts';
import type { EventBus } from './events.ts';
import { createState, type StateFactory } from './state.ts';

type Reference = { kind: 'song' | 'station' | 'episode'; id: string };

export function createArtworkCache(ports: {
  api: Pick<ApiClient, 'generation'>;
  events: Pick<EventBus, 'onChanged'>;
  factory?: StateFactory;
}) {
  const { api } = ports;
  const store = (ports.factory ?? createState)({ revision: 0 });
  const catalogSongs = new Map<string, Artwork | null>();
  const details = new Map<string, Artwork | null>();
  let generation = api.generation;

  function invalidate(catalog: boolean): void {
    if (catalog || generation !== api.generation) catalogSongs.clear();
    details.clear();
    generation = api.generation;
    // Clear all affected entries before notifying mounted readers.
    store.update({ revision: store.state.revision + 1 });
  }

  function revision(): number {
    return store.state.revision;
  }

  function catalogSong(id: string): Artwork | null | undefined {
    return generation === api.generation ? catalogSongs.get(id) : undefined;
  }

  function key({ kind, id }: Reference): string {
    return `${kind}:${id}`;
  }

  function known(ref: Reference): Artwork | null | undefined {
    if (generation !== api.generation) return;
    const song = ref.kind === 'song' ? catalogSong(ref.id) : undefined;
    return song !== undefined ? song : details.get(key(ref));
  }

  function remember(
    map: Map<string, Artwork | null>,
    id: string,
    art: Artwork | null,
  ): void {
    map.delete(id);
    map.set(id, art);
    if (map.size > 256) map.delete(map.keys().next().value!);
  }

  function reset(): void {
    invalidate(true);
  }

  function invalidateSongs(): void {
    catalogSongs.clear();
    for (const id of details.keys()) {
      if (id.startsWith('song:')) details.delete(id);
    }
    store.update({ revision: store.state.revision + 1 });
  }

  function capture(signal?: AbortSignal) {
    if (generation !== api.generation) reset();
    const at = api.generation;
    const version = revision();
    function current(): boolean {
      return !signal?.aborted && at === api.generation &&
        version === revision();
    }
    return {
      song(id: string, art: Artwork | null): void {
        if (current()) remember(catalogSongs, id, art);
      },
      detail(ref: Reference, art: Artwork | null): Artwork | null {
        if (!current()) return null;
        remember(details, key(ref), art);
        return art;
      },
    };
  }

  ports.events.onChanged((changes) => {
    const catalog = changes.libraries?.aspects.includes('catalog') ?? false;
    if (
      catalog || changes['radio-stations'] || changes.podcasts
    ) invalidate(catalog);
  });
  return { reset, invalidateSongs, revision, catalogSong, known, capture };
}

export type ArtworkCache = ReturnType<typeof createArtworkCache>;

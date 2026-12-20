import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import type {
  JsonValue,
  Me,
  Playlist,
  Server,
  Song,
} from '../protocol/types.ts';
import { apiUrl } from '../protocol/urls.ts';
import { resolveArtwork } from './catalog-query.ts';
import {
  type CatalogPage,
  collectionPage,
  type CollectionPorts,
  collectPages,
  createCollectionReads,
  type PageReader,
} from './collection-reads.ts';

export type PlaylistFields = {
  name: string;
  comment: string | null;
  isPublic: boolean;
};

export function playlistPath(id: string): string {
  return `/playlists/${encodeURIComponent(id)}`;
}

export function createPlaylists(
  ports: CollectionPorts & {
    baseUri: string;
    account(): Me | null;
    server(): Server | null;
    songs(id: string): PageReader<Song>;
  },
) {
  const { api } = ports;
  const reads = createCollectionReads(
    ports,
    (changes) =>
      !!changes.playlists || !!changes.libraries?.aspects.includes('catalog'),
  );
  const list = reads.page<Playlist>();
  const canCreate = () =>
    !!ports.account() && hasFeature(ports.server(), 'playlists-write');
  const canEdit = (playlist: Playlist) =>
    canCreate() && (
      playlist.owner.id === ports.account()?.id ||
      hasRight(ports.account(), 'admin.privatePlaylists')
    );
  let generation: number | null = null;

  function start(): Promise<void> | undefined {
    if (generation === api.generation) return;
    generation = api.generation;
    return list.start(
      collectionPage<'playlists', Playlist>(
        api,
        '/playlists',
        'playlists',
        resolveArtwork,
      ),
    );
  }

  function reset(): void {
    generation = null;
    reads.reset();
  }

  async function detail(id: string, signal?: AbortSignal): Promise<Playlist> {
    const { data, url } = await api.request<{ playlist: Playlist }>(
      playlistPath(id),
      { signal },
    );
    return resolveArtwork(data.playlist, url);
  }

  function checkWrite(playlist?: Playlist): void {
    if (playlist ? !canEdit(playlist) : !canCreate()) {
      throw new Error('You cannot change this playlist.');
    }
  }

  async function write(
    playlist: Playlist | undefined,
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    signal: AbortSignal,
    body?: JsonValue,
  ) {
    checkWrite(playlist);
    const at = api.generation;
    const { data, url } = await api.request<{ playlist: Playlist } | undefined>(
      path,
      {
        method,
        body,
        signal,
        priority: 'interactive',
      },
    );
    signal.throwIfAborted();
    if (api.generation !== at) {
      throw new DOMException('Session changed', 'AbortError');
    }
    await reads.refresh();
    signal.throwIfAborted();
    if (api.generation !== at) {
      throw new DOMException('Session changed', 'AbortError');
    }
    return data && resolveArtwork(data.playlist, url);
  }

  async function create(
    fields: PlaylistFields,
    signal: AbortSignal,
    songIds?: string[],
  ) {
    const name = fields.name.trim();
    if (!name) throw new Error('Enter a playlist name.');
    return (await write(undefined, '/playlists', 'POST', signal, {
      ...fields,
      name,
      ...(songIds && { songIds }),
    }))!;
  }

  async function edit(
    playlist: Playlist,
    fields: PlaylistFields,
    signal: AbortSignal,
  ) {
    const name = fields.name.trim();
    if (!name) throw new Error('Enter a playlist name.');
    await write(playlist, playlistPath(playlist.id), 'PATCH', signal, {
      ...fields,
      name,
    });
  }

  async function remove(playlist: Playlist, signal: AbortSignal) {
    await write(playlist, playlistPath(playlist.id), 'DELETE', signal);
  }

  async function append(
    playlist: Playlist,
    songIds: string[],
    signal: AbortSignal,
  ) {
    if (!songIds.length) throw new Error('No songs are available to add.');
    await write(
      playlist,
      `${playlistPath(playlist.id)}/songs`,
      'POST',
      signal,
      { songIds },
    );
  }

  async function checkOrder(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    signal: AbortSignal,
    entire: boolean,
  ): Promise<Song[]> {
    checkWrite(playlist);
    const at = api.generation;
    const read = ports.songs(playlist.id);
    function consistent(page: CatalogPage<Song>): boolean {
      return at === api.generation && page.total === visible.total &&
        page.items.every((song, index) => {
          const expected = visible.items[page.offset + index - visible.offset];
          return !expected || expected.id === song.id;
        });
    }
    try {
      if (entire) return await collectPages(read, signal, consistent);
      const page = await read(visible.offset, signal);
      if (
        page.offset === visible.offset && page.items.length && consistent(page)
      ) return page.items;
      throw new Error(
        'The playlist changed. Review the updated order and try again.',
      );
    } catch (error) {
      if (!signal.aborted && at === api.generation) await reads.refresh();
      throw error;
    }
  }

  async function reorder(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    from: number,
    to: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (from === to) return;
    const songs = await checkOrder(playlist, visible, signal, true);
    const ids = songs.map((song) => song.id);
    if (!ids[from] || !ids[to]) {
      throw new Error('The playlist changed. Try again.');
    }
    ids.splice(to, 0, ...ids.splice(from, 1));
    await write(
      playlist,
      `${playlistPath(playlist.id)}/songs`,
      'PATCH',
      signal,
      { songIds: ids },
    );
  }

  async function removeSong(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    // Verify the containing page, not merely the first page of a long playlist.
    const local = index - visible.offset;
    if (!visible.items[local]) return;
    const seen = await checkOrder(
      playlist,
      { ...visible, offset: index, items: [visible.items[local]] },
      signal,
      false,
    );
    if (seen[0].id !== visible.items[local].id) {
      throw new Error('The playlist changed. Try again.');
    }
    await write(
      playlist,
      `${playlistPath(playlist.id)}/songs?indexes=${index}`,
      'DELETE',
      signal,
    );
  }

  function exportLink(id: string): string | undefined {
    if (hasFeature(ports.server(), 'playlists-write')) {
      return apiUrl(ports.baseUri, `${playlistPath(id)}/m3u`).href;
    }
  }

  return {
    ...reads,
    start,
    reset,
    list,
    detail,
    songs: ports.songs,
    canCreate,
    canEdit,
    create,
    edit,
    remove,
    append,
    reorder,
    removeSong,
    exportLink,
  };
}

export type Playlists = ReturnType<typeof createPlaylists>;

import { hasFeature, hasRight } from '../protocol/capabilities.ts';
import { ApiError, StaleEditError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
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

type PositionEdit = { from: number; to: number } | { index: number };

export const conflictMessage =
  'The playlist changed on another device; your change was not applied.';

function isPlaylistConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 &&
    error.code === 'playlist_conflict';
}

async function readSongIds(
  read: PageReader<Song>,
  total: number,
  start: number,
  end: number,
  signal: AbortSignal,
  mismatch: Error,
  version?: number,
): Promise<string[]> {
  const ids: string[] = [];
  // Even an empty range after deleting the last song must verify the total.
  do {
    const offset = start + ids.length;
    const page = await read(offset, signal);
    signal.throwIfAborted();
    if (
      page.offset !== offset || page.total !== total ||
      (version !== undefined && page.version !== version) ||
      offset + page.items.length > total ||
      (!page.items.length && offset < end)
    ) throw mismatch;
    for (const song of page.items.slice(0, end - offset)) ids.push(song.id);
  } while (start + ids.length < end);
  return ids;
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
  const versioned = () => hasFeature(ports.server(), 'playlists-versioned');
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
      collectionPage<'GET /playlists', 'playlists', Playlist>(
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
    const { data, url } = await api.request<ApiResponse<'GET /playlists/{id}'>>(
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

  function snapshotVersion(version: number | undefined): number {
    if (
      version === undefined || !Number.isSafeInteger(version) || version < 0
    ) {
      throw new Error(
        'Could not verify the playlist version. Reload it and try again.',
      );
    }
    return version;
  }

  function checkSession(at: number, signal: AbortSignal): void {
    signal.throwIfAborted();
    if (api.generation !== at) {
      throw new DOMException('Session changed', 'AbortError');
    }
  }

  async function requestWrite(
    playlist: Playlist | undefined,
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    signal: AbortSignal,
    body?: JsonValue,
  ) {
    checkWrite(playlist);
    const at = api.generation;
    const { data, url } = await api.request<
      | ApiResponse<
        | 'POST /playlists'
        | 'PATCH /playlists/{id}'
        | 'POST /playlists/{id}/songs'
        | 'PATCH /playlists/{id}/songs'
      >
      | undefined
    >(
      path,
      {
        method,
        body,
        signal,
        priority: 'interactive',
      },
    );
    checkSession(at, signal);
    return data && resolveArtwork(data.playlist, url);
  }

  async function write(
    playlist: Playlist | undefined,
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    signal: AbortSignal,
    body?: Record<string, JsonValue>,
    version?: number,
  ) {
    const at = api.generation;
    let result: Playlist | undefined;
    try {
      if (version !== undefined) {
        if (method === 'DELETE') {
          path += `${path.includes('?') ? '&' : '?'}expectedVersion=${version}`;
        } else body = { ...body, expectedVersion: version };
      }
      result = await requestWrite(playlist, path, method, signal, body);
    } catch (error) {
      if (!isPlaylistConflict(error)) throw error;
      checkSession(at, signal);
      await reads.refresh();
      checkSession(at, signal);
      throw new StaleEditError(conflictMessage);
    }
    checkSession(at, signal);
    await reads.refresh();
    checkSession(at, signal);
    return result;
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
    }, versioned() ? snapshotVersion(playlist.version) : undefined);
  }

  async function remove(playlist: Playlist, signal: AbortSignal) {
    await write(
      playlist,
      playlistPath(playlist.id),
      'DELETE',
      signal,
      undefined,
      versioned() ? snapshotVersion(playlist.version) : undefined,
    );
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
      versioned() ? snapshotVersion(playlist.version) : undefined,
    );
  }

  async function editVersionedPositions(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    edit: PositionEdit,
    signal: AbortSignal,
  ): Promise<void> {
    checkWrite(playlist);
    const version = snapshotVersion(visible.version);
    const path = `${playlistPath(playlist.id)}/songs`;
    if ('index' in edit) {
      await write(
        playlist,
        `${path}?indexes=${edit.index}`,
        'DELETE',
        signal,
        undefined,
        version,
      );
      return;
    }
    const at = api.generation;
    const changed = new Error(conflictMessage);
    const { from, to } = edit;
    let ids: string[];
    try {
      ids = visible.offset === 0 && visible.items.length === visible.total
        ? visible.items.map(({ id }) => id)
        : await readSongIds(
          ports.songs(playlist.id),
          visible.total,
          0,
          visible.total,
          signal,
          changed,
          version,
        );
      checkSession(at, signal);
      if (!ids[from] || !ids[to]) throw changed;
    } catch (error) {
      checkSession(at, signal);
      if (error !== changed) throw error;
      await reads.refresh();
      checkSession(at, signal);
      throw changed;
    }
    ids.splice(to, 0, ...ids.splice(from, 1));
    await write(playlist, path, 'PATCH', signal, { songIds: ids }, version);
  }

  async function editLegacyPositions(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    edit: PositionEdit,
    signal: AbortSignal,
  ): Promise<void> {
    checkWrite(playlist);
    const at = api.generation;
    const { songCount: total, updatedAtMs } = playlist;
    const songs = ports.songs(playlist.id);
    const read: PageReader<Song> = async (offset) => {
      checkSession(at, signal);
      const page = await songs(offset, signal);
      checkSession(at, signal);
      return page;
    };
    const path = `${playlistPath(playlist.id)}/songs`;
    const changed = new Error(
      'The playlist changed. Review the updated order and try again.',
    );
    const unverified = new Error(
      'Could not verify the removal. Check the updated playlist before trying again.',
    );
    let deleted = false;

    async function checkSnapshot() {
      checkSession(at, signal);
      const fresh = await detail(playlist.id, signal);
      checkSession(at, signal);
      if (fresh.updatedAtMs !== updatedAtMs || fresh.songCount !== total) {
        throw changed;
      }
    }
    try {
      if (visible.total !== total) throw changed;
      // The songs pages have no revision. Bracket them with metadata reads.
      await checkSnapshot();
      if ('from' in edit) {
        const { from, to } = edit;
        const ids = await readSongIds(read, total, 0, total, signal, changed);
        if (
          ids.length !== total || !ids[from] || !ids[to] ||
          visible.items.some((song, i) => ids[visible.offset + i] !== song.id)
        ) throw changed;
        await checkSnapshot();
        // Move an existing occurrence within the verified list. This preserves
        // the entire multiset, including duplicate song IDs.
        ids.splice(to, 0, ...ids.splice(from, 1));
        await checkSnapshot();
        // Older servers cannot bind this write to the verified snapshot.
        checkSession(at, signal);
        await requestWrite(playlist, path, 'PATCH', signal, { songIds: ids });
      } else {
        const { index } = edit;
        const start = Math.max(0, index - 1);
        const end = Math.min(total, index + 2);
        const neighbours = await readSongIds(
          read,
          total,
          start,
          end,
          signal,
          changed,
        );
        const local = index - start;
        if (neighbours[local] !== visible.items[index - visible.offset]?.id) {
          throw changed;
        }
        neighbours.splice(local, 1);
        await checkSnapshot();
        checkSession(at, signal);
        await requestWrite(
          playlist,
          `${path}?indexes=${index}`,
          'DELETE',
          signal,
        );
        deleted = true;
        checkSession(at, signal);
        const remaining = await readSongIds(
          read,
          total - 1,
          start,
          end - 1,
          signal,
          unverified,
        );
        if (neighbours.some((id, i) => remaining[i] !== id)) throw unverified;
      }
    } catch (error) {
      checkSession(at, signal);
      if (deleted) throw unverified;
      if (error instanceof ApiError && error.status === 404) throw changed;
      throw error;
    } finally {
      if (!signal.aborted && at === api.generation) await reads.refresh();
    }
    checkSession(at, signal);
  }

  function editPositions(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    edit: PositionEdit,
    signal: AbortSignal,
  ) {
    const apply = versioned() ? editVersionedPositions : editLegacyPositions;
    return apply(playlist, visible, edit, signal);
  }

  async function reorder(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    from: number,
    to: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (from === to) return;
    await editPositions(playlist, visible, { from, to }, signal);
  }

  async function removeSong(
    playlist: Playlist,
    visible: CatalogPage<Song>,
    index: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!visible.items[index - visible.offset]) return;
    await editPositions(playlist, visible, { index }, signal);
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

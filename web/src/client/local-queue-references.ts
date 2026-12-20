import type { MediaReference } from '../protocol/playback.ts';
import type { Catalog } from './catalog.ts';

interface ResultPage<T> {
  items: readonly T[];
  offset: number;
  total: number;
}

async function collect<T>(
  read: (offset: number) => Promise<ResultPage<T>>,
): Promise<T[]> {
  const items: T[] = [];
  for (;;) {
    const page = await read(items.length);
    if (page.offset !== items.length) {
      throw new Error('The collection changed. Try again.');
    }
    items.push(...page.items);
    if (items.length >= page.total) return items;
    if (!page.items.length) {
      throw new Error('The collection changed. Try again.');
    }
  }
}

export async function localQueueReferences(
  catalog: Pick<
    Catalog,
    'album' | 'artistAlbums' | 'playlistSongs' | 'folders'
  >,
  references: readonly MediaReference[],
  signal: AbortSignal,
): Promise<string[]> {
  const ids: string[] = [];
  for (const ref of references) {
    signal.throwIfAborted();
    if (ref.kind === 'song') ids.push(ref.id);
    else if (ref.kind === 'album') {
      for (const song of (await catalog.album(ref.id, [], signal)).songs) {
        ids.push(song.id);
      }
    } else if (ref.kind === 'artist') {
      const read = catalog.artistAlbums(ref.id, []);
      for (const album of await collect((offset) => read(offset, signal))) {
        for (const song of (await catalog.album(album.id, [], signal)).songs) {
          ids.push(song.id);
        }
      }
    } else if (ref.kind === 'playlist') {
      const read = catalog.playlistSongs(ref.id);
      for (const song of await collect((offset) => read(offset, signal))) {
        ids.push(song.id);
      }
    } else if (ref.kind === 'folder') {
      const paths = [ref.path];
      while (paths.length) {
        const path = paths.pop()!;
        const folders = await collect(async (offset) => {
          const reply = await catalog.folders([ref.libraryId], path, {
            folderOffset: offset,
          }, signal);
          return { ...reply.folders, items: reply.folders.folders };
        });
        const songs = await collect(async (offset) => {
          const reply = await catalog.folders([ref.libraryId], path, {
            songOffset: offset,
          }, signal);
          return { ...reply.songs, items: reply.songs.songs };
        });
        for (const song of songs) ids.push(song.id);
        paths.push(...folders.reverse().map((folder) => folder.path));
      }
    } else throw new Error('This browser can only play catalog tracks.');
  }
  return ids;
}

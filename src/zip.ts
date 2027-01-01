// app.zip stores already-compressed media without deflating it. Native
// collection downloads stream; download.view uses the buffered archive.
import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip-js/zip-js';
import { convertedMp3Body, openId3v23Mp3 } from './id3v23.ts';
import { readLibraryFile } from './library-files.ts';
import { openSong, type SongPlaces } from './song-file.ts';
import { createZipStream } from './zip-stream.ts';

export interface ZipEntry {
  /** Path inside the archive (the simulated Artist/Album/01 - Song.mp3). */
  name: string;
  /** Absolute path of the file to read. */
  path: string;
  /** The song it belongs to: an archive takes long, and its files may get other
   * names before their turn. */
  songId?: string;
}

export interface ZipService {
  archive(entries: ZipEntry[], options?: { id3v23?: boolean }): Promise<Blob>;
  stream(
    entries: ZipEntry[],
    options?: { id3v23?: boolean; signal?: AbortSignal },
  ): { stream: ReadableStream<Uint8Array>; completion: Promise<void> };
}

/** Opens an entry when its turn comes. */
export function openZipEntry<T>(
  entry: ZipEntry,
  songPlaces: SongPlaces | undefined,
  open: (path: string) => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T | null> {
  return entry.songId === undefined ? open(entry.path) : openSong(
    songPlaces,
    { id: entry.songId, path: entry.path },
    open,
    signal,
  );
}

async function addEntry(
  writer: ZipWriter<Blob>,
  entry: ZipEntry,
  songPlaces?: SongPlaces,
  id3v23?: boolean,
) {
  const opened = (await openZipEntry(
    entry,
    songPlaces,
    async (path) =>
      (id3v23 ? await openId3v23Mp3(path) : null) ??
        await readLibraryFile(path),
  ))!;
  if (opened instanceof Uint8Array) {
    await writer.add(entry.name, new Uint8ArrayReader(opened), { level: 0 });
    return;
  }
  const converted = opened;
  const body = convertedMp3Body(converted);
  try {
    const input = { readable: body.stream, size: converted.totalBytes };
    await writer.add(entry.name, input, { level: 0 });
  } finally {
    await body.close();
  }
}

export function createZip(songPlaces?: SongPlaces): ZipService {
  return {
    stream: (entries, options) => createZipStream(entries, options, songPlaces),
    async archive(entries, options) {
      const writer = new ZipWriter(new BlobWriter('application/zip'));
      for (const entry of entries) {
        await addEntry(writer, entry, songPlaces, options?.id3v23);
      }
      return await writer.close();
    },
  };
}

// src/zip.ts — app.zip: a zip archive of catalog files as a Blob, for
// download.view on album/artist/playlist ids (Navidrome shape). Entries are
// stored, not deflated (level 0): audio is already compressed, and deflate
// would be pure CPU waste. Built in memory — the amendment allows it; a
// household album is tens of MB.
import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip-js/zip-js';
import { convertedMp3Body, openId3v23Mp3 } from './id3v23.ts';

export interface ZipEntry {
  /** Path inside the archive (the simulated Artist/Album/01 - Song.mp3). */
  name: string;
  /** Absolute path of the file to read. */
  path: string;
}

export interface ZipService {
  archive(entries: ZipEntry[], options?: { id3v23?: boolean }): Promise<Blob>;
}

async function addEntry(
  writer: ZipWriter<Blob>,
  entry: ZipEntry,
  id3v23?: boolean,
) {
  const converted = id3v23 ? await openId3v23Mp3(entry.path) : null;
  if (!converted) {
    await writer.add(
      entry.name,
      new Uint8ArrayReader(await Deno.readFile(entry.path)),
      {
        level: 0,
      },
    );
    return;
  }
  const body = convertedMp3Body(converted);
  try {
    const input = { readable: body.stream, size: converted.totalBytes };
    await writer.add(entry.name, input, { level: 0 });
  } finally {
    await body.close();
  }
}

export function createZip(): ZipService {
  return {
    async archive(entries, options) {
      const writer = new ZipWriter(new BlobWriter('application/zip'));
      for (const entry of entries) {
        await addEntry(writer, entry, options?.id3v23);
      }
      return await writer.close();
    },
  };
}

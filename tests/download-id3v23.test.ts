import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip-js/zip-js';
import { parseBuffer } from 'music-metadata';
import { basename } from 'node:path';
import { createFileSource } from '../src/file-source.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createMedia } from '../src/media.ts';
import { scanLibrary } from '../src/scan.ts';
import { createStream } from '../src/stream.ts';
import { convertedByteRange } from '../src/stream-id3v23.ts';
import { createUserService } from '../src/user.ts';
import { createZip } from '../src/zip.ts';
import { apiFixture } from './helpers/api.ts';

function tagEnd(bytes: Uint8Array): number {
  return 10 + (bytes[6] << 21 | bytes[7] << 14 | bytes[8] << 7 | bytes[9]);
}

async function assertDowngrade(bytes: Uint8Array, original: Uint8Array) {
  assertEquals(original.subarray(0, 5), Uint8Array.of(73, 68, 51, 4, 0));
  assertEquals(bytes.subarray(0, 5), Uint8Array.of(73, 68, 51, 3, 0));
  assertEquals(
    bytes.subarray(tagEnd(bytes)),
    original.subarray(tagEnd(original)),
  );
  const converted = await parseBuffer(bytes, 'audio/mpeg');
  assert(converted.format.tagTypes.includes('ID3v2.3'));
  assertEquals(
    converted.common.title,
    (await parseBuffer(original, 'audio/mpeg')).common.title,
  );
}

function downloadUrl(id: string, options?: Record<string, string>): string {
  return `/rest/download.view?${new URLSearchParams({
    u: 'admin',
    p: 'password-admin',
    v: '1.16.1',
    c: 'id3v23-download-test',
    id,
    ...options,
  })}`;
}

Deno.test('converted byte ranges resolve against the rewritten representation', () => {
  assertEquals(convertedByteRange('bytes=2-4', 10), { start: 2, end: 5 });
  assertEquals(convertedByteRange('bytes=2-', 10), { start: 2, end: 10 });
  assertEquals(convertedByteRange('bytes=-3', 10), { start: 7, end: 10 });
  assertEquals(convertedByteRange('bytes=-99', 10), { start: 0, end: 10 });
  assertEquals(convertedByteRange('bytes=2-99', 10), { start: 2, end: 10 });
  assertEquals(convertedByteRange('bytes=10-', 10), null);
  assertEquals(convertedByteRange('bytes=3-2', 10), null);
  assertEquals(convertedByteRange('bytes=-0', 10), null);
  assertEquals(convertedByteRange('bytes=-', 10), undefined);
  assertEquals(convertedByteRange('bytes=1-2,4-5', 10), undefined);
});

Deno.test('OpenSubsonic download opt-in serves ID3v2.3 files, ranges, and ZIP entries', async (t) => {
  const f = await apiFixture({
    allLayers: true,
    async services(f) {
      const library = createLibrary(f.store);
      await createLibraries(f.store).add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(f.store);
      return {
        library,
        stream: createStream(
          createMedia(),
          f.cfg,
          undefined,
          createFileSource(library),
        ),
        user: createUserService(f.store, f.cfg),
        zip: createZip(),
      };
    },
  });
  try {
    const library = createLibrary(f.store);
    const songs = await library.listSongs({ offset: 0, size: 20 });
    const song = songs.find((song) =>
      basename(song.path) === '01 - First Song.mp3'
    );
    assert(song?.albumId);
    const original = await Deno.readFile(song.path);
    const optIn = { id3v23: 'true' };
    const url = downloadUrl(song.id, optIn);

    await t.step(
      'default and non-MP3 downloads are byte-identical',
      async () => {
        const raw = await f.get(downloadUrl(song.id));
        assertEquals(raw.status, 200);
        assertEquals(new Uint8Array(await raw.arrayBuffer()), original);
        const video = songs.find((song) => song.isVideo);
        assert(video);
        const direct = await f.get(downloadUrl(video.id, optIn));
        assertEquals(direct.status, 200);
        assertEquals(
          new Uint8Array(await direct.arrayBuffer()),
          await Deno.readFile(video.path),
        );
      },
    );

    await t.step(
      'GET, HEAD, POST, Range, and validators agree on the converted bytes',
      async () => {
        const get = await f.get(url);
        assertEquals(get.status, 200);
        assertEquals(get.headers.get('content-type'), 'audio/mpeg');
        assertEquals(
          get.headers.get('content-disposition'),
          'attachment; filename="01 - First Song.mp3"',
        );
        const converted = new Uint8Array(await get.arrayBuffer());
        await assertDowngrade(converted, original);
        assertNotEquals(converted.length, original.length);
        assertEquals(
          get.headers.get('content-length'),
          String(converted.length),
        );
        const head = await f.request(url, { method: 'HEAD' });
        assertEquals(head.status, 200);
        assertEquals(
          head.headers.get('content-length'),
          String(converted.length),
        );
        assertEquals((await head.arrayBuffer()).byteLength, 0);
        const rangedHead = await f.request(url, {
          method: 'HEAD',
          headers: { Range: 'bytes=0-9' },
        });
        assertEquals(rangedHead.status, 200);
        assertEquals(
          rangedHead.headers.get('content-length'),
          String(converted.length),
        );
        assertEquals(rangedHead.headers.get('content-range'), null);
        assertEquals((await rangedHead.arrayBuffer()).byteLength, 0);
        const post = await f.request(downloadUrl(song.id), {
          method: 'POST',
          body: new URLSearchParams(optIn),
        });
        assertEquals(post.status, 200);
        assertEquals(new Uint8Array(await post.arrayBuffer()), converted);

        const boundary = tagEnd(converted);
        for (
          const [range, start, end] of [
            ['bytes=0-9', 0, 10],
            [
              `bytes=${boundary - 4}-${boundary + 3}`,
              boundary - 4,
              boundary + 4,
            ],
            [`bytes=${boundary + 10}-`, boundary + 10, converted.length],
            ['bytes=-16', converted.length - 16, converted.length],
          ] as const
        ) {
          const partial = await f.get(url, undefined, { Range: range });
          assertEquals(partial.status, 206);
          assertEquals(
            partial.headers.get('content-length'),
            String(end - start),
          );
          assertEquals(
            partial.headers.get('content-range'),
            `bytes ${start}-${end - 1}/${converted.length}`,
          );
          assertEquals(
            new Uint8Array(await partial.arrayBuffer()),
            converted.subarray(start, end),
          );
        }
        const invalid = await f.get(url, undefined, {
          Range: `bytes=${converted.length}-`,
        });
        assertEquals(invalid.status, 416);
        assertEquals(
          invalid.headers.get('content-range'),
          `bytes */${converted.length}`,
        );
        await invalid.body?.cancel();

        const raw = await f.request(downloadUrl(song.id), { method: 'HEAD' });
        const etag = head.headers.get('etag');
        assert(etag);
        assertNotEquals(etag, raw.headers.get('etag'));
        const cached = await f.get(url, undefined, { 'If-None-Match': etag });
        assertEquals(cached.status, 304);
        const cachedHead = await f.request(url, {
          method: 'HEAD',
          headers: { 'If-None-Match': etag },
        });
        assertEquals(cachedHead.status, 304);
        assertEquals((await cachedHead.arrayBuffer()).byteLength, 0);
        const stale = await f.get(url, undefined, {
          Range: 'bytes=0-9',
          'If-Range': '"stale"',
        });
        assertEquals(stale.status, 200);
        assertEquals(new Uint8Array(await stale.arrayBuffer()), converted);
      },
    );

    await t.step(
      'ZIP changes every MP3 entry and leaves other entries alone',
      async () => {
        const album = await library.getAlbum(song.albumId!);
        assert(album);
        assert(album.songs.filter((song) => song.suffix === 'mp3').length >= 2);
        const zip = await f.get(downloadUrl(song.albumId!, optIn));
        assertEquals(zip.status, 200);
        assertEquals(zip.headers.get('content-type'), 'application/zip');
        const reader = new ZipReader(new BlobReader(await zip.blob()));
        try {
          const entries = await reader.getEntries();
          assertEquals(entries.length, album.songs.length);
          for (const file of album.songs) {
            const entry = entries.find((entry) =>
              basename(entry.filename) === basename(file.path)
            );
            assert(entry && !entry.directory);
            const bytes = await entry.getData(new Uint8ArrayWriter());
            const original = await Deno.readFile(file.path);
            if (file.suffix === 'mp3') await assertDowngrade(bytes, original);
            else assertEquals(bytes, original);
          }
        } finally {
          await reader.close();
        }
      },
    );
  } finally {
    await f.close();
  }
});

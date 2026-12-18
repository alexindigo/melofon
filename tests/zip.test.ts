import { assert, assertEquals, assertRejects } from '@std/assert';
import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip-js/zip-js';
import { createZip } from '../src/zip.ts';

const fixture =
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3';

function audio(mp3: Uint8Array) {
  const tagSize = mp3[6] << 21 | mp3[7] << 14 | mp3[8] << 7 | mp3[9];
  return mp3.subarray(10 + tagSize);
}

Deno.test('ZIP service streams valid stored archives with original and converted MP3s', async () => {
  const original = await Deno.readFile(fixture);
  for (const id3v23 of [false, true]) {
    const archive = createZip().stream(
      [{ name: '01 - Song.mp3', path: fixture }],
      { id3v23 },
    );
    const blob = await new Response(archive.stream).blob();
    await archive.completion;
    const zip = new ZipReader(new BlobReader(blob));
    try {
      const entries = await zip.getEntries();
      assertEquals(entries.length, 1);
      const [entry] = entries;
      assert(!entry.directory);
      assertEquals(entry.filename, '01 - Song.mp3');
      assertEquals(entry.compressionMethod, 0);
      const bytes = await entry.getData(new Uint8ArrayWriter(), {
        checkSignature: true,
      });
      if (id3v23) {
        assertEquals(bytes.subarray(0, 4), Uint8Array.of(73, 68, 51, 3));
        assertEquals(audio(bytes), audio(original));
      } else assertEquals(bytes, original);
    } finally {
      await zip.close();
    }
  }
});

function openHandles(path: string) {
  let count = 0;
  for (const fd of Deno.readDirSync('/proc/self/fd')) {
    try {
      if (Deno.readLinkSync(`/proc/self/fd/${fd.name}`) === path) count++;
    } catch (error) {
      // The descriptor used to list /proc/self/fd can already be closed.
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return count;
}

Deno.test('ZIP cancellation closes the active raw or converted file before opening the next entry', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/first.mp3`;
    await Deno.copyFile(fixture, path);
    await Deno.truncate(path, 8 * 1024 * 1024);
    for (const id3v23 of [false, true]) {
      const archive = createZip().stream([
        { name: 'first.mp3', path },
        // An attempt to open the next entry fails the producer.
        { name: 'next.mp3', path: `${dir}/missing.mp3` },
      ], { id3v23 });
      const reader = archive.stream.getReader();
      try {
        const first = await reader.read();
        assert(!first.done);
        assertEquals(first.value.subarray(0, 4), Uint8Array.of(80, 75, 3, 4));
        assert(openHandles(path) > 0);
      } finally {
        await reader.cancel();
        reader.releaseLock();
        await archive.completion;
      }
      assertEquals(openHandles(path), 0);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('an unread ZIP abort joins the producer and a missing entry errors both stream and receipt', async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/first.mp3`;
    await Deno.copyFile(fixture, path);
    const controller = new AbortController();
    const aborted = createZip().stream([{ name: 'first.mp3', path }], {
      signal: controller.signal,
    });
    controller.abort();
    await aborted.completion;
    await assertRejects(
      () => new Response(aborted.stream).blob(),
      DOMException,
    );
    assertEquals(openHandles(path), 0);

    const broken = createZip().stream([
      { name: 'first.mp3', path },
      { name: 'missing.mp3', path: `${dir}/missing.mp3` },
    ]);
    await assertRejects(
      () => new Response(broken.stream).blob(),
      Deno.errors.NotFound,
    );
    await assertRejects(() => broken.completion, Deno.errors.NotFound);
    assertEquals(openHandles(path), 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

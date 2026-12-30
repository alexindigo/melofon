import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  BlobReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
} from '@zip-js/zip-js';
import { createZip } from '../src/zip.ts';
import {
  centralDirectoryHeader,
  crc32Update,
  createZipStream,
  dataDescriptor,
  endOfCentralDirectory,
  localFileHeader,
} from '../src/zip-stream.ts';

const fixture =
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3';

function audio(mp3: Uint8Array) {
  const tagSize = mp3[6] << 21 | mp3[7] << 14 | mp3[8] << 7 | mp3[9];
  return mp3.subarray(10 + tagSize);
}

Deno.test('ZIP service streams valid stored archives with original and converted MP3s', async () => {
  const original = await Deno.readFile(fixture);
  const name = 'Été/01 - 東京.mp3';
  for (const id3v23 of [false, true]) {
    const archive = createZip().stream(
      [{ name, path: fixture }, { name: '02 - Song.mp3', path: fixture }],
      { id3v23 },
    );
    const blob = await new Response(archive.stream).blob();
    await archive.completion;
    const zip = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
    try {
      const entries = await zip.getEntries();
      assertEquals(entries.map((entry) => entry.filename), [
        name,
        '02 - Song.mp3',
      ]);
      for (const entry of entries) {
        assert(!entry.directory);
        assertEquals(entry.compressionMethod, 0);
        const bytes = await entry.getData(new Uint8ArrayWriter(), {
          checkSignature: true,
        });
        if (id3v23) {
          assertEquals(bytes.subarray(0, 4), Uint8Array.of(73, 68, 51, 3));
          assertEquals(audio(bytes), audio(original));
        } else assertEquals(bytes, original);
      }
    } finally {
      await zip.close();
    }
  }
});

Deno.test('CRC-32 matches the standard vector regardless of chunk boundaries', () => {
  const bytes = new TextEncoder().encode('123456789');
  assertEquals(crc32Update(0, bytes), 0xcbf43926);
  let crc = 0;
  for (const byte of bytes) crc = crc32Update(crc, Uint8Array.of(byte));
  assertEquals(crc32Update(crc, new Uint8Array(0)), 0xcbf43926);
});

const name = new TextEncoder().encode('Été.mp3');
const date = new Date(2026, 11, 17, 20, 41, 20);
const dosDate = (46 << 9) | (12 << 5) | 17;
const dosTime = (20 << 11) | (41 << 5) | 10;
const zip64Limit = 0xffffffffn;

Deno.test('local headers store UTF-8 names, ZIP64 markers and descriptor flags', () => {
  for (const zip64 of [false, true]) {
    const header = localFileHeader({ name, date, zip64 });
    const view = new DataView(header.buffer);
    assertEquals(view.getUint32(0, true), 0x04034b50);
    assertEquals(view.getUint16(4, true), zip64 ? 45 : 20);
    assertEquals(view.getUint16(6, true), 0x0808);
    assertEquals(view.getUint16(8, true), 0);
    assertEquals(view.getUint16(10, true), dosTime);
    assertEquals(view.getUint16(12, true), dosDate);
    assertEquals(view.getUint32(14, true), 0);
    assertEquals(view.getUint32(18, true), zip64 ? 0xffffffff : 0);
    assertEquals(view.getUint32(22, true), zip64 ? 0xffffffff : 0);
    assertEquals(view.getUint16(26, true), name.length);
    assertEquals(view.getUint16(28, true), zip64 ? 20 : 0);
    assertEquals(header.subarray(30, 30 + name.length), name);
    if (zip64) {
      const extra = new DataView(header.buffer, 30 + name.length);
      assertEquals(extra.getUint16(0, true), 1);
      assertEquals(extra.getUint16(2, true), 16);
      assertEquals(extra.getBigUint64(4, true), 0n);
      assertEquals(extra.getBigUint64(12, true), 0n);
    }
  }
  assertThrows(
    () => localFileHeader({ name: new Uint8Array(65536), date, zip64: false }),
    RangeError,
  );
});

Deno.test('data descriptors hold a signature, CRC and matching stored sizes', () => {
  const crc = 0xcbf43926;
  const small = dataDescriptor(crc, 9n, false);
  assertEquals(small.length, 16);
  const standard = new DataView(small.buffer);
  assertEquals(standard.getUint32(0, true), 0x08074b50);
  assertEquals(standard.getUint32(4, true), crc);
  assertEquals(standard.getUint32(8, true), 9);
  assertEquals(standard.getUint32(12, true), 9);
  const large = dataDescriptor(crc, zip64Limit + 2n, true);
  assertEquals(large.length, 24);
  assertEquals(large.subarray(0, 8), small.subarray(0, 8));
  const view = new DataView(large.buffer);
  assertEquals(view.getBigUint64(8, true), 0x100000001n);
  assertEquals(view.getBigUint64(16, true), 0x100000001n);
});

Deno.test('central headers extend size and offset fields at the ZIP64 sentinel', () => {
  for (const offset of [zip64Limit - 1n, zip64Limit]) {
    const crc = 0xcbf43926;
    const size = zip64Limit;
    const header = centralDirectoryHeader({
      name,
      date,
      zip64: true,
      crc,
      size,
      offset,
    });
    const view = new DataView(header.buffer);
    assertEquals(view.getUint32(0, true), 0x02014b50);
    assertEquals(view.getUint16(6, true), 45);
    assertEquals(view.getUint16(8, true), 0x0808);
    assertEquals(view.getUint16(10, true), 0);
    assertEquals(view.getUint32(16, true), crc);
    assertEquals(view.getUint32(20, true), 0xffffffff);
    assertEquals(view.getUint32(24, true), 0xffffffff);
    assertEquals(view.getUint32(42, true), Number(offset));
    assertEquals(header.subarray(46, 46 + name.length), name);
    const extra = new DataView(header.buffer, 46 + name.length);
    assertEquals(extra.getUint16(0, true), 1);
    assertEquals(extra.getBigUint64(4, true), size);
    assertEquals(extra.getBigUint64(12, true), size);
    if (offset === zip64Limit) {
      assertEquals(extra.getUint16(2, true), 24);
      assertEquals(extra.getBigUint64(20, true), offset);
    } else assertEquals(extra.getUint16(2, true), 16);
  }
});

Deno.test('end records switch to ZIP64 on count, directory size or offset overflow', () => {
  for (
    const [count, size, offset] of [
      [65534, zip64Limit - 1n, zip64Limit - 1n],
      [65535, 100n, 900n],
      [1, zip64Limit, 900n],
      [1, 100n, zip64Limit],
    ] as const
  ) {
    const hasZip64 = count >= 65535 || size >= zip64Limit ||
      offset >= zip64Limit;
    const footer = endOfCentralDirectory(count, size, offset);
    assertEquals(footer.length, hasZip64 ? 98 : 22);
    if (hasZip64) {
      const view = new DataView(footer.buffer);
      assertEquals(view.getUint32(0, true), 0x06064b50);
      assertEquals(view.getBigUint64(4, true), 44n);
      assertEquals(view.getUint16(14, true), 45);
      assertEquals(view.getBigUint64(24, true), BigInt(count));
      assertEquals(view.getBigUint64(32, true), BigInt(count));
      assertEquals(view.getBigUint64(40, true), size);
      assertEquals(view.getBigUint64(48, true), offset);
      assertEquals(view.getUint32(56, true), 0x07064b50);
      assertEquals(view.getBigUint64(64, true), offset + size);
      assertEquals(view.getUint32(72, true), 1);
    }
    const standard = new DataView(footer.buffer, footer.length - 22);
    assertEquals(standard.getUint32(0, true), 0x06054b50);
    assertEquals(standard.getUint16(8, true), count);
    assertEquals(standard.getUint16(10, true), count);
    assertEquals(standard.getUint32(12, true), Number(size));
    assertEquals(standard.getUint32(16, true), Number(offset));
  }
});

Deno.test('an empty streaming archive has only the end record and no entries', async () => {
  const result = createZipStream([]);
  const buffer = new Uint8Array(
    await new Response(result.stream).arrayBuffer(),
  );
  await result.completion;
  assertEquals(buffer, endOfCentralDirectory(0, 0n, 0n));
  const zip = new ZipReader(new Uint8ArrayReader(buffer), {
    useWebWorkers: false,
  });
  try {
    assertEquals(await zip.getEntries(), []);
  } finally {
    await zip.close();
  }
});

Deno.test('ZIP64 records and 24-byte descriptors round-trip through ZIP readers', async () => {
  const payload = new TextEncoder().encode('123456789');
  // A small payload with explicitly widened fields tests the exact ZIP64
  // wire format without writing gigabytes of padding.
  const header = localFileHeader({ name, date, zip64: true });
  const crc = crc32Update(0, payload);
  const descriptor = dataDescriptor(crc, BigInt(payload.length), true);
  const central = centralDirectoryHeader({
    name,
    date,
    zip64: true,
    crc,
    size: BigInt(payload.length),
    offset: 0n,
  });
  const offset = BigInt(header.length + payload.length + descriptor.length);
  const end = endOfCentralDirectory(1, BigInt(central.length), offset);
  const blob = new Blob([header, payload, descriptor, central, end]);
  const zip = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
  try {
    const [entry] = await zip.getEntries();
    assert(!entry.directory);
    assertEquals(entry.filename, 'Été.mp3');
    assertEquals(
      await entry.getData(new Uint8ArrayWriter(), { checkSignature: true }),
      payload,
    );
  } finally {
    await zip.close();
  }

  const python = new Deno.Command('python3', {
    args: [
      '-c',
      `
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    assert archive.namelist() == ['\\u00c9t\\u00e9.mp3']
    assert archive.testzip() is None
    assert archive.read(archive.namelist()[0]) == b'123456789'
`,
    ],
    stdin: 'piped',
    stderr: 'piped',
  }).spawn();
  const result = python.output();
  await blob.stream().pipeTo(python.stdin);
  const { code, stderr } = await result;
  assertEquals(code, 0, new TextDecoder().decode(stderr));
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

Deno.test('twelve stalled ZIP readers cannot block an independent archive or cancellation', async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/large.mp3`;
  await Deno.copyFile(fixture, path);
  await Deno.truncate(path, 8 * 1024 * 1024);
  const zip = createZip();
  const clients = Array.from({ length: 12 }, function stall(_, index) {
    // Separate paths make it possible to prove which client's file is closed.
    const link = `${dir}/client-${index}.mp3`;
    Deno.linkSync(path, link);
    const archive = zip.stream([{ name: 'large.mp3', path: link }]);
    return { ...archive, reader: archive.stream.getReader(), link };
  });
  const fast = new AbortController();
  let fastCompletion: Promise<void> | undefined;
  const guard = Promise.withResolvers<never>();
  // A hang guard only, not a performance assertion. Keep the other clients
  // stalled until after successful completion and cancellation.
  const timer = setTimeout(function hung() {
    guard.reject(new Error('ZIP work waited for a different stalled reader'));
    fast.abort();
  }, 10_000);
  try {
    await Promise.race([
      Promise.all(clients.map(async function readHeader({ reader }) {
        const chunk = await reader.read();
        assert(!chunk.done);
        assertEquals(chunk.value.subarray(0, 4), Uint8Array.of(80, 75, 3, 4));
      })),
      guard.promise,
    ]);
    for (const client of clients) assert(openHandles(client.link) > 0);

    const archive = zip.stream([{ name: 'fast.mp3', path: fixture }], {
      signal: fast.signal,
    });
    fastCompletion = archive.completion;
    const blob = await Promise.race([
      new Response(archive.stream).blob(),
      guard.promise,
    ]);
    await archive.completion;
    const reader = new ZipReader(new BlobReader(blob), {
      useWebWorkers: false,
    });
    try {
      const [entry] = await reader.getEntries();
      assert(!entry.directory);
      assertEquals(entry.filename, 'fast.mp3');
      assertEquals(
        await entry.getData(new Uint8ArrayWriter(), { checkSignature: true }),
        await Deno.readFile(fixture),
      );
    } finally {
      await reader.close();
    }
    for (const client of clients) assert(openHandles(client.link) > 0);

    await Promise.race([clients[11].reader.cancel(), guard.promise]);
    await Promise.race([clients[11].completion, guard.promise]);
    assertEquals(openHandles(clients[11].link), 0);
    for (const client of clients.slice(0, 11)) {
      assert(openHandles(client.link) > 0);
    }
  } finally {
    clearTimeout(timer);
    fast.abort();
    await Promise.all(clients.map(async function closeClient(client) {
      try {
        await client.reader.cancel();
      } finally {
        client.reader.releaseLock();
        await client.completion;
      }
    }));
    await fastCompletion;
    for (const client of clients) assertEquals(openHandles(client.link), 0);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a file at the ZIP64 size sentinel uses an extended local header', async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/large.mp3`;
  try {
    await Deno.writeFile(path, new Uint8Array());
    await Deno.truncate(path, Number(zip64Limit));
    const result = createZipStream([{ name: 'large.mp3', path }]);
    const reader = result.stream.getReader();
    try {
      const { value } = await reader.read();
      assert(value);
      const local = new DataView(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      );
      assertEquals(local.getUint16(4, true), 45);
      assertEquals(local.getUint32(18, true), 0xffffffff);
      assertEquals(local.getUint16(28, true), 20);
    } finally {
      await reader.cancel();
      reader.releaseLock();
      await result.completion;
    }
    assertEquals(openHandles(path), 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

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

Deno.test('a ZIP that is under way finds songs that got other names meanwhile', async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (const id3v23 of [false, true]) {
      const places = new Map([['a', `${dir}/a.mp3`], ['b', `${dir}/b.mp3`]]);
      for (const path of places.values()) await Deno.copyFile(fixture, path);
      const zip = createZip({
        renamed: (_id, path) => path,
        songPath: (id) => Promise.resolve(places.get(id) ?? null),
      });
      const entries = [...places].map(([songId, path]) => ({
        name: `${songId}.mp3`,
        path,
        songId,
      }));
      const archive = zip.stream(entries, { id3v23 });
      const reader = archive.stream.getReader();
      const parts = [(await reader.read()).value!];
      for (const id of ['a', 'b']) {
        await Deno.rename(places.get(id)!, `${dir}/moved ${id}.mp3`);
        places.set(id, `${dir}/moved ${id}.mp3`);
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      await archive.completion;
      const whole = await zip.archive(entries, { id3v23 });
      for (const blob of [new Blob(parts as BlobPart[]), whole]) {
        const result = new ZipReader(new BlobReader(blob), {
          useWebWorkers: false,
        });
        const listed = await result.getEntries();
        assertEquals(listed.map((entry) => entry.filename), ['a.mp3', 'b.mp3']);
        for (const entry of listed) {
          assert(!entry.directory);
          const bytes = await entry.getData(new Uint8ArrayWriter(), {
            checkSignature: true,
          });
          assertEquals(audio(bytes), audio(await Deno.readFile(fixture)));
        }
        await result.close();
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

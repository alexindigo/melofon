import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from '@std/assert';
import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip-js/zip-js';
import { basename } from 'node:path';
import {
  archiveEntries,
  attachment,
  downloadHeadNotModified,
} from '../layers/melofon/downloads.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createMedia } from '../src/media.ts';
import { createPlaylists } from '../src/playlists.ts';
import { ownResponseBody } from '../src/response-body.ts';
import { scanLibrary } from '../src/scan.ts';
import { createStream } from '../src/stream.ts';
import { createZip } from '../src/zip.ts';
import { apiFixture, error } from './helpers/api.ts';
import { hangGuard } from './helpers/http.ts';

Deno.test('download names have safe headers, Unicode filenames and distinct ZIP entries', () => {
  assertEquals(
    attachment('Été/Live"\r\n.zip'),
    `attachment; filename="_t__Live___.zip"; filename*=UTF-8''%C3%89t%C3%A9_Live___.zip`,
  );
  assertEquals(attachment('..'), 'attachment; filename="download"');
  assertEquals(
    archiveEntries([
      { id: 'one', path: '/a/one.mp3' },
      { id: 'two', path: '/a/one.mp3' },
    ]),
    [
      { name: '01 - one.mp3', path: '/a/one.mp3', songId: 'one' },
      { name: '02 - one.mp3', path: '/a/one.mp3', songId: 'two' },
    ],
  );
  const headers = new Headers({
    'ETag': '"song"',
    'Last-Modified': 'Tue, 15 Dec 2026 12:00:00 GMT',
  });
  function condition(values: Record<string, string>) {
    return downloadHeadNotModified(
      new Request('http://melofon.home', { method: 'HEAD', headers: values }),
      headers,
    );
  }
  assert(condition({ 'If-None-Match': '"other", W/"song"' }));
  assert(condition({ 'If-Modified-Since': headers.get('Last-Modified')! }));
  assert(!condition({ 'If-Modified-Since': 'invalid' }));
  assert(
    !condition({
      'If-None-Match': '"other"',
      'If-Modified-Since': headers.get('Last-Modified')!,
    }),
  );
});

async function downloadFixture(zip = createZip()) {
  const f = await apiFixture({
    async services(f) {
      const library = createLibrary(f.store);
      await createLibraries(f.store).add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(f.store);
      return {
        library,
        playlists: createPlaylists(f.store),
        stream: createStream(createMedia(), f.cfg),
        zip,
        ownResponseBody,
      };
    },
  });
  return {
    ...f,
    library: createLibrary(f.store),
    playlists: createPlaylists(f.store),
  };
}

async function bytes(response: Response) {
  return new Uint8Array(await response.arrayBuffer());
}

function audioPackets(mp3: Uint8Array) {
  const size = mp3[6] << 21 | mp3[7] << 14 | mp3[8] << 7 | mp3[9];
  return mp3.subarray(10 + size);
}

function assertConverted(original: Uint8Array, rewritten: Uint8Array) {
  assertEquals(original.subarray(0, 4), Uint8Array.of(73, 68, 51, 4));
  assertEquals(rewritten.subarray(0, 4), Uint8Array.of(73, 68, 51, 3));
  assertEquals(audioPackets(rewritten), audioPackets(original));
}

Deno.test('native song download sends original or ID3v2.3 bytes with ranges and conditional GET and HEAD', async () => {
  const f = await downloadFixture();
  try {
    const { credential } = await f.login('bearer');
    const songs = await f.library.listSongs({ size: 20, offset: 0 });
    const song = songs.find((row) =>
      basename(row.path) === '01 - First Song.mp3'
    )!;
    const original = await Deno.readFile(song.path);
    const url = `/api/v1/songs/${song.id}/download`;
    await error(await f.get(url), 401, 'unauthenticated');
    await error(
      await f.get('/api/v1/songs/missing/download', credential),
      404,
      'not_found',
    );
    await error(
      await f.get(`${url}?id3=3`, credential),
      400,
      'invalid_field',
      'id3',
    );
    await error(
      await f.get(`${url}?id3=v2.3&id3=v2.3`, credential),
      400,
      'invalid_field',
      'id3',
    );
    await error(
      await f.get(`${url}?format=mp3`, credential),
      400,
      'unknown_field',
      'format',
    );
    const tags: string[] = [];
    for (const query of ['', '?id3=v2.3']) {
      const get = await f.get(url + query, credential);
      assertEquals(get.status, 200);
      assertEquals(get.headers.get('content-type'), 'audio/mpeg');
      assertEquals(
        get.headers.get('content-disposition'),
        'attachment; filename="01 - First Song.mp3"',
      );
      assertEquals(get.headers.get('cache-control'), 'private, no-cache');
      const etag = get.headers.get('etag')!;
      assert(etag);
      tags.push(etag);
      const actual = await bytes(get);
      if (query) assertConverted(original, actual);
      else assertEquals(actual, original);
      const head = await f.request(url + query, {
        method: 'HEAD',
        headers: { Authorization: `Bearer ${credential}`, Range: 'bytes=0-9' },
      });
      assertEquals(head.status, 200);
      assertEquals(head.headers.get('content-length'), String(actual.length));
      assertEquals(
        head.headers.get('content-disposition'),
        get.headers.get('content-disposition'),
      );
      assertEquals(head.headers.get('etag'), etag);
      assertEquals(head.headers.get('content-range'), null);
      assertEquals((await bytes(head)).length, 0);
      for (const method of ['GET', 'HEAD']) {
        const cached = await f.request(url + query, {
          method,
          headers: {
            Authorization: `Bearer ${credential}`,
            'If-None-Match': etag,
          },
        });
        assertEquals(cached.status, 304);
        assertEquals((await bytes(cached)).length, 0);
      }
      const partial = await f.get(url + query, credential, {
        Range: 'bytes=0-9',
        'If-Range': head.headers.get('last-modified')!,
      });
      assertEquals(partial.status, 206);
      assertEquals(
        partial.headers.get('content-range'),
        `bytes 0-9/${actual.length}`,
      );
      assertEquals(await bytes(partial), actual.subarray(0, 10));
      const full = await f.get(url + query, credential, {
        Range: 'bytes=0-9',
        'If-Range': '"stale"',
      });
      assertEquals(full.status, 200);
      assertEquals(await bytes(full), actual);
    }
    assertNotEquals(tags[0], tags[1]);
    const video = songs.find((row) => row.isVideo)!;
    const unchanged = await f.get(
      `/api/v1/songs/${video.id}/download?id3=v2.3`,
      credential,
    );
    assertEquals(unchanged.status, 200);
    assertEquals(await bytes(unchanged), await Deno.readFile(video.path));
  } finally {
    await f.close();
  }
});

async function zipContents(response: Response) {
  const zip = new ZipReader(new BlobReader(await response.blob()), {
    useWebWorkers: false,
  });
  try {
    const contents = new Map<string, Uint8Array>();
    for (const entry of await zip.getEntries()) {
      assert(!entry.directory);
      contents.set(
        entry.filename,
        await entry.getData(new Uint8ArrayWriter(), { checkSignature: true }),
      );
    }
    return contents;
  } finally {
    await zip.close();
  }
}

Deno.test('native collection downloads package album, artist and visible playlist files as attachments', async () => {
  const f = await downloadFixture();
  try {
    const owner = (await f.login('cookie')).credential;
    await f.auth.users.create(f.admin.id, {
      username: 'listener',
      password: 'listener-password',
      role: 'user',
    });
    const other =
      (await f.login('bearer', 'listener', 'listener-password')).credential;
    const songs = await f.library.listSongs({ size: 20, offset: 0 });
    const first = songs.find((row) =>
      basename(row.path) === '01 - First Song.mp3'
    )!;
    const album = (await f.library.getAlbum(first.albumId!))!;
    const artist = (await f.library.getArtistSongs({
      kind: 'artist',
      id: first.artistId!,
    }))!;
    const playlist = await f.playlists.create('admin', 'Été/Live', [
      first.id,
      first.id,
    ]);
    const publicList = await f.playlists.create(
      'admin',
      'Public',
      [first.id],
      true,
    );
    const empty = await f.playlists.create('admin', 'Empty', []);
    const emptyDownload = await f.get(
      `/api/v1/playlists/${empty.id}/download`,
      owner,
    );
    assertEquals(emptyDownload.status, 200);
    assertEquals((await zipContents(emptyDownload)).size, 0);
    const cases = [
      [
        'albums',
        first.albumId,
        'attachment; filename="Fixture Album.zip"',
        album.songs,
      ],
      [
        'artists',
        first.artistId,
        'attachment; filename="Fixture Artist.zip"',
        artist.songs,
      ],
      [
        'playlists',
        playlist.id,
        `attachment; filename="_t__Live.zip"; filename*=UTF-8''%C3%89t%C3%A9_Live.zip`,
        [first, first],
      ],
    ] as const;
    assertEquals(album.songs.map((row) => basename(row.path)).sort(), [
      '01 - First Song.mp3',
      '02 - Second Song.mp3',
      '03 - Clip.mp4',
    ]);
    assertEquals(
      artist.songs.map((row) => row.id).sort(),
      album.songs.map((row) => row.id).sort(),
    );
    for (const [kind, id, disposition, expected] of cases) {
      const url = `/api/v1/${kind}/${id}/download`;
      await error(
        await f.get(`/api/v1/${kind}/missing/download`, owner),
        404,
        'not_found',
      );
      const original = await f.get(url, owner);
      assertEquals(original.status, 200);
      const raw = await zipContents(original);
      assertEquals(raw.size, expected.length);
      const get = await f.get(`${url}?id3=v2.3`, owner, { Range: 'bytes=0-9' });
      assertEquals(get.status, 200);
      assertEquals(get.headers.get('content-type'), 'application/zip');
      assertEquals(get.headers.get('content-disposition'), disposition);
      assertEquals(get.headers.get('cache-control'), 'private, no-store');
      assertEquals(get.headers.get('content-length'), null);
      const head = await f.request(`${url}?id3=v2.3`, {
        method: 'HEAD',
        headers: { Cookie: owner },
      });
      assertEquals(head.status, 200);
      for (
        const name of ['content-type', 'content-length', 'content-disposition']
      ) {
        assertEquals(head.headers.get(name), get.headers.get(name));
      }
      assertEquals((await bytes(head)).length, 0);
      const converted = await zipContents(get);
      assertEquals([...converted.keys()], [...raw.keys()]);
      for (const [index, row] of expected.entries()) {
        const entry = `${String(index + 1).padStart(2, '0')} - ${
          basename(row.path)
        }`;
        const source = await Deno.readFile(row.path);
        assertEquals(raw.get(entry), source);
        if (row.id === first.id) assertConverted(source, converted.get(entry)!);
        if (row.isVideo) assertEquals(converted.get(entry), source);
      }
    }
    await error(
      await f.get(`/api/v1/playlists/${playlist.id}/download`, other),
      404,
      'not_found',
    );
    const visible = await f.get(
      `/api/v1/playlists/${publicList.id}/download`,
      other,
    );
    assertEquals(visible.status, 200);
    assertEquals((await zipContents(visible)).size, 1);
  } finally {
    await f.close();
  }
});

Deno.test('native collection HEAD returns attachment metadata without opening a ZIP', async () => {
  let archiveCalls = 0;
  const f = await downloadFixture({
    archive() {
      archiveCalls++;
      return Promise.resolve(new Blob());
    },
    stream() {
      throw new Error('HEAD must not start streaming a ZIP');
    },
  });
  try {
    const { credential } = await f.login('bearer');
    const [song] = await f.library.listSongs({ size: 1, offset: 0 });
    const head = await f.request(
      `/api/v1/albums/${song.albumId}/download?id3=v2.3`,
      {
        method: 'HEAD',
        headers: { Authorization: `Bearer ${credential}` },
      },
    );
    assertEquals(head.status, 200);
    assertEquals(head.headers.get('content-type'), 'application/zip');
    assertEquals(
      head.headers.get('content-disposition'),
      'attachment; filename="Fixture Album.zip"',
    );
    assertEquals(archiveCalls, 0);
    assertEquals(head.headers.get('content-length'), null);
    assertEquals(head.body, null);
  } finally {
    await f.close();
  }
});

Deno.test('aborting an HTTP ZIP download joins the producer before reading later files', async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/first.mp3`;
  await Deno.writeFile(path, new Uint8Array());
  await Deno.truncate(path, 16 * 1024 * 1024);
  const zip = createZip();
  let completion: Promise<void> | undefined;
  const f = await downloadFixture({
    ...zip,
    stream(_entries, options) {
      const archive = zip.stream([
        { name: 'first.mp3', path },
        { name: 'next.mp3', path: `${dir}/missing.mp3` },
      ], options);
      completion = archive.completion;
      return archive;
    },
  });
  const controller = new AbortController();
  try {
    const { credential } = await f.login('bearer');
    const [song] = await f.library.listSongs({ size: 1, offset: 0 });
    const response = await f.request(
      `/api/v1/albums/${song.albumId}/download`,
      {
        headers: { Authorization: `Bearer ${credential}` },
        signal: controller.signal,
      },
    );
    assertEquals(response.status, 200);
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      assert(!first.done);
      assertEquals(first.value.subarray(0, 4), Uint8Array.of(80, 75, 3, 4));
      controller.abort();
      await assertRejects(async () => {
        while (!(await reader.read()).done) {
          // Consume any HTTP data already queued before abort.
        }
      }, DOMException);
    } finally {
      controller.abort();
      reader.releaseLock();
    }
    assert(completion);
    await completion;
  } finally {
    controller.abort();
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a thirteenth HTTP ZIP download finishes and a stalled client cancels while the others remain stalled', async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/large.mp3`;
  await Deno.writeFile(path, new Uint8Array());
  // Sparse fixture larger than the HTTP transport can queue for a stopped reader.
  await Deno.truncate(path, 64 * 1024 * 1024);
  const zip = createZip();
  const stalledCount = 12;
  const completions: Promise<void>[] = [];
  const settled = new Set<number>();
  const f = await downloadFixture({
    ...zip,
    stream(entries, options) {
      const index = completions.length;
      const archive = zip.stream(
        index < stalledCount
          ? [{ name: 'large.mp3', path }, {
            name: 'next.mp3',
            path: `${dir}/missing.mp3`,
          }]
          : entries,
        options,
      );
      completions.push(archive.completion.then(function recordCompletion() {
        settled.add(index);
      }));
      // Test cleanup joins all receipts, including failures on stalled requests.
      void completions[index].catch(() => {});
      return archive;
    },
  });
  const stalled = Array.from(
    { length: stalledCount },
    () => new AbortController(),
  );
  const fast = new AbortController();
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  try {
    const { credential } = await f.login('bearer');
    const [song] = await f.library.listSongs({ size: 1, offset: 0 });
    const album = (await f.library.getAlbum(song.albumId!))!;
    const url = `/api/v1/albums/${song.albumId}/download`;
    const headers = {
      Authorization: `Bearer ${credential}`,
      Connection: 'close',
    };
    // Only a hang guard: the assertions are about which requests complete
    // before any of the other readers are released.
    const bound = hangGuard();
    const guard = Promise.withResolvers<never>();
    void guard.promise.catch(() => {});
    const hung = function hung() {
      guard.reject(
        new Error('HTTP ZIP work waited for a different stalled client'),
      );
    };
    bound.addEventListener('abort', hung, { once: true });
    try {
      for (const { signal } of stalled) {
        const response = await f.request(url, {
          headers,
          signal: AbortSignal.any([signal, bound]),
        });
        assertEquals(response.status, 200);
        const reader = response.body!.getReader();
        readers.push(reader);
        const first = await reader.read();
        assert(!first.done);
        assertEquals(first.value.subarray(0, 4), Uint8Array.of(80, 75, 3, 4));
      }
      assertEquals(completions.length, stalledCount);
      assertEquals([...settled], []);

      const response = await f.request(url, {
        headers,
        signal: AbortSignal.any([fast.signal, bound]),
      });
      assertEquals(response.status, 200);
      const contents = await zipContents(response);
      for (const entry of archiveEntries(album.songs)) {
        assertEquals(contents.get(entry.name), await Deno.readFile(entry.path));
      }
      await Promise.race([completions[stalledCount], guard.promise]);
      assertEquals([...settled], [stalledCount]);

      stalled[stalledCount - 1].abort();
      await Promise.race([completions[stalledCount - 1], guard.promise]);
      assertEquals([...settled], [stalledCount, stalledCount - 1]);
    } finally {
      bound.removeEventListener('abort', hung);
    }
  } finally {
    fast.abort();
    for (const controller of stalled) controller.abort();
    for (const reader of readers) reader.releaseLock();
    try {
      await f.close();
      await Promise.all(completions);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

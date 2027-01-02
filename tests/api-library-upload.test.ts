import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import { apiFixture, error } from './helpers/api.ts';
import {
  createLibraryUpload,
  type LibraryUpload,
  type LibraryUploadInput,
} from '../src/library-upload.ts';
import { createLibraries, type Libraries } from '../src/libraries.ts';
import { createScan, type ScanService } from '../src/scan.ts';
import { createMedia, type Media } from '../src/media.ts';
import { createStream } from '../src/stream.ts';
import { createLibrary } from '../src/library.ts';
import { idleClock } from './helpers/idle-clock.ts';
import { captureLogs } from './helpers/logging.ts';

const mp3 =
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3';
const flac = 'tests/fixtures/media/clip.flac';
function sha(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function receipt<T>(work: Promise<T>, description: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expired.reject(new Error(`Timed out waiting for ${description}`)),
    120000,
  );
  try {
    return await Promise.race([work, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function libraryEvents(
  f: Awaited<ReturnType<typeof apiFixture>>,
  credential: string,
) {
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let changed = Promise.withResolvers<void>();
  const socket = new WebSocket(
    `${f.origin.replace('http:', 'ws:')}/api/v1/events`,
    {
      headers: { Authorization: `Bearer ${credential}`, Origin: f.origin },
    },
  );
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data));
    if (frame.type === 'hello') {
      assert(frame.api.features.includes('library-upload'));
      ready.resolve();
    }
    if (frame.events?.libraries?.aspects.includes('catalog')) changed.resolve();
  };
  socket.onclose = () => closed.resolve();
  socket.onerror = () => ready.reject(new Error('Events socket failed'));
  return {
    ready: receipt(ready.promise, 'events hello'),
    next() {
      changed = Promise.withResolvers<void>();
      return changed.promise;
    },
    async close() {
      socket.close();
      await receipt(closed.promise, 'events close');
    },
  };
}

async function fixture() {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'api-upload-' }),
  );
  const logs = captureLogs();
  const clock = idleClock();
  let uploads!: LibraryUpload;
  let startAgain!: () => Promise<LibraryUpload>;
  let scan!: ScanService;
  let libraries!: Libraries;
  let media!: Media;
  let libraryId = '';
  let observe: ((input: LibraryUploadInput) => void) | undefined;
  const firstBytes = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  const f = await apiFixture({
    async services(f) {
      media = createMedia(undefined, f.state);
      scan = createScan(f.store, media, { state: f.state, notify: f.notify });
      libraries = createLibraries(f.store, {
        dataDir: f.dir,
        notify: f.notify,
      });
      libraryId = (await libraries.add('Music', root)).id;
      await Deno.mkdir(`${root}/.melofon/uploads`, { recursive: true });
      startAgain = () =>
        createLibraryUpload({
          libraries,
          state: f.state,
          scan,
          media,
          log: logs.log,
          deadline: clock.deadline,
          link: (source, destination) => Deno.link(source, destination),
        });
      uploads = await startAgain();
      return {
        libraryUpload: {
          put(input: LibraryUploadInput) {
            observe?.(input);
            if (input.path === 'disconnect.mp3') {
              assert(input.signal instanceof AbortSignal);
              input.signal.addEventListener('abort', () => aborted.resolve(), {
                once: true,
              });
              return uploads.put({
                ...input,
                body: input.body!.pipeThrough(
                  new TransformStream({
                    transform(chunk, controller) {
                      controller.enqueue(chunk);
                      firstBytes.resolve();
                    },
                  }),
                ),
              }).finally(() => settled.resolve());
            }
            return uploads.put(input);
          },
        },
        libraries,
        scan,
        media,
        library: createLibrary(f.store),
        stream: createStream(media, f.cfg),
      };
    },
  });
  const credential = (await f.login('bearer')).credential;
  function url(path: string, id = libraryId) {
    return `/api/v1/admin/libraries/${id}/files?${new URLSearchParams({
      path,
    })}`;
  }
  function put(
    path: string,
    body: BodyInit | null,
    extra: Record<string, string> = {},
    id?: string,
    auth = credential,
  ) {
    return f.request(url(path, id), {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${auth}`,
        Origin: f.origin,
        'Content-Type': 'application/octet-stream',
        ...extra,
      },
      body,
    });
  }
  async function idle() {
    await scan.start({ ifRunning: true });
    assertEquals((await scan.status()).lastError, null);
  }
  async function parts() {
    const names: string[] = [];
    for await (const entry of Deno.readDir(`${root}/.melofon/uploads`)) {
      names.push(entry.name);
    }
    return names;
  }
  return {
    ...f,
    clock,
    root,
    libraryId,
    credential,
    url,
    put,
    idle,
    parts,
    scan,
    libraries,
    uploads,
    startAgain,
    firstBytes: firstBytes.promise,
    aborted: aborted.promise,
    settled: settled.promise,
    observe(fn: (input: LibraryUploadInput) => void) {
      observe = fn;
    },
    async close() {
      await uploads.close();
      await scan.close();
      await media.close();
      await f.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test('library upload API: real MP3 and FLAC become API songs with identical downloads', async () => {
  const f = await fixture();
  const events = libraryEvents(f, f.credential);
  try {
    await f.state.set('melofon.jsonMaxBytes', '8');
    await events.ready;
    const files = [[mp3, 'Artist/Album/e\u0301.mp3'], [
      flac,
      'Artist/FLAC/\u00e9.flac',
    ]] as const;
    for (const [source, path] of files) {
      const bytes = await Deno.readFile(source);
      const changed = events.next();
      const digest = createHash('sha256').update(bytes).digest('base64');
      const response = await f.put(path, bytes, {
        'Content-Digest': `sha-256=:${digest}:`,
      });
      assertEquals(response.status, 201, await response.clone().text());
      assertEquals(await response.json(), {
        file: {
          libraryId: f.libraryId,
          path,
          sizeBytes: bytes.length,
          sha256: sha(bytes),
        },
      });
      await receipt(changed, 'libraries catalog event');
      await f.idle();
      const songsResponse = await f.get(
        `/api/v1/songs?libraryId=${f.libraryId}`,
        f.credential,
      );
      assertEquals(
        songsResponse.status,
        200,
        await songsResponse.clone().text(),
      );
      const songs = (await songsResponse.json()).songs as {
        id: string;
        path: string;
      }[];
      const song = songs.find((song) => song.path === path);
      assert(song, JSON.stringify(songs));
      const download = await f.get(
        `/api/v1/songs/${song.id}/download`,
        f.credential,
      );
      assertEquals(download.status, 200);
      assertEquals(
        sha(new Uint8Array(await download.arrayBuffer())),
        sha(bytes),
      );
      const before = await Deno.stat(`${f.root}/${path}`);
      const retry = await f.put(path, bytes);
      assertEquals(retry.status, 200);
      assertEquals((await retry.json()).file.sha256, sha(bytes));
      assertEquals((await Deno.stat(`${f.root}/${path}`)).mtime, before.mtime);
      await f.idle();
    }
    assertEquals(await f.parts(), []);
    const settings = await f.state.describe();
    assert(settings.some((setting) => setting.key === 'uploads.maxMegabytes'));
    assert(settings.some((setting) => setting.key === 'uploads.maxConcurrent'));
  } finally {
    await events.close();
    await f.close();
  }
});

Deno.test('library upload API: permissions, validation and result codes preserve existing files', async () => {
  const f = await fixture();
  let calls = 0;
  f.observe(() => {
    calls++;
  });
  const link = Deno.link;
  try {
    const bytes = await Deno.readFile(mp3);
    await error(
      await f.request(f.url('song.mp3'), {
        method: 'PUT',
        headers: { Origin: f.origin },
        body: bytes,
      }),
      401,
      'unauthenticated',
    );
    const reader = await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const readerKey =
      (await f.login('bearer', reader.username, 'password-reader')).credential;
    await error(
      await f.put('song.mp3', bytes, {}, undefined, readerKey),
      403,
      'forbidden',
    );
    await error(
      await f.put('song.mp3', bytes, { Origin: 'http://elsewhere.test' }),
      403,
      'origin',
    );
    assertEquals(
      calls,
      0,
      'rights and origin checked before the core receives the body',
    );
    await error(
      await f.put('song.mp3', bytes, {}, 'missing'),
      404,
      'not_found',
    );
    for (
      const path of [
        '',
        '../song.mp3',
        'a//b.mp3',
        '.hidden/song.mp3',
        'a\\b.mp3',
      ]
    ) {
      await error(await f.put(path, bytes), 400, 'invalid_field', 'path');
    }
    await error(
      await f.request(f.url('song.mp3') + '&path=another.mp3', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${f.credential}`, Origin: f.origin },
        body: bytes,
      }),
      400,
      'invalid_field',
      'path',
    );
    for (const path of ['%FF.mp3', '%ED%A0%80.mp3', 'a/%C3.mp3']) {
      await error(
        await f.request(f.url('') + path, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${f.credential}`,
            Origin: f.origin,
          },
          body: bytes,
        }),
        400,
        'invalid_field',
        'path',
      );
    }
    await error(await f.put('song.txt', bytes), 415, 'unsupported_media_type');
    await error(
      await f.put('song.mp3', new TextEncoder().encode('not audio')),
      415,
      'unsupported_media_type',
    );
    await error(
      await f.put('song.mp3', bytes, {
        'Content-Digest': `sha-256=:${btoa('\0'.repeat(32))}:`,
      }),
      400,
      'upload_incomplete',
    );
    await error(
      await f.put('song.mp3', bytes, { 'Content-Digest': 'invalid' }),
      400,
      'invalid_field',
      'Content-Digest',
    );
    await error(await f.put('song.mp3', null), 400, 'upload_incomplete');
    const original = await f.put('song.mp3', bytes);
    assertEquals(original.status, 201, await original.clone().text());
    await original.body?.cancel();
    await f.idle();
    await error(
      await f.put('song.mp3', new Uint8Array([1, 2, 3])),
      409,
      'file_exists',
    );
    assertEquals(await Deno.readFile(`${f.root}/song.mp3`), bytes);
    await Deno.symlink(`${f.root}/song.mp3`, `${f.root}/linked.mp3`);
    await error(await f.put('linked.mp3', bytes), 400, 'invalid_field', 'path');
    await Deno.chmod(f.root, 0o555);
    await error(await f.put('read-only.mp3', bytes), 409, 'library_read_only');
    await Deno.chmod(f.root, 0o755);
    Deno.link = (source, target) =>
      String(target).endsWith('/full.mp3')
        ? Promise.reject(
          Object.assign(new Error('disk full'), { code: 'ENOSPC' }),
        )
        : link(source, target);
    await error(await f.put('full.mp3', bytes), 507, 'storage_full');
    Deno.link = link;
    await f.state.set('uploads.maxMegabytes', '1');
    await error(
      await f.put('large.mp3', new Uint8Array(1024 * 1024 + 1)),
      413,
      'too_large',
    );
    await error(
      await f.put(
        'chunked.mp3',
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(512 * 1024));
            controller.enqueue(new Uint8Array(512 * 1024 + 1));
            controller.close();
          },
        }),
      ),
      413,
      'too_large',
    );
    const missing = await Deno.makeTempDir({ prefix: 'offline-upload-' });
    const unavailable = await f.libraries.add('Offline', missing);
    await Deno.remove(missing);
    await error(
      await f.put('song.mp3', bytes, {}, unavailable.id),
      409,
      'library_unavailable',
    );
    assertEquals(await f.parts(), []);
    const unchanged = await f.json('/api/v1/admin/libraries', 'POST', {
      name: 'No path',
    }, f.credential);
    await error(unchanged, 400, 'invalid_field', 'path');
  } finally {
    Deno.link = link;
    await Deno.chmod(f.root, 0o755);
    await f.close();
  }
});

Deno.test('library upload API: HTTP disconnect aborts the exact service input and releases admission', async () => {
  const f = await fixture();
  let connection: Deno.TcpConn | undefined;
  try {
    await f.state.set('uploads.maxConcurrent', '1');
    const address = new URL(f.origin);
    connection = await Deno.connect({
      hostname: address.hostname,
      port: Number(address.port),
    });
    const headers = [
      `PUT ${f.url('disconnect.mp3')} HTTP/1.1`,
      `Host: ${address.host}`,
      `Origin: ${f.origin}`,
      `Authorization: Bearer ${f.credential}`,
      'Content-Type: application/octet-stream',
      'Content-Length: 1048576',
      '',
      '',
    ].join('\r\n');
    const prefix = new TextEncoder().encode(headers);
    const packet = new Uint8Array(prefix.length + 128 * 1024);
    packet.set(prefix);
    let offset = 0;
    while (offset < packet.length) {
      offset += await connection.write(packet.subarray(offset));
    }
    await receipt(f.firstBytes, 'first upload bytes at the service');
    await error(
      await f.put('other.mp3', await Deno.readFile(mp3)),
      429,
      'too_many_uploads',
    );
    connection.close();
    connection = undefined;
    await receipt(f.aborted, 'HTTP disconnect at input.signal');
    await receipt(f.settled, 'cancelled upload cleanup');
    assertEquals(await f.parts(), []);
    await assertRejects(
      () => Deno.stat(`${f.root}/disconnect.mp3`),
      Deno.errors.NotFound,
    );
    const next = await f.put('other.mp3', await Deno.readFile(mp3));
    assertEquals(next.status, 201, await next.clone().text());
    await next.body?.cancel();
    await f.idle();
  } finally {
    connection?.close();
    await f.close();
  }
});

Deno.test('library upload API: cleanup failure does not replace the public upload error', async () => {
  const f = await fixture();
  const directory = `${f.root}/.melofon/uploads`;
  try {
    f.observe((input) => {
      const reader = input.body!.getReader();
      input.body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else {
            await Deno.chmod(directory, 0o555);
            controller.enqueue(chunk.value);
          }
        },
        cancel: (reason) => reader.cancel(reason),
      }, { highWaterMark: 0 });
    });
    await error(
      await f.put('incomplete.mp3', await Deno.readFile(mp3), {
        'Content-Digest': `sha-256=:${btoa('\0'.repeat(32))}:`,
      }),
      400,
      'upload_incomplete',
    );
    await Deno.chmod(directory, 0o755);
    await f.uploads.close();
    // A stop leaves the half-done part, the next start takes it away.
    assertEquals((await f.parts()).length, 1);
    await (await f.startAgain()).close();
    assertEquals(await f.parts(), []);
  } finally {
    await Deno.chmod(directory, 0o755);
    await f.close();
  }
});

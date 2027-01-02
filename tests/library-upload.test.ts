import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createHash } from 'node:crypto';
import { umask } from 'node:process';
import { open } from 'node:fs/promises';
import {
  createLibraryUpload,
  createTurns,
  LibraryUploadError,
  uploadDigest,
  uploadFailure,
  uploadLength,
  validateUploadPath,
} from '../src/library-upload.ts';
import { scannerSupportsMedia } from '../src/scan.ts';
import { createLibraries, type LibraryRow } from '../src/libraries.ts';
import type { State } from '../src/state.ts';
import { openStore } from '../src/store/index.ts';
import { createHolds } from './helpers/holds.ts';
import { idleClock } from './helpers/idle-clock.ts';
import { captureLogs, parseLogfmt } from './helpers/logging.ts';

const bytes = new TextEncoder().encode('fixture media bytes');
function body(value = bytes) {
  return new Blob([value]).stream();
}
function sha(value: Uint8Array) {
  return createHash('sha256').update(value).digest('hex');
}
async function failure(work: () => Promise<unknown>, code: string) {
  const error = await assertRejects(work, LibraryUploadError);
  assertEquals(error.code, code);
  return error;
}

/** A link which behaves normally until the song itself is published. */
function linkAtPublication(publish: typeof Deno.link): typeof Deno.link {
  const link = Deno.link;
  return (source, target) =>
    (String(target).includes('/.melofon/uploads/') ? link : publish)(
      source,
      target,
    );
}

async function fixture(
  options: { max?: number; concurrent?: number; audio?: boolean } = {},
) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'upload-' }),
  );
  const rows: LibraryRow[] = [{
    id: 'music',
    name: 'Music',
    path: root,
    available: true,
  }];
  const declarations = new Map<string, unknown>();
  const requests: unknown[] = [];
  const logs = captureLogs();
  const state = {
    declare(key: string, value: { default: unknown }) {
      declarations.set(key, value);
    },
    getTyped(key: string) {
      const values: Record<string, number> = {
        'uploads.maxMegabytes': options.max ?? 1,
        'uploads.maxConcurrent': options.concurrent ?? 4,
        'lookups.bodyIdleSeconds': 600,
      };
      return Promise.resolve(values[key]);
    },
  } as unknown as Pick<State, 'declare' | 'getTyped'>;
  const clock = idleClock();
  const settings = {
    deadline: clock.deadline,
    libraries: { listForWriting: () => Promise.resolve(rows) },
    state,
    media: {
      probe: () => Promise.resolve({ hasAudio: options.audio ?? true }),
    } as Parameters<typeof createLibraryUpload>[0]['media'],
    scan: {
      request: (value: unknown) => {
        requests.push(value);
        return Promise.resolve();
      },
    },
    link: (source: string, destination: string) =>
      Deno.link(source, destination),
    log: logs.log,
  };
  const service = await createLibraryUpload(settings);
  async function parts() {
    const found: string[] = [];
    try {
      for await (const entry of Deno.readDir(`${root}/.melofon/uploads`)) {
        found.push(entry.name);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    return found.sort();
  }
  return {
    root,
    rows,
    clock,
    declarations,
    requests,
    logs: logs.lines,
    service,
    settings,
    parts,
    put: (path = 'album/song.mp3', data = bytes) =>
      service.put({
        libraryId: 'music',
        path,
        body: body(data),
      }),
    async close() {
      await service.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test('upload path validation preserves Unicode and rejects every unsafe segment', () => {
  for (
    const path of [
      'album/song.mp3',
      '\u00e9/e\u0301.mp3',
      'a'.repeat(251) + '.mp3',
    ]
  ) {
    assertEquals(validateUploadPath(path), path);
  }
  for (
    const path of [
      '',
      '/a.mp3',
      'a//b.mp3',
      'a/',
      '.',
      '..',
      'a/../b.mp3',
      './a.mp3',
      '.hidden/a.mp3',
      'a/.hidden.mp3',
      'a\\b.mp3',
      'a\0b.mp3',
      'a\nb.mp3',
      'a\x7fb.mp3',
      'a\x85b.mp3',
      '\ud800.mp3',
      '\u00e9'.repeat(126) + '.mp3',
    ]
  ) {
    const error = assertThrows(
      () => validateUploadPath(path),
      LibraryUploadError,
    );
    assertEquals(error.field, 'path');
  }
});

Deno.test('upload header and scanner media boundary validation', () => {
  assertEquals(uploadLength(), undefined);
  assertEquals(uploadLength(null), undefined);
  assertEquals(uploadLength('123'), 123);
  for (const value of ['', '-1', '1.2', 'no', '9007199254740992']) {
    assertThrows(() => uploadLength(value), LibraryUploadError);
  }
  assertEquals(uploadDigest(null), undefined);
  const digest = createHash('sha256').update(bytes).digest('base64');
  assertEquals(uploadDigest(`sha-256=:${digest}:`), sha(bytes));
  for (
    const value of [
      '',
      'sha256=abc',
      'sha-256=:abc:',
      'sha-256=:' + 'A'.repeat(42) + 'B=:',
    ]
  ) {
    assertThrows(() => uploadDigest(value), LibraryUploadError);
  }
  for (
    const extension of [
      'mp3',
      'FLAC',
      'm4a',
      'ogg',
      'opus',
      'wav',
      'mp4',
      'mkv',
      'webm',
      'm4v',
    ]
  ) {
    assert(scannerSupportsMedia(`song.${extension}`));
  }
  assertEquals(scannerSupportsMedia('cover.jpg'), false);
  assertEquals(scannerSupportsMedia('song.txt'), false);
});

Deno.test('upload I/O failures expose safe typed errors', () => {
  for (const code of ['ENOSPC', 'EDQUOT']) {
    assertEquals(uploadFailure({ code }).code, 'storage_full');
  }
  for (const code of ['EROFS', 'EPERM', 'EACCES']) {
    assertEquals(uploadFailure({ code }).code, 'library_read_only');
  }
  assertEquals(
    uploadFailure(new Deno.errors.PermissionDenied()).code,
    'library_read_only',
  );
  assertEquals(
    uploadFailure(new Error('/private/path')).message,
    'Library cannot receive this file',
  );
  const typed = new LibraryUploadError('file_exists', 'Exists');
  assertEquals(uploadFailure(typed), typed);
  const cancelled = new AbortController();
  cancelled.abort();
  assertEquals(
    uploadFailure(typed, cancelled.signal).code,
    'upload_incomplete',
  );
});

Deno.test('upload classifies a real filesystem ENOSPC without parsing an error message', async () => {
  const full = await open('/dev/full', 'w');
  try {
    const error = await assertRejects(() => full.write(bytes));
    assertEquals(uploadFailure(error).code, 'storage_full');
  } finally {
    await full.close();
  }
});

Deno.test('upload publishes complete bytes with normal permissions; identical retries do not write', async () => {
  const f = await fixture();
  try {
    const value = await f.put();
    assertEquals(value, {
      created: true,
      file: {
        libraryId: 'music',
        path: 'album/song.mp3',
        sizeBytes: bytes.length,
        sha256: sha(bytes),
      },
    });
    assertEquals(await Deno.readFile(`${f.root}/album/song.mp3`), bytes);
    const before = await Deno.stat(`${f.root}/album/song.mp3`);
    assertEquals(before.mode! & 0o777, 0o666 & ~umask());
    assertEquals(f.requests, [{
      mode: 'quick',
      folder: { libraryId: 'music', path: 'album' },
    }]);
    assertEquals(await f.parts(), []);
    assertEquals(await f.put(), { ...value, created: false });
    assertEquals(
      (await Deno.stat(`${f.root}/album/song.mp3`)).mtime,
      before.mtime,
    );
    await failure(
      () => f.put('album/song.mp3', new Uint8Array([1, 2])),
      'file_exists',
    );
    assertEquals(await Deno.readFile(`${f.root}/album/song.mp3`), bytes);
    assertEquals(f.logs.map((line) => parseLogfmt(line).event), [
      'library_upload_complete',
      'library_upload_complete',
      'library_upload_failed',
    ]);
    assertEquals(f.declarations.get('uploads.maxMegabytes'), {
      type: 'integer',
      minimum: 1,
      default: 4096,
    });
    assertEquals(f.declarations.get('uploads.maxConcurrent'), {
      type: 'integer',
      minimum: 1,
      default: 4,
    });
  } finally {
    await f.close();
  }
});

Deno.test('upload validates library, path, size and media before consuming a body', async () => {
  const f = await fixture();
  let reads = 0;
  function untouched() {
    return new ReadableStream<Uint8Array>({
      pull() {
        reads++;
      },
    }, { highWaterMark: 0 });
  }
  try {
    for (
      const [libraryId, path, contentLength, code] of [
        ['missing', 'song.mp3', null, 'not_found'],
        ['music', '../song.mp3', null, 'invalid_field'],
        ['music', 'song.mp3', '1048577', 'too_large'],
        ['music', 'song.txt', null, 'unsupported_media_type'],
      ] as const
    ) {
      await failure(
        () =>
          f.service.put({ libraryId, path, contentLength, body: untouched() }),
        code,
      );
    }
    f.rows[0].available = false;
    await failure(() => f.put(), 'library_unavailable');
    f.rows[0].available = true;
    await Deno.chmod(f.root, 0o555);
    await failure(
      () =>
        f.service.put({
          libraryId: 'music',
          path: 'song.mp3',
          body: untouched(),
        }),
      'library_read_only',
    );
    assertEquals(reads, 0);
  } finally {
    await Deno.chmod(f.root, 0o755);
    await f.close();
  }
});

Deno.test('upload never follows symlinks in destination or staging folders', async () => {
  const f = await fixture();
  const outside = await Deno.makeTempDir();
  try {
    await Deno.writeFile(`${outside}/song.mp3`, bytes);
    await Deno.symlink(outside, `${f.root}/linked`);
    await failure(() => f.put('linked/song.mp3'), 'invalid_field');
    await Deno.symlink(`${outside}/song.mp3`, `${f.root}/song.mp3`);
    await failure(() => f.put('song.mp3'), 'invalid_field');
    await Deno.symlink(outside, `${f.root}/.melofon`);
    await failure(() => f.put('new.mp3'), 'library_unavailable');
    assertEquals(await Deno.readFile(`${outside}/song.mp3`), bytes);
    assertEquals([...Deno.readDirSync(outside)].map((entry) => entry.name), [
      'song.mp3',
    ]);
  } finally {
    await f.close();
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test('upload removes incomplete, oversize, digest-failed and stream-failed parts', async () => {
  const f = await fixture();
  try {
    for (
      const [data, contentLength, contentDigest, code] of [
        [bytes, String(bytes.length + 1), null, 'upload_incomplete'],
        [bytes, '1', null, 'upload_incomplete'],
        [new Uint8Array(), null, null, 'upload_incomplete'],
        [
          bytes,
          null,
          `sha-256=:${btoa('\0'.repeat(32))}:`,
          'upload_incomplete',
        ],
        [new Uint8Array(1024 * 1024 + 1), null, null, 'too_large'],
      ] as const
    ) {
      await failure(() =>
        f.service.put({
          libraryId: 'music',
          path: 'song.mp3',
          body: body(data),
          contentLength,
          contentDigest,
        }), code);
      assertEquals(await f.parts(), []);
      await assertRejects(
        () => Deno.stat(`${f.root}/song.mp3`),
        Deno.errors.NotFound,
      );
    }
    await failure(
      () => f.service.put({ libraryId: 'music', path: 'song.mp3', body: null }),
      'upload_incomplete',
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      pull(controller) {
        controller.error(new Error('disconnect'));
      },
    });
    await failure(
      () =>
        f.service.put({ libraryId: 'music', path: 'song.mp3', body: stream }),
      'upload_incomplete',
    );
    assertEquals(await f.parts(), []);
  } finally {
    await f.close();
  }
});

Deno.test('upload probes before publication and refuses media without audio', async () => {
  const f = await fixture({ audio: false });
  try {
    await failure(() => f.put(), 'unsupported_media_type');
    assertEquals(await f.parts(), []);
    await assertRejects(
      () => Deno.stat(`${f.root}/album`),
      Deno.errors.NotFound,
    );
    assertEquals(f.requests, []);
  } finally {
    await f.close();
  }
});

function heldBody() {
  const waiting = Promise.withResolvers<void>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    pull(value) {
      if (pulls++ === 0) value.enqueue(new Uint8Array(128 * 1024));
      else waiting.resolve();
    },
  }, { highWaterMark: 0 });
  return {
    stream,
    waiting: waiting.promise,
    finish() {
      controller.close();
    },
  };
}

Deno.test('upload streams to disk before EOF, enforces admission, cancels on shutdown and disconnect', async () => {
  for (const close of [false, true]) {
    const f = await fixture({ concurrent: 1 });
    try {
      const held = heldBody();
      const abort = new AbortController();
      const pending = f.service.put({
        libraryId: 'music',
        path: 'song.mp3',
        body: held.stream,
        signal: abort.signal,
      });
      const rejected = failure(() => pending, 'upload_incomplete');
      await held.waiting;
      const parts = await f.parts();
      assertEquals(parts.length, 1);
      assertEquals(
        (await Deno.stat(`${f.root}/.melofon/uploads/${parts[0]}`)).size,
        128 * 1024,
      );
      assertEquals(
        (await Deno.stat(`${f.root}/.melofon/uploads/${parts[0]}`)).mode! &
          0o777,
        0o600 & ~umask(),
      );
      await assertRejects(
        () => Deno.stat(`${f.root}/song.mp3`),
        Deno.errors.NotFound,
      );
      await failure(() => f.put('other.mp3'), 'too_many_uploads');
      if (close) await f.service.close();
      else abort.abort();
      await rejected;
      assertEquals(await f.parts(), []);
      if (close) await failure(() => f.put(), 'closed');
      else assertEquals((await f.put()).created, true);
    } finally {
      await f.close();
    }
  }
});

Deno.test('a client that falls silent gives its place back and leaves nothing', async () => {
  for (const exists of [false, true]) {
    const f = await fixture({ concurrent: 1 });
    try {
      if (exists) await f.put('album/song.mp3');
      const before = f.requests.length;
      const held = heldBody();
      const rejected = failure(() =>
        f.service.put({
          libraryId: 'music',
          path: 'album/song.mp3',
          body: held.stream,
        }), 'upload_incomplete');
      await held.waiting;
      await failure(() => f.put('other.mp3'), 'too_many_uploads');
      f.clock.expire();
      await rejected;
      assertEquals(await f.parts(), []);
      assertEquals(f.requests.length, before);
      assertEquals(
        [...Deno.readDirSync(f.root)].map((entry) => entry.name).sort(),
        exists ? ['.melofon', 'album'] : ['.melofon'],
      );
      if (exists) {
        assertEquals(await Deno.readFile(`${f.root}/album/song.mp3`), bytes);
      }
      const failed = f.logs.map(parseLogfmt).filter((line) =>
        line.event === 'library_upload_failed'
      ).at(-1);
      assertEquals([failed?.code, failed?.published], [
        'upload_incomplete',
        'false',
      ]);
      assertEquals((await f.put('other.mp3')).created, true);
      assertEquals(f.clock.lengths.every((ms) => ms === 600000), true);
    } finally {
      await f.close();
    }
  }
});

Deno.test('two uploads racing on one path have exactly one exclusive winner', async () => {
  const f = await fixture();
  try {
    const results = await Promise.all([f.put(), f.put()]);
    assertEquals(results.map((r) => r.created).sort(), [false, true]);
    const other = new Uint8Array([2, 3, 4]);
    const different = await Promise.allSettled([
      f.put('race.mp3'),
      f.put('race.mp3', other),
    ]);
    assertEquals(different.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = different.find((r) =>
      r.status === 'rejected'
    ) as PromiseRejectedResult;
    assertEquals(rejected.reason.code, 'file_exists');
    const won = await Deno.readFile(`${f.root}/race.mp3`);
    assert(sha(won) === sha(bytes) || sha(won) === sha(other));
    assertEquals(await f.parts(), []);
  } finally {
    await f.close();
  }
});

Deno.test('publication failures leave no partial destination and preserve existing bytes', async () => {
  const f = await fixture();
  const link = Deno.link;
  try {
    for (
      const [error, code] of [
        [
          Object.assign(new Error('disk full'), { code: 'ENOSPC' }),
          'storage_full',
        ],
        [new Deno.errors.NotSupported('no hard links'), 'library_unavailable'],
        [new Deno.errors.PermissionDenied(), 'library_unavailable'],
      ] as const
    ) {
      Deno.link = linkAtPublication(() => Promise.reject(error));
      await failure(() => f.put(), code);
      assertEquals(await f.parts(), []);
      await assertRejects(
        () => Deno.stat(`${f.root}/album/song.mp3`),
        Deno.errors.NotFound,
      );
    }
    Deno.link = link;
    await f.put();
    const before = await Deno.readFile(`${f.root}/album/song.mp3`);
    Deno.link = () => {
      throw new Error('Must not publish over an existing file');
    };
    await failure(
      () => f.put('album/song.mp3', new Uint8Array([42])),
      'file_exists',
    );
    assertEquals(await Deno.readFile(`${f.root}/album/song.mp3`), before);
  } finally {
    Deno.link = link;
    await f.close();
  }
});

Deno.test('upload verifies a correct digest and keeps exact Unicode filenames and root scan scope', async () => {
  const f = await fixture();
  try {
    const path = '\u00e9-e\u0301.mp3';
    const digest = createHash('sha256').update(bytes).digest('base64');
    const value = await f.service.put({
      libraryId: 'music',
      path,
      body: body(),
      contentLength: String(bytes.length),
      contentDigest: `sha-256=:${digest}:`,
    });
    assertEquals(value.file.path, path);
    assertEquals(await Deno.readFile(`${f.root}/${path}`), bytes);
    assertEquals(f.requests, [{
      mode: 'quick',
      folder: { libraryId: 'music', path: '' },
    }]);
  } finally {
    await f.close();
  }
});

Deno.test('link permission failures distinguish unsupported publication from an unwritable destination', async () => {
  const f = await fixture();
  const link = Deno.link;
  try {
    await Deno.mkdir(`${f.root}/album`);
    for (const code of ['EPERM', 'EACCES']) {
      Deno.link = linkAtPublication(() =>
        Promise.reject(Object.assign(new Error('no hard links'), { code }))
      );
      const error = await failure(() => f.put(), 'library_unavailable');
      assert(error.message.includes('exclusive upload publication'));
      assertEquals(await f.parts(), []);
    }
    for (const mode of [0o555, 0o222]) {
      Deno.link = linkAtPublication(async () => {
        await Deno.chmod(`${f.root}/album`, mode);
        throw new Deno.errors.PermissionDenied();
      });
      await failure(() => f.put(), 'library_read_only');
      assertEquals(await f.parts(), []);
      await Deno.chmod(`${f.root}/album`, 0o755);
      await assertRejects(
        () => Deno.stat(`${f.root}/album/song.mp3`),
        Deno.errors.NotFound,
      );
    }
  } finally {
    Deno.link = link;
    await Deno.chmod(`${f.root}/album`, 0o755);
    await f.close();
  }
});

Deno.test('upload syncs the published destination and newly created parent names before success', async () => {
  const f = await fixture();
  const open = Deno.open;
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const synced: string[] = [];
  try {
    Deno.open = async (path, options) => {
      const file = await open(path, options);
      if ((await file.stat()).isDirectory && String(path).startsWith(f.root)) {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          synced.push(String(path));
          entered.resolve();
          await released.promise;
          await sync();
        };
      }
      return file;
    };
    let returned = false;
    const pending = f.put('new/nested/song.mp3').then((result) => {
      returned = true;
      return result;
    });
    await entered.promise;
    assertEquals(returned, false);
    assertEquals(await Deno.readFile(`${f.root}/new/nested/song.mp3`), bytes);
    released.resolve();
    assertEquals((await pending).created, true);
    assertEquals(synced, [`${f.root}/new/nested`, `${f.root}/new`, f.root]);
  } finally {
    released.resolve();
    Deno.open = open;
    await f.close();
  }
});

Deno.test('filesystems refusing directory sync still return a published upload', async () => {
  const f = await fixture();
  const open = Deno.open;
  const synced: string[] = [];
  try {
    Deno.open = async (path, options) => {
      const file = await open(path, options);
      if ((await file.stat()).isDirectory && String(path).startsWith(f.root)) {
        file.sync = () => {
          synced.push(String(path));
          return Promise.reject(
            new Deno.errors.InvalidData('directory fsync refused'),
          );
        };
      }
      return file;
    };
    assertEquals((await f.put('new/nested/song.mp3')).created, true);
    assertEquals(synced, [`${f.root}/new/nested`, `${f.root}/new`, f.root]);
    assertEquals(await Deno.readFile(`${f.root}/new/nested/song.mp3`), bytes);
    assertEquals(await f.parts(), []);
  } finally {
    Deno.open = open;
    await f.close();
  }
});

Deno.test('close joins an admitted probe, cancels publication and removes the synced part', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const probing = await createLibraryUpload({
    ...f.settings,
    media: {
      async probe() {
        entered.resolve();
        await released.promise;
        return { hasAudio: true };
      },
    } as Parameters<typeof createLibraryUpload>[0]['media'],
  });
  try {
    const pending = probing.put({
      libraryId: 'music',
      path: 'song.mp3',
      body: body(),
    });
    const rejected = failure(() => pending, 'upload_incomplete');
    await entered.promise;
    let closed = false;
    const closing = probing.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    assertEquals(closed, false);
    released.resolve();
    await Promise.all([closing, rejected]);
    assertEquals(await f.parts(), []);
    await assertRejects(
      () => Deno.stat(`${f.root}/song.mp3`),
      Deno.errors.NotFound,
    );
  } finally {
    released.resolve();
    await probing.close();
    await f.close();
  }
});

Deno.test('startup and close collect only owned regular parts, never other files or symlinks', async () => {
  const f = await fixture();
  try {
    await f.service.close();
    const dir = `${f.root}/.melofon/uploads`;
    await Deno.mkdir(dir, { recursive: true });
    const owned = `${crypto.randomUUID()}.part`;
    await Deno.writeFile(`${dir}/${owned}`, bytes);
    await Deno.writeFile(`${dir}/other.part`, bytes);
    await Deno.mkdir(`${dir}/${crypto.randomUUID()}.part`);
    const target = `${f.root}/existing.mp3`;
    await Deno.writeFile(target, bytes);
    await Deno.symlink(target, `${dir}/${crypto.randomUUID()}.part`);
    const restarted = await createLibraryUpload(f.settings);
    try {
      await assertRejects(
        () => Deno.stat(`${dir}/${owned}`),
        Deno.errors.NotFound,
      );
      assertEquals((await f.parts()).length, 3);
      await Deno.writeFile(`${dir}/${owned}`, bytes);
    } finally {
      await restarted.close();
    }
    assertEquals((await f.parts()).length, 3);
    assertEquals(await Deno.readFile(target), bytes);
  } finally {
    await f.close();
  }
});

Deno.test('startup and close defer inaccessible stale parts and continue with other libraries', async () => {
  for (const mode of [0o555, 0o111]) {
    const f = await fixture();
    const other = await Deno.makeTempDir({ prefix: 'upload-other-' });
    const directory = `${f.root}/.melofon/uploads`;
    const otherDirectory = `${other}/.melofon/uploads`;
    const stale = `${crypto.randomUUID()}.part`;
    let restarted: Awaited<ReturnType<typeof createLibraryUpload>> | undefined;
    try {
      await f.service.close();
      await Deno.mkdir(directory, { recursive: true });
      await Deno.mkdir(otherDirectory, { recursive: true });
      await Deno.writeFile(`${directory}/${stale}`, bytes);
      await Deno.writeFile(`${otherDirectory}/${stale}`, bytes);
      f.rows.push({ id: 'other', name: 'Other', path: other, available: true });
      await Deno.chmod(directory, mode);
      restarted = await createLibraryUpload(f.settings);
      assertEquals(await Deno.readFile(`${directory}/${stale}`), bytes);
      await assertRejects(
        () => Deno.stat(`${otherDirectory}/${stale}`),
        Deno.errors.NotFound,
      );
      await Deno.writeFile(`${otherDirectory}/${stale}`, bytes);
      await restarted.close();
      assertEquals(await Deno.readFile(`${directory}/${stale}`), bytes);
      await assertRejects(
        () => Deno.stat(`${otherDirectory}/${stale}`),
        Deno.errors.NotFound,
      );
      const diagnostics = f.logs.map(parseLogfmt).filter((event) =>
        event.event === 'library_upload_cleanup_failed'
      );
      assert(
        diagnostics.some((event) =>
          event.phase === 'startup' && event.library === 'music'
        ),
      );
      assert(
        diagnostics.some((event) =>
          event.phase === 'close' && event.library === 'music'
        ),
      );
      await Deno.chmod(directory, 0o755);
      await restarted.close();
      assertEquals(await f.parts(), []);
    } finally {
      await Deno.chmod(directory, 0o755);
      await restarted?.close();
      await f.close();
      await Deno.remove(other, { recursive: true });
    }
  }
});

function readOnlyUploadBody(directory: string) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      await Deno.chmod(directory, 0o555);
      controller.enqueue(bytes);
      controller.close();
    },
  }, { highWaterMark: 0 });
}

Deno.test('startup does not hide unexpected cleanup failures', async () => {
  const f = await fixture();
  const readDir = Deno.readDir;
  const directory = `${f.root}/.melofon/uploads`;
  try {
    await Deno.mkdir(directory, { recursive: true });
    Deno.readDir = (path) => {
      if (String(path) === directory) {
        throw new Error('fixture cleanup failure');
      }
      return readDir(path);
    };
    await assertRejects(
      () => createLibraryUpload(f.settings),
      Error,
      'fixture cleanup failure',
    );
    assert(
      f.logs.map(parseLogfmt).some((event) =>
        event.event === 'library_upload_cleanup_failed' &&
        event.phase === 'startup'
      ),
    );
  } finally {
    Deno.readDir = readDir;
    await f.close();
  }
});

Deno.test('failed part cleanup preserves the original upload error and releases admission', async () => {
  const f = await fixture({ concurrent: 1 });
  const directory = `${f.root}/.melofon/uploads`;
  try {
    await failure(() =>
      f.service.put({
        libraryId: 'music',
        path: 'incomplete.mp3',
        body: readOnlyUploadBody(directory),
        contentDigest: `sha-256=:${btoa('\0'.repeat(32))}:`,
      }), 'upload_incomplete');
    assertEquals((await f.parts()).length, 1);
    assert(
      f.logs.map(parseLogfmt).some((event) =>
        event.event === 'library_upload_cleanup_failed' &&
        event.phase === 'upload' &&
        event.code === 'library_read_only'
      ),
    );
    await Deno.chmod(directory, 0o755);
    assertEquals((await f.put('next.mp3')).created, true);
    await f.service.close();
    assertEquals(await f.parts(), []);
  } finally {
    await Deno.chmod(directory, 0o755);
    await f.close();
  }
});

Deno.test('cleanup-only errors remain typed and never remove a published song', async () => {
  const f = await fixture();
  const directory = `${f.root}/.melofon/uploads`;
  try {
    await failure(() =>
      f.service.put({
        libraryId: 'music',
        path: 'published.mp3',
        body: readOnlyUploadBody(directory),
      }), 'library_read_only');
    assertEquals(await Deno.readFile(`${f.root}/published.mp3`), bytes);
    await Deno.chmod(directory, 0o755);
    assertEquals((await f.put('published.mp3')).created, false);
    await f.service.close();
    assertEquals(await f.parts(), []);
  } finally {
    await Deno.chmod(directory, 0o755);
    await f.close();
  }
});

Deno.test('turns run one at a time for a key, also after a failure', async () => {
  const take = createTurns();
  const first = Promise.withResolvers<void>();
  const order: string[] = [];
  const failed = assertRejects(() =>
    take('a', async () => {
      order.push('a1');
      await first.promise;
      order.push('a1 failed');
      throw new Error('first');
    })
  );
  const second = take('a', () => {
    order.push('a2');
    return Promise.resolve(2);
  });
  await take('b', () => Promise.resolve(order.push('b')));
  assertEquals(order, ['a1', 'b']);
  first.resolve();
  await failed;
  assertEquals(await second, 2);
  assertEquals(order, ['a1', 'b', 'a1 failed', 'a2']);
});

Deno.test('a signal ends the wait for a turn, and not what has begun', async () => {
  const take = createTurns();
  const held = Promise.withResolvers<void>(), abort = new AbortController();
  const begun = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = take('a', async () => {
    begun.resolve();
    await held.promise;
    order.push('first');
  }, abort.signal);
  const second = take('a', () => {
    order.push('never');
    return Promise.resolve();
  }, abort.signal);
  const third = take('a', () => Promise.resolve(order.push('third')));
  const reason = new Error('the end');
  await begun.promise;
  abort.abort(reason);
  assertEquals(await second.catch((error) => error), reason);
  assertEquals(order, []);
  held.resolve();
  await Promise.all([first, third]);
  assertEquals(order, ['first', 'third']);
});

Deno.test('startup and close survive a library root which became a symlink', async () => {
  const f = await fixture();
  const real = `${f.root}-moved`;
  let restarted: Awaited<ReturnType<typeof createLibraryUpload>> | undefined;
  try {
    await f.service.close();
    await Deno.rename(f.root, real);
    await Deno.symlink(real, f.root);
    restarted = await createLibraryUpload(f.settings);
    await failure(
      () =>
        restarted!.put({ libraryId: 'music', path: 'song.mp3', body: body() }),
      'library_unavailable',
    );
    await restarted.close();
    assertEquals([...Deno.readDirSync(real)], []);
  } finally {
    await restarted?.close().catch(() => {});
    await Deno.remove(f.root);
    await Deno.remove(real, { recursive: true });
  }
});

Deno.test('startup survives every storage error of one library', async () => {
  const f = await fixture();
  const readDir = Deno.readDir;
  const directory = `${f.root}/.melofon/uploads`;
  try {
    await Deno.mkdir(directory, { recursive: true });
    for (const code of ['ENOTCONN', 'EHOSTDOWN', 'ETIMEDOUT', 'ELOOP']) {
      Deno.readDir = (path) => {
        if (String(path) === directory) {
          throw Object.assign(new Error('storage failed'), { code });
        }
        return readDir(path);
      };
      await (await createLibraryUpload(f.settings)).close();
    }
  } finally {
    Deno.readDir = readDir;
    await f.close();
  }
});

Deno.test('storage without hard links is refused before the body is read', async () => {
  const f = await fixture();
  const link = Deno.link;
  let reads = 0;
  try {
    Deno.link = () => Promise.reject(new Deno.errors.NotSupported('no links'));
    const error = await failure(() =>
      f.service.put({
        libraryId: 'music',
        path: 'Album/song.mp3',
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            reads++;
            controller.enqueue(bytes);
            controller.close();
          },
        }, { highWaterMark: 0 }),
      }), 'library_unavailable');
    assert(error.message.includes('exclusive upload publication'));
    assertEquals(reads, 0);
    assertEquals(await f.parts(), []);
    assertEquals(
      [...Deno.readDirSync(f.root)].map((entry) => entry.name),
      ['.melofon'],
    );
  } finally {
    Deno.link = link;
    await f.close();
  }
});

Deno.test('a refused publication leaves no new folders and keeps the existing ones', async () => {
  const f = await fixture();
  const link = Deno.link;
  try {
    await Deno.mkdir(`${f.root}/Artist`);
    Deno.link = linkAtPublication(() =>
      Promise.reject(new Deno.errors.NotSupported('no links'))
    );
    await failure(
      () => f.put('Artist/Album/Disc 1/song.mp3'),
      'library_unavailable',
    );
    assertEquals([...Deno.readDirSync(`${f.root}/Artist`)], []);
    await failure(() => f.put('New/Album/song.mp3'), 'library_unavailable');
    assertEquals(
      [...Deno.readDirSync(f.root)].map((entry) => entry.name).sort(),
      ['.melofon', 'Artist'],
    );
  } finally {
    Deno.link = link;
    await f.close();
  }
});

Deno.test('a refused publication never removes a folder which another upload needs', async () => {
  const f = await fixture();
  const link = Deno.link;
  const linking = Promise.withResolvers<void>();
  const refuse = Promise.withResolvers<void>();
  try {
    Deno.link = async (source, target) => {
      if (String(target).endsWith('/refused.mp3')) {
        linking.resolve();
        await refuse.promise;
        throw new Deno.errors.NotSupported('no links');
      }
      await link(source, target);
    };
    const refused = failure(
      () => f.put('Album/refused.mp3'),
      'library_unavailable',
    );
    await linking.promise;
    const kept = f.put('Album/kept.mp3');
    refuse.resolve();
    const [, result] = await Promise.all([refused, kept]);
    assertEquals(result.created, true);
    assertEquals(await Deno.readFile(`${f.root}/Album/kept.mp3`), bytes);
  } finally {
    refuse.resolve();
    Deno.link = link;
    await f.close();
  }
});

Deno.test('a refused publication never removes a folder outside the library', async () => {
  const f = await fixture();
  const link = Deno.link;
  const other = await Deno.realPath(await Deno.makeTempDir());
  try {
    await Deno.mkdir(`${other}/Album`);
    Deno.link = linkAtPublication(async () => {
      await Deno.rename(f.root, `${f.root}-moved`);
      await Deno.symlink(other, f.root);
      throw new Deno.errors.NotSupported('no links');
    });
    await failure(() => f.put('Album/song.mp3'), 'library_unavailable');
    assertEquals([...Deno.readDirSync(other)].map((e) => e.name), ['Album']);
  } finally {
    Deno.link = link;
    await Deno.remove(f.root);
    await Deno.rename(`${f.root}-moved`, f.root);
    await f.close();
    await Deno.remove(other, { recursive: true });
  }
});

Deno.test('a published song is scanned even when a later step fails', async () => {
  const f = await fixture();
  const directory = `${f.root}/.melofon/uploads`;
  try {
    await failure(() =>
      f.service.put({
        libraryId: 'music',
        path: 'album/published.mp3',
        body: readOnlyUploadBody(directory),
      }), 'library_read_only');
    assertEquals(await Deno.readFile(`${f.root}/album/published.mp3`), bytes);
    assertEquals(f.requests, [{
      mode: 'quick',
      folder: { libraryId: 'music', path: 'album' },
    }]);
  } finally {
    await Deno.chmod(directory, 0o755);
    await f.close();
  }
});

Deno.test('a library moved or removed during an upload receives no file in its old folder', async () => {
  for (const change of ['moved', 'removed']) {
    const f = await fixture();
    const other = await Deno.realPath(await Deno.makeTempDir());
    try {
      const held = heldBody();
      const pending = failure(() =>
        f.service.put({
          libraryId: 'music',
          path: 'album/song.mp3',
          body: held.stream,
        }), change === 'moved' ? 'library_unavailable' : 'not_found');
      await held.waiting;
      const [row] = f.rows.splice(0);
      if (change === 'moved') f.rows.push({ ...row, path: other });
      held.finish();
      await pending;
      assertEquals(
        [...Deno.readDirSync(f.root)].map((entry) => entry.name),
        ['.melofon'],
      );
      assertEquals([...Deno.readDirSync(other)], []);
      assertEquals(await f.parts(), []);
    } finally {
      await f.close();
      await Deno.remove(other, { recursive: true });
    }
  }
});

Deno.test('a path too long for the filesystem is a path error', async () => {
  const f = await fixture();
  try {
    const error = await failure(
      () => f.put(`${`${'a'.repeat(200)}/`.repeat(25)}song.mp3`),
      'invalid_field',
    );
    assertEquals(error.field, 'path');
  } finally {
    await f.close();
  }
});

Deno.test('cancel keeps an upload that is already linked and refuses the next one', async () => {
  const f = await fixture();
  const linked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.settings.link = async (source, destination) => {
    await Deno.link(source, destination);
    // Not the trial link that is made before the body is received.
    if (destination !== `${f.root}/album/song.mp3`) return;
    linked.resolve();
    await release.promise;
  };
  const service = await createLibraryUpload(f.settings);
  const put = (path: string) =>
    service.put({ libraryId: 'music', path, body: body() });
  try {
    const upload = put('album/song.mp3');
    await linked.promise;
    service.cancel();
    await failure(() => put('album/other.mp3'), 'closed');
    release.resolve();
    assertEquals((await upload).created, true);
    await service.close();
    assertEquals(await Deno.readFile(`${f.root}/album/song.mp3`), bytes);
    assertEquals(await f.parts(), []);
    assertEquals(f.requests.length, 1, 'the linked song still asks for a scan');
  } finally {
    release.resolve();
    await service.close();
    await f.close();
  }
});

Deno.test('cancel aborts an upload that is still being received', async () => {
  const f = await fixture();
  const receiving = Promise.withResolvers<void>();
  try {
    const upload = failure(() =>
      f.service.put({
        libraryId: 'music',
        path: 'album/song.mp3',
        // Never ends by itself.
        body: new ReadableStream({
          start: (controller) => controller.enqueue(bytes),
          pull: () => {
            receiving.resolve();
            return new Promise(() => {});
          },
        }),
      }), 'upload_incomplete');
    await receiving.promise;
    f.service.cancel();
    await upload;
    assertEquals(await f.parts(), []);
    assertEquals(f.requests, []);
  } finally {
    await f.close();
  }
});

Deno.test('folders for an upload are made only while nobody else changes folders', async () => {
  const f = await fixture();
  const turns = createTurns();
  const held = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  let isHeld = false;
  const service = await createLibraryUpload({
    ...f.settings,
    turns: (root, work) => {
      if (isHeld) asked.resolve();
      return turns(root, work);
    },
  });
  try {
    let other: Promise<void> | undefined;
    const upload = service.put({
      libraryId: 'music',
      path: 'new folder/song.mp3',
      // It is read once the upload has been let in, before any folder is made.
      body: body().pipeThrough(
        new TransformStream({
          flush() {
            other = turns(f.root, () => held.promise);
            isHeld = true;
          },
        }),
      ),
    });
    // The other work sees no folder come up under its hands.
    await Promise.race([asked.promise, upload]);
    assert(!await Deno.lstat(`${f.root}/new folder`).catch(() => null));
    held.resolve();
    await other;
    assertEquals((await upload).created, true);
  } finally {
    held.resolve();
    await service.close();
    await f.close();
  }
});

Deno.test('an upload goes into no folder that its library is leaving, also while that is still being stored', async () => {
  const f = await fixture();
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'upload-leaves-' }),
  );
  const store = await openStore(`${dir}/db`);
  const holds = createHolds();
  try {
    const [from, to] = [`${dir}/from`, `${dir}/to`];
    for (const path of [from, to]) await Deno.mkdir(path);
    await store.openViews();
    const libraries = createLibraries(store);
    const { id } = await libraries.add('Music', from);
    let leaving: Promise<unknown> | undefined;
    const service = await createLibraryUpload({
      ...f.settings,
      libraries,
      media: {
        probe() {
          // All of it has arrived. Accepted now, and stuck on the disk.
          const free = holds.occupy(store);
          leaving = store.catalog.updateLibrary(id, { path: to });
          setTimeout(free, 50);
          return Promise.resolve({ hasAudio: true });
        },
      },
    });
    await failure(
      () => service.put({ libraryId: id, path: 'a/song.mp3', body: body() }),
      'library_unavailable',
    );
    await leaving;
    assertEquals(await Array.fromAsync(Deno.readDir(to)), []);
    await assertRejects(
      () => Deno.stat(`${from}/a/song.mp3`),
      Deno.errors.NotFound,
    );
    await service.close();
  } finally {
    holds.releaseAll();
    await store.close();
    await Deno.remove(dir, { recursive: true });
    await f.close();
  }
});

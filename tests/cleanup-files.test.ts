import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import {
  CleanupSessionError,
  cleanupStorageError,
  createCleanupFiles,
  validateCleanupChanges,
  validateCleanupMediaName,
} from '../src/cleanup-session.ts';
import {
  collectCleanupRequests,
  createCleanupRequest,
  openCleanupDirectory,
  removeCleanupRequest,
} from '../src/cleanup-staging.ts';
import { createReceivePart } from '../src/file-receive.ts';
import { createMedia } from '../src/media.ts';
import { createTagWriter, readTextTags, writeTags } from '../src/tags.ts';
import { appLogger, installLogger } from '../src/logging.ts';
import { openStore } from '../src/store/index.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { idleClock } from './helpers/idle-clock.ts';
import { captureLogs, parseLogfmt } from './helpers/logging.ts';
import { olderMp3 } from './helpers/text-tags.ts';
import {
  cleanupFixture,
  cleanupState,
  heldBody,
  namesBelow,
  songChanges,
} from './helpers/cleanup-files.ts';

function sha(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
async function refused(work: Promise<unknown>, code: string, reason?: string) {
  const error = await assertRejects(() => work, CleanupSessionError);
  assertEquals([error.code, error.reason], [code, reason]);
  return error;
}
async function bytesOf(body: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(body).arrayBuffer());
}
/** The writer has staged its private copy and waits there. */
function heldWriter() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    writeTags: createTagWriter({
      editCopy: async () => {
        entered.resolve();
        await release.promise;
      },
    }),
  };
}

Deno.test('cleanup changes: exact shapes, equal field sets and a real change', () => {
  const all = {
    title: ['A'],
    artists: ['A', 'A', ' B/C '],
    album: null,
    albumArtists: [''],
    genre: ['e\u0301'],
    trackNumber: ['4/12'],
  };
  const changes = { before: all, after: { ...all, album: ['New'] } };
  assertEquals(validateCleanupChanges(changes), changes);
  for (
    const [input, code, field] of [
      [null, 'invalid_field', 'Melofon-Cleanup'],
      [[], 'invalid_field', 'Melofon-Cleanup'],
      [{}, 'invalid_field', 'before'],
      [{ ...changes, reason: 'x' }, 'unknown_field', 'Melofon-Cleanup'],
      [{ before: {}, after: {} }, 'invalid_field', 'before'],
      [{ before: { title: ['A'] } }, 'invalid_field', 'after'],
      [{ before: { year: ['1'] }, after: {} }, 'unknown_field', 'before'],
      [
        { before: { title: ['A'] }, after: { album: ['A'] } },
        'invalid_field',
        'after',
      ],
      [
        { before: { title: ['A'] }, after: { title: ['B'], album: ['A'] } },
        'invalid_field',
        'after',
      ],
      [
        { before: { title: ['A'] }, after: { title: ['A'] } },
        'invalid_field',
        'after',
      ],
      [
        { before: { title: ['A'] }, after: { title: ['a\nb'] } },
        'invalid_field',
        'after.title',
      ],
      [
        { before: { title: ['A'] }, after: { title: ['x'.repeat(4097)] } },
        'too_large',
        'after.title',
      ],
      [
        { before: { title: 'A' }, after: { title: ['B'] } },
        'invalid_field',
        'before.title',
      ],
    ] as const
  ) {
    const error = assertThrows(
      () => validateCleanupChanges(input),
      CleanupSessionError,
    );
    assertEquals([error.code, error.field], [code, field]);
  }
});

Deno.test('cleanup media name: a safe filename with a supported extension', () => {
  assertEquals(validateCleanupMediaName('Song.FLAC'), 'Song.FLAC');
  for (
    const [name, code] of [
      [null, 'invalid_field'],
      ['', 'invalid_field'],
      ['../a.mp3', 'invalid_field'],
      ['song.txt', 'unsupported_media_type'],
      ['mp3', 'unsupported_media_type'],
    ] as const
  ) {
    const error = assertThrows(
      () => validateCleanupMediaName(name),
      CleanupSessionError,
    );
    assertEquals([error.code, error.field], [code, 'name']);
  }
});

Deno.test('cleanup storage errors: only recognized filesystem failures are storage failures', async () => {
  for (const code of ['ENOSPC', 'EDQUOT']) {
    assertEquals(cleanupStorageError({ code })?.code, 'storage_full');
  }
  for (const code of ['EACCES', 'EPERM', 'EROFS', 'EIO', 'ESTALE']) {
    assertEquals(cleanupStorageError({ code })?.code, 'cleanup_unavailable');
  }
  assertEquals(
    cleanupStorageError(new Deno.errors.PermissionDenied('/private'))?.message,
    'File cleanup is unavailable',
  );
  assertEquals(cleanupStorageError(new Error('No space left')), undefined);
  assertEquals(cleanupStorageError(null), undefined);
  const full = await open('/dev/full', 'w');
  try {
    const error = await assertRejects(() => full.write(new Uint8Array(1)));
    assertEquals(cleanupStorageError(error)?.code, 'storage_full');
  } finally {
    await full.close();
  }
});

Deno.test('cleanup files: declared limits', async () => {
  const f = await cleanupFixture();
  try {
    assertEquals(f.declarations.get('cleanup.maxMegabytes'), {
      type: 'integer',
      minimum: 1,
      default: 1024,
    });
    assertEquals(f.declarations.get('cleanup.maxConcurrent'), {
      type: 'integer',
      minimum: 1,
      default: 2,
    });
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: every refusal known beforehand leaves the body unread and the disk untouched', async () => {
  let free = 0n;
  const f = await cleanupFixture({
    availableBytes: () => Promise.resolve(free),
  });
  let reads = 0;
  const untouched = () =>
    new ReadableStream<Uint8Array>({
      pull() {
        reads++;
      },
    }, { highWaterMark: 0 });
  try {
    for (
      const [input, code, field] of [
        [{ name: 'a/b.mp3' }, 'invalid_field', 'name'],
        [{ name: 'song.txt' }, 'unsupported_media_type', 'name'],
        [{ changes: {} }, 'invalid_field', 'before'],
        [{ contentLength: 'x' }, 'invalid_field', 'Content-Length'],
        [{ contentDigest: 'x' }, 'invalid_field', 'Content-Digest'],
        [{ contentLength: '1048577' }, 'too_large', 'Content-Length'],
      ] as const
    ) {
      const error = await refused(
        f.send({ body: untouched(), ...input }),
        code,
      );
      assertEquals(error.field, field);
    }
    // Twice the file, or twice the largest allowed file when it is not known.
    free = 1999n;
    await refused(
      f.send({ body: untouched(), contentLength: '1000' }),
      'storage_full',
    );
    free = 2n * 1048576n - 1n;
    await refused(f.send({ body: untouched() }), 'storage_full');
    free += 1n;
    assertEquals(reads, 0);
    assertEquals(await f.left(), []);
    await (await f.send()).body.cancel();
    free = 2n * BigInt(f.song.length);
    await (await f.send({ contentLength: String(f.song.length) })).body
      .cancel();
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: a refused song leaves nothing behind and frees its place', async () => {
  const real = createMedia();
  let media: Pick<typeof real, 'probe' | 'fingerprint'> = real;
  let write: typeof writeTags = writeTags;
  let createPart = createReceivePart;
  const f = await cleanupFixture({
    concurrent: 1,
    media: {
      probe: (path) => media.probe(path),
      fingerprint: (path) => media.fingerprint(path),
    },
    writeTags: (...input) => write(...input),
    createPart: (directory) => createPart(directory),
  });
  const failing = (code: string, method: 'write' | 'sync') => {
    createPart = async (directory) => {
      const part = await createReceivePart(directory);
      Object.assign(part.file, {
        [method]: () =>
          Promise.reject(Object.assign(new Error('Private'), { code })),
      });
      return part;
    };
  };
  const throwing = (error: Error) => {
    write = () => Promise.reject(error);
  };
  const cases: [
    string,
    Parameters<typeof f.send>[0],
    string,
    string?,
    (() => void)?,
  ][] = [
    ['missing', { body: null }, 'upload_incomplete'],
    ['empty', { body: new Blob([]).stream() }, 'upload_incomplete'],
    [
      'truncated',
      {
        body: new Blob([f.song.subarray(1)]).stream(),
        contentLength: String(f.song.length),
      },
      'upload_incomplete',
    ],
    [
      'wrong digest',
      { contentDigest: `sha-256=:${btoa('\0'.repeat(32))}:` },
      'upload_incomplete',
    ],
    [
      'too large without a length',
      { body: new Blob([new Uint8Array(1048577)]).stream() },
      'too_large',
    ],
    [
      'not audio',
      { body: new Blob(['Private text']).stream() },
      'unsupported_media_type',
    ],
    [
      'other values in the file',
      { changes: { before: { title: ['Other'] }, after: { title: ['B'] } } },
      'cleanup_refused',
      'before_mismatch',
    ],
    [
      'no fingerprint',
      {},
      'cleanup_refused',
      'no_audio_fingerprint',
      () => {
        media = {
          ...real,
          fingerprint: () =>
            Promise.resolve({ fingerprint: null, pcmMd5: null }),
        };
      },
    ],
    [
      'failing fingerprint',
      {},
      'cleanup_refused',
      'no_audio_fingerprint',
      () => {
        media = {
          ...real,
          fingerprint: () => Promise.reject(new Error('Private')),
        };
      },
    ],
    [
      'damaged audio',
      {},
      'cleanup_refused',
      'writer_refused',
      () => {
        write = createTagWriter({
          editCopy: async (path) => {
            const bytes = await Deno.readFile(path);
            bytes.fill(0, bytes.length - 4000);
            await Deno.writeFile(path, bytes);
          },
        });
      },
    ],
    [
      'unexpected writer error',
      {},
      'cleanup_refused',
      'writer_refused',
      () => throwing(new Error('Private')),
    ],
    [
      'disk full while writing',
      {},
      'storage_full',
      undefined,
      () => throwing(Object.assign(new Error('Private'), { code: 'ENOSPC' })),
    ],
    [
      'disk full while receiving',
      {},
      'storage_full',
      undefined,
      () => failing('ENOSPC', 'write'),
    ],
    [
      'disk full while syncing',
      {},
      'storage_full',
      undefined,
      () => failing('EDQUOT', 'sync'),
    ],
    [
      'failing disk',
      {},
      'cleanup_unavailable',
      undefined,
      () => failing('EIO', 'write'),
    ],
  ];
  try {
    for (const [name, input, code, reason, arrange] of cases) {
      media = real;
      write = writeTags;
      createPart = createReceivePart;
      arrange?.();
      const error = await refused(f.send(input), code, reason);
      assert(!error.message.includes('Private'), name);
      assertEquals(await f.left(), [], name);
    }
    media = real;
    write = writeTags;
    createPart = createReceivePart;
    await (await f.send()).body.cancel();
    const lines = f.logs.lines.join('\n');
    assertStringIncludes(lines, 'code=cleanup_refused reason=before_mismatch');
    assert(!/Private|\.part|\.tags-/.test(lines), lines);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: a client that falls silent gives its place back and leaves nothing', async () => {
  const clock = idleClock();
  const f = await cleanupFixture({ concurrent: 1, deadline: clock.deadline });
  try {
    const held = heldBody(f.song.subarray(0, 1000));
    const silent = refused(f.send({ body: held.stream }), 'upload_incomplete');
    await held.reached;
    assertEquals((await f.left()).length, 2);
    await refused(f.send(), 'too_many_cleanup_files');
    clock.expire();
    await silent;
    assertEquals(await f.left(), []);
    assertEquals(clock.lengths, [600000]);
    await (await f.send()).body.cancel();
    const failed = f.logs.lines.map(parseLogfmt).filter((line) =>
      line.event === 'cleanup_file_failed'
    );
    assertEquals(failed.map((line) => line.code), ['upload_incomplete']);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: the file is gone from disk before its first byte is sent, its place only afterwards', async () => {
  const f = await cleanupFixture({ concurrent: 1 });
  try {
    const cleaned = await f.send({
      contentLength: String(f.song.length),
      contentDigest: `sha-256=:${
        createHash('sha256').update(f.song).digest('base64')
      }:`,
    });
    assertEquals(await f.left(), []);
    await refused(f.send(), 'too_many_cleanup_files');
    const bytes = await bytesOf(cleaned.body);
    assertEquals(cleaned.audioUnchanged, true);
    assertEquals(cleaned.sizeBytes, bytes.length);
    assertEquals(cleaned.sha256, sha(bytes));
    const path = `${f.dir}/returned.mp3`;
    await Deno.writeFile(path, bytes);
    assertEquals(await readTextTags(path), {
      title: ['Private title'],
      artists: ['Private artist'],
      album: ['Private album'],
      albumArtists: null,
      genre: null,
      trackNumber: null,
    });
    const original = `${f.dir}/original.mp3`;
    await Deno.writeFile(original, f.song);
    const media = createMedia();
    assertEquals(
      await media.fingerprint(path),
      await media.fingerprint(original),
    );
    await (await f.send()).body.cancel();
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: two unread responses hold both default places', async () => {
  const f = await cleanupFixture();
  let reads = 0;
  try {
    const held = [await f.send(), await f.send()];
    await refused(
      f.send({
        body: new ReadableStream({
          pull() {
            reads++;
          },
        }, { highWaterMark: 0 }),
      }),
      'too_many_cleanup_files',
    );
    assertEquals(reads, 0);
    await held[0].body.cancel();
    await (await f.send()).body.cancel();
    await held[1].body.cancel();
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: a client that stops reading gives its place back, a slow one does not lose it', async () => {
  const clock = idleClock();
  const f = await cleanupFixture({ concurrent: 1, deadline: clock.deadline });
  try {
    const unread = await f.send();
    await refused(f.send(), 'too_many_cleanup_files');
    // Thirty times the 600 seconds of the setting in this fixture.
    assertEquals(clock.lengths, [600000, 18000000]);
    clock.expire();
    await assertRejects(
      () => bytesOf(unread.body),
      DOMException,
      'stopped being read',
    );
    assertEquals(await f.left(), []);
    const failures = () =>
      f.logs.lines.map(parseLogfmt).filter((line) =>
        line.event === 'cleanup_file_failed' && line.code !==
          'too_many_cleanup_files'
      ).map((line) => line.code);
    assertEquals(failures(), ['upload_incomplete']);

    const slow = await f.send();
    let size = 0;
    for await (const piece of slow.body) {
      size += piece.length;
      await refused(f.send(), 'too_many_cleanup_files');
    }
    assertEquals(size, slow.sizeBytes);
    assertEquals(clock.running(), 0);
    await (await f.send()).body.cancel();
    assertEquals(failures(), ['upload_incomplete']);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: private folder and file modes, and exactly the accepted change for the writer', async () => {
  const seen: unknown[] = [];
  const f = await cleanupFixture({
    async writeTags(path, change, signal) {
      const [request, part] = path.split('/').slice(-2);
      assert(/^[a-f0-9-]{36}$/.test(request), request);
      assert(/^[a-f0-9-]{36}\.part$/.test(part), part);
      const mode = async (path: string) => (await Deno.stat(path)).mode! & 0o77;
      seen.push(
        await mode(`${f.dir}/cleanup`),
        await mode(`${f.dir}/cleanup/${request}`),
        await mode(path),
        change,
      );
      await writeTags(path, change, signal);
    },
  });
  try {
    await (await f.send()).body.cancel();
    assertEquals(seen, [0, 0, 0, {
      text: songChanges.after,
      expectedText: songChanges.before,
    }]);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: cancel ends a song that never arrives completely', async () => {
  const f = await cleanupFixture();
  const held = heldBody(f.song.subarray(0, 1000));
  try {
    const result = refused(f.send({ body: held.stream }), 'closed');
    await held.reached;
    f.service.cancel();
    await result;
    await refused(f.send(), 'closed');
    await f.service.close();
    assertEquals(await f.left(), []);
  } finally {
    await f.close();
  }
});

for (const ending of ['disconnect', 'shutdown'] as const) {
  const code = ending === 'shutdown' ? 'closed' : 'upload_incomplete';
  Deno.test(`cleanup files: ${ending} while receiving removes the file`, async () => {
    const f = await cleanupFixture();
    const client = new AbortController();
    const held = heldBody(f.song.subarray(0, 1000));
    try {
      const result = refused(
        f.send({ body: held.stream, signal: client.signal }),
        code,
      );
      await held.reached;
      assertEquals((await f.left()).length, 2);
      if (ending === 'shutdown') await f.service.close();
      else client.abort();
      await result;
      assertEquals(await f.left(), []);
    } finally {
      await f.close();
    }
  });

  Deno.test(`cleanup files: ${ending} while writing removes the file and the writer's copy`, async () => {
    const writer = heldWriter();
    const f = await cleanupFixture({
      writeTags: writer.writeTags,
      concurrent: 1,
    });
    const client = new AbortController();
    try {
      const result = refused(f.send({ signal: client.signal }), code);
      await writer.entered;
      const names = await f.left();
      assertEquals(names.length, 3);
      assert(names.some((name) => name.includes('/.tags-')), String(names));
      let closed = false;
      const closing = ending === 'shutdown'
        ? f.service.close().then(() => {
          closed = true;
        })
        : client.abort();
      await refused(
        f.send(),
        ending === 'shutdown' ? 'closed' : 'too_many_cleanup_files',
      );
      assertEquals(closed, false);
      writer.release();
      await result;
      await closing;
      assertEquals(await f.left(), []);
    } finally {
      writer.release();
      await f.close();
    }
  });

  Deno.test(`cleanup files: ${ending} while sending ends the response and frees its place`, async () => {
    const f = await cleanupFixture({ concurrent: 1 });
    const client = new AbortController();
    try {
      const cleaned = await f.send({ signal: client.signal });
      const reader = cleaned.body.getReader();
      assert(!(await reader.read()).done);
      if (ending === 'shutdown') await f.service.close();
      else client.abort();
      await assertRejects(async () => {
        while (!(await reader.read()).done);
      });
      assertEquals(await f.left(), []);
      if (ending === 'shutdown') await refused(f.send(), 'closed');
      else await (await f.send()).body.cancel();
    } finally {
      await f.close();
    }
  });
}

Deno.test('cleanup files: a client that is already gone starts nothing', async () => {
  const f = await cleanupFixture();
  try {
    await refused(f.send({ signal: AbortSignal.abort() }), 'upload_incomplete');
    assertEquals(await namesBelow(f.dir), []);
  } finally {
    await f.close();
  }
});

for (const stage of ['receiving', 'writing', 'sending']) {
  Deno.test(`cleanup files: a server killed while ${stage} leaves nothing after the next start`, async () => {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ prefix: 'cleanup-killed-' }),
    );
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        'run',
        '--frozen',
        '--cached-only',
        '--node-modules-dir=manual',
        '--allow-all',
        'tests/fixtures/cleanup-files-child.ts',
        dir,
        stage,
      ],
      stdout: 'inherit',
      stderr: 'inherit',
    }).spawn();
    try {
      const watcher = Deno.watchFs(dir, { recursive: false });
      try {
        const exists = () => [...Deno.readDirSync(dir)].map((e) => e.name);
        if (!exists().includes('ready')) {
          for await (const _event of watcher) {
            if (exists().includes('ready')) break;
          }
        }
      } finally {
        try {
          watcher.close();
        } catch { /* Leaving the loop already closed it. */ }
      }
      child.kill('SIGKILL');
      assertEquals((await child.status).signal, 'SIGKILL');
      const orphans = await namesBelow(`${dir}/cleanup`);
      assertEquals(
        orphans.length,
        stage === 'receiving' ? 2 : stage === 'writing' ? 3 : 0,
      );
      const f = await cleanupFixture({ dataDir: dir });
      assertEquals(await f.left(), []);
      await (await f.send()).body.cancel();
      await f.service.close();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

/** What a NAS or a desktop puts into any folder, and a link out of it. */
async function addForeign(folder: string, outside: string) {
  await Deno.mkdir(`${folder}/@eaDir`);
  await Deno.writeTextFile(`${folder}/@eaDir/song@SynoEAStream`, 'keep');
  await Deno.writeTextFile(`${folder}/.DS_Store`, 'keep');
  await Deno.symlink(outside, `${folder}/${crypto.randomUUID()}`);
  await Deno.symlink(
    `${outside}/keep.part`,
    `${folder}/${crypto.randomUUID()}.part`,
  );
}
async function foreignFixture() {
  const outside = await Deno.makeTempDir({ prefix: 'cleanup-outside-' });
  await Deno.writeTextFile(`${outside}/keep.part`, 'keep');
  return {
    outside,
    async untouched() {
      assertEquals(await namesBelow(outside), ['keep.part']);
      assertEquals(await Deno.readTextFile(`${outside}/keep.part`), 'keep');
    },
  };
}
function foreignEvents(f: Awaited<ReturnType<typeof cleanupFixture>>) {
  return f.logs.records().filter((record) =>
    record.event === 'cleanup_foreign_objects'
  ).map((record) => record.count);
}

Deno.test('cleanup files: startup removes its own files and leaves everything foreign alone', async () => {
  const { outside, untouched } = await foreignFixture();
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-start-' });
  try {
    const cleanup = await openCleanupDirectory(dir);
    const orphan = await createCleanupRequest(cleanup);
    const visited = await createCleanupRequest(cleanup);
    for (const request of [orphan, visited]) {
      await (await createReceivePart(request)).file.close();
      await Deno.makeTempFile({ dir: request, prefix: '.tags-' });
    }
    const before = await namesBelow(cleanup);
    await addForeign(cleanup, outside);
    await addForeign(visited, outside);
    const foreign = (await namesBelow(cleanup)).filter((name) =>
      !before.includes(name)
    );
    const request = visited.split('/').at(-1)!;

    const f = await cleanupFixture({ dataDir: dir });
    assertEquals(await f.left(), [...foreign, request].sort());
    // Four beside the requests, and the one request they keep in place.
    assertEquals(foreignEvents(f), ['5']);
    await (await f.send()).body.cancel();
    await (await f.send()).body.cancel();
    await f.service.close();
    assertEquals(foreignEvents(f), ['5'], 'logged once, at startup');
    assertEquals(await f.left(), [...foreign, request].sort());
    assert(!f.logs.lines.join('\n').includes('cleanup_file_storage_failed'));
    await untouched();
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test('cleanup files: foreign objects that appear during a request change nothing for it or later ones', async () => {
  const { outside, untouched } = await foreignFixture();
  const f = await cleanupFixture({
    async writeTags(path, change, signal) {
      const request = path.slice(0, path.lastIndexOf('/'));
      if (!(await namesBelow(`${f.dir}/cleanup`)).includes('.DS_Store')) {
        await addForeign(`${f.dir}/cleanup`, outside);
      }
      await addForeign(request, outside);
      await writeTags(path, change, signal);
    },
  });
  try {
    for (let round = 0; round < 2; round++) {
      const cleaned = await f.send();
      const bytes = await bytesOf(cleaned.body);
      assertEquals(cleaned.sha256, sha(bytes));
    }
    const names = await f.left();
    assertEquals(
      names.filter((name) => name.endsWith('@SynoEAStream')).length,
      3,
    );
    for (const name of names) {
      const { isFile } = await Deno.lstat(`${f.dir}/cleanup/${name}`);
      assert(!isFile || /(?:\.DS_Store|@SynoEAStream)$/.test(name), name);
    }
    assertEquals(foreignEvents(f), []);
    await untouched();
  } finally {
    await f.close();
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test('cleanup files: a cleanup folder that is itself a link is refused', async () => {
  const { outside, untouched } = await foreignFixture();
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-linked-' });
  try {
    await Deno.symlink(outside, `${dir}/cleanup`);
    const f = await cleanupFixture({ dataDir: dir });
    await refused(f.send(), 'cleanup_unavailable');
    await f.service.close();
    await untouched();
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test('cleanup files: a linked data folder works, and failing storage never keeps the server from starting', async () => {
  const root = await Deno.makeTempDir({ prefix: 'cleanup-storage-' });
  const start = (dataDir: string) => cleanupFixture({ dataDir });
  try {
    await Deno.mkdir(`${root}/moved`);
    await Deno.symlink(`${root}/moved`, `${root}/data`);
    const linked = await start(`${root}/data`);
    await (await linked.send()).body.cancel();
    assertEquals(await namesBelow(`${root}/moved`), ['cleanup']);
    await linked.service.close();

    await Deno.mkdir(`${root}/file`);
    await Deno.writeTextFile(`${root}/file/cleanup`, 'keep');
    await Deno.mkdir(`${root}/unreadable/cleanup`, { recursive: true });
    await Deno.chmod(`${root}/unreadable`, 0o000);
    await Deno.symlink(`${root}/missing`, `${root}/dangling`);
    for (const name of ['file', 'unreadable', 'dangling', 'missing']) {
      const f = await start(`${root}/${name}`);
      await refused(f.send(), 'cleanup_unavailable');
      await f.service.close();
    }
    assertEquals(await Deno.readTextFile(`${root}/file/cleanup`), 'keep');
  } finally {
    await Deno.chmod(`${root}/unreadable`, 0o700).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('cleanup staging: a private folder, exclusive requests and owned removal', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cleanup-staging-' });
  try {
    assertEquals(await collectCleanupRequests(dir), 0);
    assertEquals(await namesBelow(dir), [], 'nothing to collect yet');
    await Deno.mkdir(`${dir}/cleanup`);
    await Deno.chmod(`${dir}/cleanup`, 0o755);
    const cleanup = await openCleanupDirectory(dir);
    assertEquals((await Deno.stat(cleanup)).mode! & 0o777, 0o700);
    const first = await createCleanupRequest(cleanup);
    const second = await createCleanupRequest(cleanup);
    assert(first !== second);
    await (await createReceivePart(first)).file.close();
    assertEquals(await removeCleanupRequest(first), true);
    await assertRejects(() => Deno.stat(first), Deno.errors.NotFound);
    await Deno.mkdir(`${second}/kept`);
    await (await createReceivePart(second)).file.close();
    assertEquals(await removeCleanupRequest(second), false);
    assertEquals(await namesBelow(second), ['kept']);
    assertEquals(await collectCleanupRequests(dir), 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('cleanup files: failed removal is a refusal, stops new songs and is retried at close', async () => {
  let folder = '';
  let fail = false;
  const f = await cleanupFixture({
    async writeTags(path, change, signal) {
      folder = path.slice(0, path.lastIndexOf('/'));
      if (!fail) await writeTags(path, change, signal);
      await Deno.chmod(folder, 0o500);
      if (fail) throw new Error('Private');
    },
  });
  try {
    await refused(f.send(), 'cleanup_unavailable');
    assertEquals((await f.left()).length, 2);
    await refused(f.send(), 'cleanup_unavailable');
    await Deno.chmod(folder, 0o700);
    await f.service.close();
    assertEquals(await f.left(), []);

    fail = true;
    const again = await createCleanupFiles({
      dataDir: f.dir,
      state: cleanupState({}).state,
      media: createMedia(),
      writeTags: async (path) => {
        folder = path.slice(0, path.lastIndexOf('/'));
        await Deno.chmod(folder, 0o500);
        throw new Error('Private');
      },
      log: f.logs.log,
    });
    const send = () =>
      again.file({
        name: 'song.mp3',
        changes: songChanges,
        body: new Blob([f.song]).stream(),
      });
    // The song's own refusal is what the client needs to hear.
    await refused(send(), 'cleanup_refused', 'writer_refused');
    await refused(send(), 'cleanup_unavailable');
    await Deno.chmod(folder, 0o700);
    await again.close();
    assertEquals(await f.left(), []);
    assert(!f.logs.lines.join('\n').includes('Private'));
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files: a library around the data folder never sees a file being cleaned', async () => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'cleanup-library-' }),
  );
  const writer = heldWriter();
  const store = await openStore(`${root}/data`);
  const f = await cleanupFixture({
    dataDir: `${root}/data`,
    writeTags: writer.writeTags,
  });
  try {
    await Deno.writeFile(`${root}/library song.mp3`, f.song);
    await createLibraries(store).add('Around', root);
    const held = heldBody(f.song.subarray(0, 1000));
    const client = new AbortController();
    const receiving = refused(
      f.send({ body: held.stream, signal: client.signal }),
      'upload_incomplete',
    );
    await held.reached;
    const writing = refused(
      f.send({ signal: client.signal }),
      'upload_incomplete',
    );
    await writer.entered;
    const names = await f.left();
    assertEquals(names.filter((name) => name.endsWith('.part')).length, 2);
    assertEquals(names.filter((name) => name.includes('/.tags-')).length, 1);
    const counts = await scanLibrary(store);
    assertEquals([counts.files, counts.skipped], [1, 0]);
    assertEquals(
      (await store.catalog.scanFilesSnapshot()).map((file) => file.rel),
      ['library song.mp3'],
    );
    client.abort();
    writer.release();
    await Promise.all([receiving, writing]);
  } finally {
    writer.release();
    await f.service.close();
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('cleanup files: names inside a song stay out of FFmpeg diagnostics', async () => {
  const f = await cleanupFixture();
  const capture = captureLogs();
  const previous = appLogger();
  installLogger(capture.log);
  try {
    const path = `${f.dir}/older.mp3`;
    await olderMp3(path);
    const song = await Deno.readFile(path);
    const cleaned = await f.send({
      body: new Blob([song]).stream(),
      changes: {
        before: { title: ['Artist - Song'] },
        after: { title: ['Song'] },
      },
    });
    await cleaned.body.cancel();
    const diagnostics = () =>
      capture.records().filter((record) => record.event === 'dependency_ffmpeg')
        .map((record) => record.payload);
    // The same song outside cleanup is the control: FFmpeg does name its tag.
    await createMedia().probe(path);
    while (!diagnostics().some((payload) => payload.includes('Keep:custom'))) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const payloads = diagnostics();
    const named = payloads.findIndex((payload) =>
      payload.includes('Keep:custom')
    );
    const withheld = payloads.slice(0, named).filter((payload) =>
      payload.startsWith('Withheld')
    );
    assert(withheld.length > 0);
    assertEquals(
      payloads.filter((payload) => payload.includes('Keep:custom')).length,
      1,
      'only the control names the tag',
    );
  } finally {
    installLogger(previous);
    await f.close();
  }
});

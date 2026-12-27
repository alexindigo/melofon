import { assert, assertEquals, assertThrows } from '@std/assert';
import { HttpError } from '@pathfinder/pathfinder';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { parseFile } from 'music-metadata';
import { TagLib } from 'taglib-wasm';
import { contentDigest, decodeCleanupHeader } from '#melofon/cleanup.ts';
import { createCleanupFiles } from '../src/cleanup-session.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { appLogger, installLogger } from '../src/logging.ts';
import { createMedia } from '../src/media.ts';
import { startServer } from '../src/server.ts';
import {
  readTextTags,
  unchangedTagFacts,
  unchangedTagProperties,
  writeTags,
} from '../src/tags.ts';
import type { TextTags } from '../src/cleanup-rules.ts';
import type { CleanupSuggestionsResponse } from '../web/src/protocol/cleanup.ts';
import { apiFixture, error } from './helpers/api.ts';
import {
  namesBelow,
  songBytes,
  songChanges,
  wavBytes,
} from './helpers/cleanup-files.ts';
import { idleClock } from './helpers/idle-clock.ts';
import { captureLogs, parseLogfmt } from './helpers/logging.ts';
import { reservePorts } from './helpers/ports.ts';
import { textFixture } from './helpers/text-tags.ts';

const route = '/api/v1/cleanup/files';
function encoded(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
function digestOf(bytes: Uint8Array) {
  return `sha-256=:${createHash('sha256').update(bytes).digest('base64')}:`;
}
async function refusal(response: Response, status: number, body: unknown) {
  const { message, ...rest } = await response.json();
  assertEquals([response.status, rest], [status, body]);
  assertEquals(typeof message, 'string');
}

/** A client whose connection the test owns: only closing it is a disconnect
 * for a request whose body was not sent completely. */
async function rawSend(
  origin: string,
  path: string,
  headers: Record<string, string>,
  body: Uint8Array,
) {
  const { hostname, port, host } = new URL(origin);
  const connection = await Deno.connect({ hostname, port: Number(port) });
  const head = [
    `POST ${path} HTTP/1.1`,
    `Host: ${host}`,
    ...Object.entries({ Origin: origin, ...headers }).map(([name, value]) =>
      `${name}: ${value}`
    ),
    '',
    '',
  ].join('\r\n');
  for (const bytes of [new TextEncoder().encode(head), body]) {
    let at = 0;
    while (at < bytes.length) at += await connection.write(bytes.subarray(at));
  }
  return connection;
}

/** Repeated audio makes a response that no socket buffer holds. */
function largeSong(song: Uint8Array) {
  const audio = song.subarray(song.length - 20000);
  const large = new Uint8Array(song.length + 1600 * audio.length);
  large.set(song);
  for (let at = song.length; at < large.length; at += audio.length) {
    large.set(audio, at);
  }
  return large;
}

type Service = Awaited<ReturnType<typeof createCleanupFiles>>;
type FileInput = Parameters<Service['file']>[0];
async function fixture(
  options: {
    traceRequests?: boolean;
    writeTags?: typeof writeTags;
    availableBytes?: () => Promise<bigint>;
  } = {},
) {
  let service!: Service;
  let observe = (_input: FileInput) => {};
  const clock = idleClock();
  const settled: Promise<unknown>[] = [];
  const f = await apiFixture({
    traceRequests: options.traceRequests,
    async services(f) {
      service = await createCleanupFiles({
        dataDir: f.dir,
        state: f.state,
        media: createMedia(),
        writeTags: options.writeTags,
        availableBytes: options.availableBytes,
        deadline: clock.deadline,
      });
      return {
        cleanupFiles: {
          ...service,
          file(input: FileInput) {
            observe(input);
            const result = service.file(input);
            settled.push(result.catch(() => {}));
            return result;
          },
        },
        libraries: createLibraries(f.store, { dataDir: f.dir }),
        library: createLibrary(f.store),
      };
    },
  });
  await f.auth.users.create(f.admin.id, {
    username: 'reader',
    password: 'password-reader',
    role: 'user',
  });
  const admin = (await f.login('bearer')).credential;
  const reader = (await f.login('bearer', 'reader', 'password-reader'))
    .credential;
  function send(
    body: BodyInit | null,
    input: {
      name?: string;
      query?: string;
      changes?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ) {
    const query = input.query ??
      new URLSearchParams({ name: input.name ?? 'Private name.mp3' });
    return f.request(`${route}?${query}`, {
      method: 'POST',
      signal: input.signal,
      headers: {
        Authorization: `Bearer ${reader}`,
        Origin: f.origin,
        'Content-Type': 'application/octet-stream',
        'Melofon-Cleanup': encoded(input.changes ?? songChanges),
        ...input.headers,
      },
      body,
    });
  }
  return {
    ...f,
    service,
    clock,
    settled,
    admin,
    reader,
    send,
    left: () => namesBelow(`${f.dir}/cleanup`),
    observe(fn: (input: FileInput) => void) {
      observe = fn;
    },
    async close() {
      await service.close();
      await f.close();
    },
  };
}

Deno.test('cleanup header: canonical unpadded base64url JSON objects up to 16 KiB', () => {
  const object = { before: { title: ['\u00ff\u00fe?>'] }, after: {} };
  assertEquals(decodeCleanupHeader(encoded(object)), object);
  function sized(bytes: number) {
    return encoded({ a: 'x'.repeat(bytes - 8) });
  }
  assertEquals(Buffer.from(sized(16384), 'base64url').length, 16384);
  decodeCleanupHeader(sized(16384));
  const raw = (bytes: number[]) => Buffer.from(bytes).toString('base64url');
  for (
    const [value, status, code] of [
      [null, 400, 'invalid_field'],
      ['', 400, 'invalid_field'],
      ['A', 400, 'invalid_field'],
      [encoded({ a: 1 }) + '=', 400, 'invalid_field'],
      [`${encoded({})}, ${encoded({})}`, 400, 'invalid_field'],
      [
        Buffer.from('{"a":"?>?"}').toString('base64').replace(/=+$/, '') + '+',
        400,
        'invalid_field',
      ],
      // "{}" is e30; e31 differs only in bits that carry no data.
      ['e31', 400, 'invalid_field'],
      [raw([0x22, 0xff, 0x22]), 400, 'invalid_field'],
      [raw([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), 400, 'invalid_field'],
      [encoded({ a: 1 }).slice(0, -2), 400, 'invalid_field'],
      [encoded([]), 400, 'invalid_field'],
      [encoded(null), 400, 'invalid_field'],
      [encoded('text'), 400, 'invalid_field'],
      [sized(16385), 413, 'too_large'],
    ] as const
  ) {
    const failure = assertThrows(() => decodeCleanupHeader(value), HttpError);
    assertEquals(failure.status, status, String(value));
    const body = failure.body as { code: string; details: { field: string } };
    assertEquals([body.code, body.details.field], [code, 'Melofon-Cleanup']);
  }
  assertEquals(decodeCleanupHeader('e30'), {});
  const bytes = new TextEncoder().encode('song');
  assertEquals(
    contentDigest(createHash('sha256').update(bytes).digest('hex')),
    digestOf(bytes),
  );
});

for (
  const variant of [
    'mp3',
    'mp3-v23',
    'mp3-v1',
    'mp3-dual',
    'flac',
    'm4a',
    'ogg',
    'opus',
  ]
) {
  Deno.test(`cleanup files API: ${variant} comes back clean and identical to a library's own fix`, async () => {
    const f = await fixture();
    const dir = await Deno.makeTempDir({ prefix: 'api-cleanup-format-' });
    const extension = variant.split('-')[0];
    try {
      // This is far below the song's size: only JSON is limited by it.
      await f.state.set('melofon.jsonMaxBytes', '4096');
      const original = `${dir}/original.${extension}`;
      await textFixture(original, variant);
      const song = await Deno.readFile(original);
      const tags = await readTextTags(original);
      const asked = await f.json('/api/v1/cleanup/suggestions', 'POST', {
        songs: [{ ref: 'a', fileName: `Song.${extension}`, tags }],
      }, f.reader);
      assertEquals(asked.status, 200, await asked.clone().text());
      const { suggestions } = await asked.json() as CleanupSuggestionsResponse;
      const fixes = Object.entries(suggestions[0].fields);
      // Old ID3v1 text is already clean: the user edits it by hand instead.
      if (variant === 'mp3-v1') {
        assertEquals(fixes, []);
        fixes.push(['title', {
          before: tags.title,
          after: ['Edited title'],
          reason: 'title_cleanup',
        }]);
      }
      assert(fixes.length > 0);
      const pick = (side: 'before' | 'after') =>
        Object.fromEntries(
          fixes.map(([field, fix]) => [field, fix[side]]),
        ) as Partial<TextTags>;
      const [before, after] = [pick('before'), pick('after')];

      const response = await f.send(song, {
        name: `Song.${extension}`,
        changes: { before, after },
        headers: { 'Content-Digest': digestOf(song) },
      });
      assertEquals(response.status, 200, await response.clone().text());
      const cleaned = new Uint8Array(await response.arrayBuffer());
      for (
        const [name, value] of Object.entries({
          'content-type': 'application/octet-stream',
          'content-length': String(cleaned.length),
          'content-digest': digestOf(cleaned),
          'melofon-cleanup-audio-unchanged': 'true',
          'cache-control': 'private, no-store',
          'content-disposition': null,
          'content-encoding': null,
          'accept-ranges': null,
          'etag': null,
        })
      ) assertEquals(response.headers.get(name), value, name);

      const returned = `${dir}/returned.${extension}`;
      await Deno.writeFile(returned, cleaned);
      assertEquals(await readTextTags(returned), { ...tags, ...after });
      const media = createMedia();
      assertEquals(
        await media.fingerprint(returned),
        await media.fingerprint(original),
      );
      const [was, is] = [await parseFile(original), await parseFile(returned)];
      assertEquals(
        unchangedTagFacts(is, { text: after }),
        unchangedTagFacts(was, { text: after }),
      );
      if (variant !== 'mp3-v1') {
        assert(is.common.picture?.length, 'the cover is still there');
        assertEquals(is.common.picture, was.common.picture);
        assert(is.common.lyrics?.length, 'the lyrics are still there');
        assertEquals(is.common.lyrics, was.common.lyrics);
        const lib = await TagLib.initialize({ forceWasmType: 'wasi' });
        const others = async (path: string) => {
          using file = await lib.open(path);
          return Object.values(
            unchangedTagProperties(file.properties(), extension, is, {
              text: after,
            }),
          ).flat();
        };
        assertEquals(await others(returned), await others(original));
        assert((await others(returned)).includes('Keep comment'));
        // MP4 has no place for this one: the fixture never contains it.
        assertEquals(
          (await others(returned)).includes('Keep custom property'),
          variant !== 'm4a',
        );
      }
      const library = `${dir}/library.${extension}`;
      await Deno.writeFile(library, song);
      await writeTags(library, { text: after, expectedText: before });
      assertEquals(digestOf(await Deno.readFile(library)), digestOf(cleaned));
      assertEquals(await f.left(), []);
    } finally {
      await f.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('cleanup files API: WAV is refused like in a library, never returned damaged', async () => {
  const f = await fixture();
  const path = `${f.dir}/library.wav`;
  try {
    const changes = { before: { title: null }, after: { title: ['Song'] } };
    await refusal(
      await f.send(wavBytes(), { name: 'Song.wav', changes }),
      422,
      {
        code: 'cleanup_refused',
        details: { reason: 'writer_refused' },
      },
    );
    await Deno.writeFile(path, wavBytes());
    let kept = false;
    await writeTags(path, { text: changes.after }).catch(() => {
      kept = true;
    });
    assert(kept, 'a library song is refused by the same check');
    assertEquals(await f.left(), []);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files API: checks come in order and refusals are typed', async () => {
  let free = 1n << 40n;
  const f = await fixture({ availableBytes: () => Promise.resolve(free) });
  const song = await songBytes();
  let calls = 0;
  f.observe(() => {
    calls++;
  });
  try {
    await error(
      await f.request(`${route}?name=a.txt`, {
        method: 'POST',
        headers: { Origin: f.origin },
        body: song,
      }),
      401,
      'unauthenticated',
    );
    await error(
      await f.send(song, { headers: { Origin: 'http://elsewhere.test' } }),
      403,
      'origin',
    );
    const invalid = { 'Melofon-Cleanup': '!' };
    for (
      const [input, status, code, field] of [
        [{ query: 'other=1' }, 400, 'unknown_field', 'other'],
        [{ query: 'name=a.mp3&name=b.mp3' }, 400, 'invalid_field', 'name'],
        [{ query: '', headers: invalid }, 400, 'invalid_field', 'name'],
        [
          { query: 'name=%FF.mp3', headers: invalid },
          400,
          'invalid_field',
          'name',
        ],
        [{ name: 'a/b.mp3', headers: invalid }, 400, 'invalid_field', 'name'],
        [
          { name: 'a.txt', headers: invalid },
          415,
          'unsupported_media_type',
          'name',
        ],
        [
          { headers: { ...invalid, 'Content-Digest': 'x' } },
          400,
          'invalid_field',
          'Melofon-Cleanup',
        ],
      ] as const
    ) await error(await f.send(song, input), status, code, field);
    assertEquals(calls, 0, 'all of these are refused before the service');
    for (
      const [input, status, code, field] of [
        [
          { changes: { before: {}, after: {} } },
          400,
          'invalid_field',
          'before',
        ],
        [
          { changes: { ...songChanges, reason: 'a' } },
          400,
          'unknown_field',
          'Melofon-Cleanup',
        ],
        [
          { headers: { 'Content-Digest': 'x' } },
          400,
          'invalid_field',
          'Content-Digest',
        ],
        [
          { headers: { 'Content-Digest': digestOf(new Uint8Array(1)) } },
          400,
          'upload_incomplete',
          undefined,
        ],
      ] as const
    ) await error(await f.send(song, input), status, code, field);
    await error(await f.send(null), 400, 'upload_incomplete');
    await error(
      await f.send(new TextEncoder().encode('not audio')),
      415,
      'unsupported_media_type',
    );
    await refusal(
      await f.send(song, {
        changes: { before: { title: ['Other'] }, after: { title: ['B'] } },
      }),
      422,
      { code: 'cleanup_refused', details: { reason: 'before_mismatch' } },
    );
    free = 0n;
    await error(await f.send(song), 507, 'storage_full');
    free = 1n << 40n;
    await f.state.set('cleanup.maxMegabytes', '1');
    const large = new Uint8Array(1024 * 1024 + 1);
    await error(await f.send(large), 413, 'too_large', 'Content-Length');
    await error(await f.send(new Blob([large]).stream()), 413, 'too_large');

    // The largest header a client may send passes the server's own limits.
    const long = Array.from({ length: 3 }, () => 'x'.repeat(4000));
    const accepted = await f.send(song, {
      changes: { before: songChanges.before, after: { title: long } },
    });
    assertEquals(accepted.status, 200, await accepted.clone().text());
    await accepted.body!.cancel();

    await f.service.close();
    await error(await f.send(song), 503, 'closed');
    assertEquals(await f.left(), []);
  } finally {
    await f.close();
  }
});

Deno.test('cleanup files API: another user, the catalog, events and the log never learn of a song', async () => {
  const capture = captureLogs();
  const previous = appLogger();
  installLogger(capture.log);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture({
    traceRequests: true,
    writeTags: async (...input) => {
      entered.resolve();
      await release.promise;
      await writeTags(...input);
    },
  });
  try {
    const frames: string[] = [];
    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const socket = new WebSocket(
      `${f.origin.replace('http:', 'ws:')}/api/v1/events`,
      { headers: { Authorization: `Bearer ${f.admin}`, Origin: f.origin } },
    );
    socket.onmessage = ({ data }) => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'hello') {
        assert(frame.api.features.includes('cleanup-files'));
        ready.resolve();
      } else if (frame.type !== 'heartbeat') frames.push(String(data));
    };
    socket.onclose = () => closed.resolve();
    await ready.promise;
    const rows = async () => ({
      files: await f.store.catalog.scanFilesSnapshot(),
      libraries: await f.store.catalog.listLibraries(),
      proposals: await f.store.candidates.page({ offset: 0, limit: 10 }),
    });
    const before = await rows();
    const events = f.notifications.length;
    const song = await songBytes();
    const pending = f.send(song);
    void pending.catch(() => {});
    await entered.promise;
    // While the song is on disk, look for it as somebody else.
    for (
      const path of [
        '/api/v1/search?query=title',
        '/api/v1/songs',
        '/api/v1/albums',
        '/api/v1/artists',
        '/api/v1/admin/proposals',
      ]
    ) {
      const response = await f.get(path, f.admin);
      const text = await response.text();
      assertEquals(response.status, 200, `${path} ${text}`);
      assert(!/Private (?:title|artist|album|name)/.test(text), path);
    }
    release.resolve();
    const response = await pending;
    assertEquals(response.status, 200);
    await response.arrayBuffer();
    await refusal(
      await f.send(song, {
        name: 'Private refused.mp3',
        changes: { before: { title: ['Private x'] }, after: { title: ['y'] } },
      }),
      422,
      { code: 'cleanup_refused', details: { reason: 'before_mismatch' } },
    );
    assertEquals(await rows(), before);
    assertEquals(f.notifications.length, events);
    socket.close();
    await closed.promise;
    assertEquals(frames, []);
    const log = capture.lines.join('\n');
    assert(log.includes('/api/v1/cleanup/files'), 'requests were traced');
    assert(log.includes('event=cleanup_file_failed'));
    for (
      const secret of [
        'Private',
        encoded(songChanges),
        digestOf(song),
        '.part',
        '.tags-',
      ]
    ) assert(!log.includes(secret), secret);
  } finally {
    release.resolve();
    installLogger(previous);
    await f.close();
  }
});

Deno.test('cleanup files API: a client that disconnects leaves nothing and frees its place', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const f = await fixture({
    writeTags: async (...input) => {
      if (hold) {
        entered.resolve();
        await release.promise;
      }
      await writeTags(...input);
    },
  });
  const song = await songBytes();
  try {
    await f.state.set('cleanup.maxConcurrent', '1');
    const gone = Promise.withResolvers<void>();
    f.observe((input) => {
      f.observe(() => {});
      input.signal!.addEventListener('abort', () => gone.resolve(), {
        once: true,
      });
    });
    const receiving = await rawSend(f.origin, `${route}?name=a.mp3`, {
      Authorization: `Bearer ${f.reader}`,
      'Melofon-Cleanup': encoded(songChanges),
      'Content-Length': String(song.length),
    }, song.subarray(0, 1000));
    while ((await f.left()).length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await error(await f.send(song), 429, 'too_many_cleanup_files');
    receiving.close();
    await gone.promise;
    await Promise.all(f.settled);
    assertEquals(await f.left(), []);

    // A complete request: the server learns that its client has gone only when
    // it answers, with the song already cleaned.
    hold = true;
    const writing = new AbortController();
    const second = f.send(song, { signal: writing.signal })
      .catch(() => 'disconnected');
    await entered.promise;
    assertEquals((await f.left()).length, 2);
    writing.abort();
    assertEquals(await second, 'disconnected');
    hold = false;
    release.resolve();
    await Promise.all(f.settled);
    assertEquals(await f.left(), []);
    let next = await f.send(song);
    while (next.status === 429) {
      await next.body!.cancel();
      await new Promise((resolve) => setTimeout(resolve, 20));
      next = await f.send(song);
    }
    assertEquals(next.status, 200, await next.clone().text());
    await next.arrayBuffer();
  } finally {
    release.resolve();
    await f.close();
  }
});

Deno.test('cleanup files API: a silent client gets an answer and gives its place back', async () => {
  const f = await fixture();
  const song = await songBytes();
  let connection: Deno.TcpConn | undefined;
  try {
    await f.state.set('cleanup.maxConcurrent', '1');
    connection = await rawSend(f.origin, `${route}?name=a.mp3`, {
      Authorization: `Bearer ${f.reader}`,
      'Melofon-Cleanup': encoded(songChanges),
      'Content-Length': String(song.length),
    }, song.subarray(0, 1000));
    await f.clock.waits(2);
    await error(await f.send(song), 429, 'too_many_cleanup_files');
    f.clock.expire();
    const buffer = new Uint8Array(4096);
    let answer = '';
    // One read can return only a part; the JSON body ends the answer.
    while (!/\r\n\r\n.*\}/s.test(answer)) {
      const read = await connection.read(buffer);
      if (read === null) break;
      answer += new TextDecoder().decode(buffer.subarray(0, read));
    }
    assert(answer.startsWith('HTTP/1.1 400'), answer);
    assert(answer.includes('"code":"upload_incomplete"'), answer);
    assertEquals(await f.left(), []);
    const next = await f.send(song);
    assertEquals(next.status, 200);
    await next.arrayBuffer();
  } finally {
    connection?.close();
    await f.close();
  }
});

Deno.test('cleanup files API: a client that stops reading gives its place back and finds its answer cut short', async () => {
  const capture = captureLogs();
  const previous = appLogger();
  installLogger(capture.log);
  const f = await fixture();
  const song = await songBytes();
  const large = largeSong(song);
  let connection: Deno.TcpConn | undefined;
  try {
    await f.state.set('cleanup.maxConcurrent', '1');
    connection = await rawSend(f.origin, `${route}?name=a.mp3`, {
      Authorization: `Bearer ${f.reader}`,
      'Melofon-Cleanup': encoded(songChanges),
      'Content-Length': String(large.length),
    }, large);
    const buffer = new Uint8Array(1024);
    const status = new TextDecoder().decode(
      buffer.subarray(0, await connection.read(buffer) ?? 0),
    );
    assert(status.startsWith('HTTP/1.1 200'), status);
    // The system takes what fits into its buffers, then nothing more.
    for (let started = -1; started !== f.clock.started();) {
      started = f.clock.started();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assertEquals(f.clock.running(), 1);
    await error(await f.send(song), 429, 'too_many_cleanup_files');
    f.clock.expire();
    let next = await f.send(song);
    while (next.status === 429) {
      await next.body!.cancel();
      await new Promise((resolve) => setTimeout(resolve, 20));
      next = await f.send(song);
    }
    assertEquals(next.status, 200);
    await next.arrayBuffer();
    const log = capture.lines.map(parseLogfmt).filter((line) =>
      line.event === 'cleanup_file_failed' && line.code === 'upload_incomplete'
    );
    assertEquals(log.length, 1);
    // The client still has its connection, and reads what is left for it.
    let size = 0;
    const rest = new Uint8Array(64 * 1024);
    try {
      for (;;) {
        const read = await connection.read(rest);
        if (read === null) break;
        size += read;
      }
    } catch { /* Also a way to learn that the answer was cut short. */ }
    assert(size < large.length, `${size} of ${large.length}`);
    assertEquals(await f.left(), []);
  } finally {
    connection?.close();
    installLogger(previous);
    await f.close();
  }
});

Deno.test('cleanup files: the real server cleans a song and shuts down past a client that stopped reading', async () => {
  const root = await Deno.makeTempDir({ prefix: 'cleanup-server-' });
  // A data folder that was moved to another disk and linked from its old place.
  await Deno.mkdir(`${root}/moved`);
  const dir = `${root}/data`;
  await Deno.symlink(`${root}/moved`, dir);
  using reserved = reservePorts(3);
  const [port, own, ws] = reserved.ports;
  const origin = `http://melofon.home:${port}`;
  reserved.release();
  const server = await startServer({
    exit: () => {},
    env: {
      MELOFON_DATA: dir,
      MELOFON_SECRET: 'cleanup-server-secret',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: 'cleanup-server-password',
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
  });
  let connection: Deno.TcpConn | undefined;
  try {
    const login = await fetch(`${origin}/api/v1/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'cleanup-server-password',
        use: 'bearer',
      }),
    });
    const { key } = await login.json();
    const song = await songBytes();
    const headers = {
      Authorization: `Bearer ${key}`,
      Origin: origin,
      'Melofon-Cleanup': encoded(songChanges),
    };
    const response = await fetch(`${origin}${route}?name=a.mp3`, {
      method: 'POST',
      headers,
      body: song,
    });
    assertEquals(response.status, 200);
    const cleaned = new Uint8Array(await response.arrayBuffer());
    assertEquals(response.headers.get('content-digest'), digestOf(cleaned));

    const large = largeSong(song);
    connection = await rawSend(origin, `${route}?name=a.mp3`, {
      ...headers,
      'Content-Length': String(large.length),
    }, large);
    const buffer = new Uint8Array(1024);
    const read = await connection.read(buffer);
    const status = new TextDecoder().decode(buffer.subarray(0, read ?? 0));
    assert(status.startsWith('HTTP/1.1 200'), status.slice(0, 400));
    assertEquals(await namesBelow(`${dir}/cleanup`), []);
  } finally {
    await server.shutdown();
    connection?.close();
  }
  assertEquals(await namesBelow(`${dir}/cleanup`), []);
  await Deno.remove(root, { recursive: true });
});

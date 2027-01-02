// The original file goes out exactly as std's file server would send it.
import { assert, assertEquals } from '@std/assert';
import { serveFile as stdServeFile } from '@std/http/file-server';
import { requestedRange, serveFile } from '../src/stream.ts';

const SIZE = 6_000_000;
/** More than the network keeps between the server and its client. */
const LONG = 48_000_000;

async function both(
  test: (h: {
    path: string;
    bytes: Uint8Array;
    /** From std, then from Melofon. */
    ask(init?: RequestInit, name?: string): Promise<Response[]>;
  }) => Promise<void>,
  size = SIZE,
) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-original-' });
  const bytes = new Uint8Array(size).map((_, i) => (i * 7 + (i >> 9)) % 256);
  await Deno.writeFile(`${root}/song.flac`, bytes);
  await Deno.writeFile(`${root}/empty.mp3`, new Uint8Array());
  await Deno.mkdir(`${root}/folder`);
  const server = Deno.serve(
    {
      port: 0,
      hostname: '127.0.0.1',
      onListen() {},
      onError: () => new Response(null, { status: 500 }),
    },
    (request) => {
      const [, who, name] = new URL(request.url).pathname.split('/');
      const answer = who === 'std' ? stdServeFile : serveFile;
      return answer(request, `${root}/${name}`);
    },
  );
  const ask = (init?: RequestInit, name = 'song.flac') =>
    Promise.all(
      ['std', 'melofon'].map((who) =>
        fetch(`http://127.0.0.1:${server.addr.port}/${who}/${name}`, init)
      ),
    );
  try {
    await test({ path: `${root}/song.flac`, bytes, ask });
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
}
async function same(answers: Response[]) {
  const [std, melofon] = await Promise.all(
    answers.map(async (response) => ({
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(
        [...response.headers].filter(([name]) => name !== 'date'),
      ),
      bytes: await response.bytes(),
    })),
  );
  assertEquals(melofon.bytes.length, std.bytes.length);
  assert(melofon.bytes.every((byte, i) => byte === std.bytes[i]));
  assertEquals({ ...melofon, bytes: 0 }, { ...std, bytes: 0 });
  return std;
}

const ranges: Record<string, [string, number]> = {
  'the first bytes': ['bytes=0-99', 206],
  'one byte': ['bytes=0-0', 206],
  'the middle': ['bytes=1000000-4999999', 206],
  'an open end': ['bytes=5999000-', 206],
  'everything': ['bytes=0-', 206],
  'a suffix': ['bytes=-1000', 206],
  'a suffix longer than the file': ['bytes=-7000000', 206],
  'an empty suffix': ['bytes=-0', 416],
  'an end beyond the end': ['bytes=5999990-9999999', 206],
  'a start beyond the end': ['bytes=6000000-', 416],
  'a start after its end': ['bytes=20-10', 416],
  'several ranges': ['bytes=0-9,20-29', 200],
  'no numbers': ['bytes=-', 200],
  'words': ['bytes=a-b', 200],
  'another unit': ['items=0-9', 200],
  'capitals': ['Bytes=0-9', 200],
  'a longer word before': ['xbytes=0-9', 206],
  'spaces': ['bytes= 0-9', 200],
};
for (const [name, [range, status]] of Object.entries(ranges)) {
  Deno.test(`original file: ${name} (${range})`, async () => {
    await both(async ({ ask }) => {
      assertEquals(
        (await same(await ask({ headers: { range } }))).status,
        status,
      );
      await same(await ask({ headers: { range }, method: 'HEAD' }));
      await same(await ask({ headers: { range } }, 'empty.mp3'));
    });
  });
}

Deno.test('original file: whole, empty, gone, a folder, and other methods', async () => {
  await both(async ({ ask }) => {
    for (const name of ['song.flac', 'empty.mp3', 'gone.mp3', 'folder']) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        await same(await ask({ method }, name));
      }
    }
  });
});

Deno.test('original file: what the client has already', async () => {
  await both(async ({ ask }) => {
    const [{ headers, body }, other] = await ask();
    await Promise.all([body?.cancel(), other.body?.cancel()]);
    const etag = headers.get('etag')!, modified = headers.get('last-modified')!;
    const later = new Date(Date.parse(modified) + 1000).toUTCString();
    const before = new Date(Date.parse(modified) - 1000).toUTCString();
    const conditions: [Record<string, string>, number][] = [
      [{ 'if-none-match': etag }, 304],
      [{ 'if-none-match': `W/${etag.replace(/^W\//, '')}` }, 304],
      [{ 'if-none-match': `"x", ${etag}` }, 304],
      [{ 'if-none-match': '*' }, 304],
      [{ 'if-none-match': '"x"' }, 200],
      [{ 'if-modified-since': modified }, 304],
      [{ 'if-modified-since': later }, 304],
      [{ 'if-modified-since': before }, 200],
      [{ 'if-modified-since': 'yesterday' }, 200],
      [{ 'if-none-match': '"x"', 'if-modified-since': later }, 200],
      [{ 'if-none-match': etag, range: 'bytes=0-9' }, 304],
      [{ 'if-none-match': '"x"', range: 'bytes=0-9' }, 206],
      [{ 'if-range': etag, range: 'bytes=0-9' }, 206],
      [{ 'if-range': '"x"', range: 'bytes=0-9' }, 206],
    ];
    for (const [headers, status] of conditions) {
      assertEquals((await same(await ask({ headers }))).status, status);
      await same(await ask({ headers, method: 'HEAD' }));
    }
  });
});

for (const range of [undefined, 'bytes=1000-']) {
  Deno.test(`original file: it shrinks while it is sent${range ? ', in a range' : ''}`, async () => {
    await both(async ({ path, bytes, ask }) => {
      const answers = await ask(range ? { headers: { range } } : {});
      const readers = answers.map((answer) => answer.body!.getReader());
      const first = await Promise.all(readers.map((reader) => reader.read()));
      await Deno.truncate(path, 10);
      const ends = await Promise.all(readers.map(async (reader, i) => {
        const parts = [first[i].value!];
        const failed = await (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return false;
            parts.push(value);
          }
        })().catch(() => true);
        const got = new Uint8Array(await new Blob(parts).arrayBuffer());
        const from = range ? 1000 : 0;
        assert(got.length < LONG - from, 'the rest is gone');
        assert(got.every((byte, i) => byte === bytes[from + i]));
        return failed;
      }));
      assertEquals(ends, [true, true], 'both tell that something is missing');
    }, LONG);
  });
}

Deno.test('original file: a client which leaves closes it', async () => {
  await both(async ({ path, ask }) => {
    const open = () =>
      [...Deno.readDirSync('/proc/self/fd')].filter(({ name }) => {
        try {
          return Deno.readLinkSync(`/proc/self/fd/${name}`) === path;
        } catch {
          return false;
        }
      }).length;
    const gone = new AbortController();
    const answers = await ask({ signal: gone.signal });
    for (const { body } of answers) await body!.getReader().read();
    assert(open() >= 2, 'both are open');
    gone.abort();
    while (open()) await new Promise((resolve) => setTimeout(resolve, 5));
  }, LONG);
});

Deno.test('the requested range is the one of the header', () => {
  assertEquals(requestedRange('bytes=2-5', 10), { start: 2, end: 5 });
  assertEquals(requestedRange('bytes=2-', 10), { start: 2, end: 9 });
  assertEquals(requestedRange('bytes=-3', 10), { start: 7, end: 9 });
  assertEquals(requestedRange('bytes=-', 10), null);
});

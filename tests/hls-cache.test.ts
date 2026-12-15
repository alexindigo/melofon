import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHlsCache } from '../src/hls-cache.ts';

const facts = { width: 160, height: 90 };

async function segmentFixture() {
  const root = await Deno.makeTempDir({ prefix: 'hls-planned-' });
  const path = `${root}/source`;
  await Deno.writeTextFile(path, 'source');
  const writing = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const last = Promise.withResolvers<boolean>();
  const stopped = Promise.withResolvers<void>();
  let producers = 0;
  const cache = createHlsCache(
    async (_path, dir, _options, _settings, publish, signal) => {
      producers++;
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      await Deno.writeTextFile(`${dir}/seg0.ts.tmp`, 'partial');
      publish.plan(facts, [1, 0.5], 200_000);
      await publish.progress();
      writing.resolve();
      await first.promise;
      if (signal.aborted) return null;
      await Deno.writeTextFile(`${dir}/seg0.ts.tmp`, 'first segment');
      await Deno.rename(`${dir}/seg0.ts.tmp`, `${dir}/seg0.ts`);
      await Deno.writeTextFile(`${dir}/seg1.ts`, 'last segment');
      await publish.progress();
      closing.resolve();
      if (!await last.promise || signal.aborted) return null;
      await Deno.writeTextFile(
        `${dir}/index.m3u8`,
        '#EXTM3U\n#EXTINF:1,\nseg0.ts\n#EXTINF:0.5,\nseg1.ts\n#EXT-X-ENDLIST\n',
      );
      return facts;
    },
    () => Promise.resolve(facts),
  );
  return {
    open: () => cache.hls(path, `${root}/hls`),
    producers: () => producers,
    writing: writing.promise,
    first: first.resolve,
    closing: closing.promise,
    last: last.resolve,
    stopped: stopped.promise,
    closeCache: cache.close,
    async close() {
      first.resolve();
      last.resolve(false);
      await cache.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

Deno.test('HLS cold plans are shared and published before files; readers receive only finalized segments', async () => {
  const f = await segmentFixture();
  try {
    const [one, two] = await Promise.all([f.open(), f.open()]);
    assert(one && two);
    try {
      await f.writing;
      assertEquals(one.complete, false);
      assertEquals(one.bandwidth, 200_000);
      assertEquals(one.targetDuration, 1);
      assertEquals(one.segments, [{ duration: 1 }, { duration: 0.5 }]);
      assertEquals(two.segments, one.segments);
      assertEquals(f.producers(), 1);
      const disconnected = new AbortController();
      const aborted = assertRejects(
        () => one.segment(0, disconnected.signal),
        DOMException,
      );
      const pending = two.segment(0);
      let finalPublished = false;
      const final = two.segment(1).then((stream) => {
        finalPublished = true;
        return stream;
      });
      assertEquals(await one.segment(-1), null);
      assertEquals(await one.segment(2), null);
      assertEquals(await one.segment(0.5), null);
      disconnected.abort();
      await aborted;
      f.first();
      await f.closing;
      const stream = await pending;
      assert(stream);
      assertEquals(await new Response(stream).text(), 'first segment');
      assertEquals(finalPublished, false, 'last segment needs the end marker');
      f.last(true);
      const tail = await final;
      assert(tail);
      assertEquals(await new Response(tail).text(), 'last segment');
      const warm = await f.open();
      assert(warm?.complete);
      assertEquals(warm.segments, one.segments);
      assertEquals(warm.targetDuration, one.targetDuration);
      assertEquals(warm.bandwidth, Math.ceil('last segment'.length * 8 / 0.5));
      await warm.release();
    } finally {
      await one.release();
      await two.release();
    }
  } finally {
    await f.close();
  }
});

for (
  const outcome of ['producer failure', 'cache shutdown', 'timeout'] as const
) {
  Deno.test(`HLS pending segment wait is released on ${outcome}`, async () => {
    const f = await segmentFixture();
    const timeout = AbortSignal.timeout;
    const deadline = new AbortController();
    const waiting = Promise.withResolvers<void>();
    try {
      const view = await f.open();
      assert(view && !view.complete);
      try {
        AbortSignal.timeout = (milliseconds) => {
          assertEquals(milliseconds, 30_000);
          waiting.resolve();
          return deadline.signal;
        };
        const rejected = assertRejects(
          () => view.segment(1),
          outcome === 'producer failure' ? Error : DOMException,
          outcome === 'producer failure'
            ? 'Unable to prepare HLS segment'
            : undefined,
        );
        await waiting.promise;
        AbortSignal.timeout = timeout;
        if (outcome === 'producer failure') {
          f.first();
          f.last(false);
        } else if (outcome === 'cache shutdown') {
          const closed = f.closeCache();
          await f.stopped;
          await rejected;
          f.first();
          await closed;
        } else {
          deadline.abort(new DOMException('HLS wait expired', 'TimeoutError'));
        }
        await rejected;
      } finally {
        await view.release();
      }
    } finally {
      AbortSignal.timeout = timeout;
      await f.close();
    }
  });
}

Deno.test('HLS falls back to the completed manifest when no plan is available', async () => {
  const root = await Deno.makeTempDir({ prefix: 'hls-unplanned-' });
  const release = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const cache = createHlsCache(
    async (_path, dir, _options, _settings, publish) => {
      await Deno.writeTextFile(`${dir}/seg0.ts`, 'segment');
      await publish.progress();
      writing.resolve();
      await release.promise;
      await Deno.writeTextFile(
        `${dir}/index.m3u8`,
        '#EXTM3U\n#EXTINF:1.25,\nseg0.ts\n#EXT-X-ENDLIST\n',
      );
      return facts;
    },
    () => Promise.resolve(facts),
  );
  try {
    const path = `${root}/source`;
    await Deno.writeTextFile(path, 'source');
    let published = false;
    const pending = cache.hls(path, `${root}/hls`).then((view) => {
      published = true;
      return view;
    });
    await writing.promise;
    assertEquals(published, false);
    release.resolve();
    const view = await pending;
    assert(view?.complete);
    assertEquals(view.segments, [{ duration: 1.25 }]);
    assertEquals(view.targetDuration, 2);
    await view.release();
  } finally {
    release.resolve();
    await cache.close();
    await Deno.remove(root, { recursive: true });
  }
});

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
        '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nseg0.ts\n#EXTINF:0.65,\nseg1.ts\n#EXT-X-ENDLIST\n',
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
      assertEquals(warm.bandwidth, Math.ceil('last segment'.length * 8 / 0.65));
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
        '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.25,\nseg0.ts\n#EXT-X-ENDLIST\n',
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
    assertEquals(view.targetDuration, 1);
    await view.release();
  } finally {
    release.resolve();
    await cache.close();
    await Deno.remove(root, { recursive: true });
  }
});

async function completedOutput(
  dir: string,
  durations: number[],
  target: number,
) {
  const lines = ['#EXTM3U', `#EXT-X-TARGETDURATION:${target}`];
  for (const [index, duration] of durations.entries()) {
    const name = `seg${index}.ts`;
    await Deno.writeTextFile(`${dir}/${name}`, name);
    lines.push(`#EXTINF:${duration},`, name);
  }
  lines.push('#EXT-X-ENDLIST', '');
  await Deno.writeTextFile(`${dir}/index.m3u8`, lines.join('\n'));
  return facts;
}

for (
  const [reason, planned, actual, target] of [
    ['segment durations', [10, 10, 12], [11.4, 8.6, 12], 12],
    ['accumulated drift', [10, 10, 12], [10.35, 10.35, 11.65], 12],
    ['segment count', [16, 16], [10, 10, 12.2], 12],
    ['target duration', [10, 10, 12], [10, 10, 12], 13],
  ] as const
) {
  Deno.test(`HLS replaces a plan with mismatched ${reason} and reuses the muxed output`, async () => {
    const root = await Deno.makeTempDir({ prefix: 'hls-plan-mismatch-' });
    const path = `${root}/source`;
    const finishMux = Promise.withResolvers<void>();
    let producers = 0;
    function reopen() {
      return createHlsCache(
        async (_path, dir, _options, _settings, publish) => {
          producers++;
          publish.plan(facts, [...planned], 200_000);
          await finishMux.promise;
          return await completedOutput(dir, [...actual], target);
        },
        () => Promise.resolve(facts),
      );
    }
    let cache = reopen();
    try {
      await Deno.writeTextFile(path, 'source');
      const early = await cache.hls(path, `${root}/hls`);
      assert(early && !early.complete);
      const pending = early.segment(planned.length - 1).then(
        async (stream) => {
          await stream?.cancel();
          return null;
        },
        (error: unknown) => error,
      );
      finishMux.resolve();
      const invalidated = await pending;
      await early.release();
      assert(invalidated instanceof Error, 'the stale view cannot serve bytes');

      let layoutId: string | undefined;
      for (const restart of [false, true]) {
        if (restart) {
          await cache.close();
          cache = reopen();
        }
        const view = await cache.hls(path, `${root}/hls`);
        assert(view?.complete);
        try {
          assertEquals(view.segments, actual.map((duration) => ({ duration })));
          assertEquals(view.targetDuration, target);
          if (restart) assertEquals(view.layoutId, layoutId);
          layoutId = view.layoutId;
          if (reason !== 'target duration') {
            assert(early.layoutId !== layoutId);
            assertEquals(
              await view.segment(1, undefined, early.layoutId),
              null,
            );
          }
          const tail = await view.segment(
            actual.length - 1,
            undefined,
            layoutId,
          );
          assert(tail);
          assertEquals(
            await new Response(tail).text(),
            `seg${actual.length - 1}.ts`,
          );
          assertEquals(producers, 1);
        } finally {
          await view.release();
        }
      }
    } finally {
      finishMux.resolve();
      await cache.close();
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test('HLS restore rejects saved durations that disagree with the completed manifest', async () => {
  const root = await Deno.makeTempDir({ prefix: 'hls-plan-restore-' });
  const path = `${root}/source`;
  const actual = [11.4, 8.6, 12];
  let producers = 0;
  let savedFacts = '';
  function reopen() {
    return createHlsCache(
      (_path, dir) => {
        producers++;
        savedFacts = `${dir}/facts.json`;
        return completedOutput(dir, actual, 12);
      },
      () => Promise.resolve(facts),
    );
  }
  let cache = reopen();
  try {
    await Deno.writeTextFile(path, 'source');
    const original = await cache.hls(path, `${root}/hls`);
    assert(original?.complete);
    await original.release();
    await cache.close();
    const saved = JSON.parse(await Deno.readTextFile(savedFacts));
    await Deno.writeTextFile(
      savedFacts,
      JSON.stringify({ ...saved, durations: [10, 10, 12] }),
    );
    cache = reopen();
    const restored = await cache.hls(path, `${root}/hls`);
    assert(restored?.complete);
    try {
      assertEquals(restored.segments, actual.map((duration) => ({ duration })));
      assertEquals(producers, 1, 'no re-encode of valid persisted media');
      assertEquals(
        JSON.parse(await Deno.readTextFile(savedFacts)).durations,
        actual,
      );
    } finally {
      await restored.release();
    }
  } finally {
    await cache.close();
    await Deno.remove(root, { recursive: true });
  }
});

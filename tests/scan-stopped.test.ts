import { assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import type { Log } from '../src/logging.ts';
import { createMedia, type Media } from '../src/media.ts';
import { createScan } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { eventually } from './helpers/lookup.ts';
import { tagged } from './helpers/tagged.ts';

/** The scan of one song, with every event that it logs. */
async function scanned(
  run: (
    scan: ReturnType<typeof createScan>,
    store: Store,
    logged: string[],
    media: Media,
  ) => Promise<void>,
) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'scan-stopped-' }),
  );
  const store = await openStore(`${dir}/data`);
  const media = createMedia();
  const logged: string[] = [];
  const log: Log = { event: (id) => void logged.push(id) };
  const scan = createScan(store, media, { log });
  try {
    await Deno.mkdir(`${dir}/music`);
    await tagged(`${dir}/music/1.mp3`, { TIT2: 'Song' });
    await createLibraries(store).add('Music', `${dir}/music`);
    await run(scan, store, logged, media);
  } finally {
    await scan.close();
    await media.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}

for (const way of ['request', 'start'] as const) {
  Deno.test(`a scan which the shutdown ends is no failure: ${way}`, () =>
    scanned(async (scan, store, logged) => {
      const entered = Promise.withResolvers<void>();
      const closing = Promise.withResolvers<void>();
      const { openLocal } = store.candidates;
      store.candidates.openLocal = async (...args) => {
        entered.resolve();
        await closing.promise;
        return await openLocal(...args);
      };
      const asked = way === 'request'
        ? scan.request({ mode: 'full' })
        : scan.start();
      await entered.promise;
      const closed = scan.close();
      closing.resolve();
      await Promise.all([asked, closed]);
      assertEquals(logged, []);
    }));

  Deno.test(`a scan which breaks while the shutdown ends it is a failure: ${way}`, () =>
    scanned(async (scan, store, logged) => {
      const entered = Promise.withResolvers<void>();
      const broken = Promise.withResolvers<never>();
      store.candidates.openLocal = () => {
        entered.resolve();
        return broken.promise;
      };
      const asked = way === 'request'
        ? scan.request({ mode: 'full' })
        : scan.start();
      await entered.promise;
      const closed = scan.close();
      broken.reject(new Error('broken'));
      await Promise.all([asked, closed]);
      assertEquals(logged, ['scan_failed']);
    }));

  Deno.test(`a scan is no failure when the shutdown closes its media first: ${way}`, () =>
    scanned(async (scan, _store, logged, media) => {
      const entered = Promise.withResolvers<void>();
      const closing = Promise.withResolvers<never>();
      media.describeAudio = () => {
        entered.resolve();
        return closing.promise;
      };
      const asked = way === 'request'
        ? scan.request({ mode: 'full' })
        : scan.start();
      await entered.promise;
      const closed = scan.close();
      closing.reject(new Error('Media is closed'));
      await Promise.all([asked, closed]);
      assertEquals(logged, []);
    }));

  Deno.test(`a scan which breaks is logged as a failure: ${way}`, () =>
    scanned(async (scan, store, logged) => {
      store.candidates.openLocal = () => Promise.reject(new Error('broken'));
      if (way === 'request') {
        await scan.request({ mode: 'full' });
        await eventually(async () =>
          logged.length > 0 && !(await scan.status()).scanning
        );
      } else await scan.start();
      assertEquals(logged, ['scan_failed']);
      assertEquals((await scan.status()).lastError, 'broken');
    }));
}

import { assert, assertEquals, assertRejects } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createListens } from '../src/listens.ts';
import { createScan, scanLibrary, type ScanService } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { apiFixture } from './helpers/api.ts';
import { tagged } from './helpers/tagged.ts';

for (const failure of ['publication', 'after publication'] as const) {
  Deno.test(`catalog timestamp follows committed publication: failure ${failure}`, async () => {
    let scan!: ScanService;
    const f = await apiFixture({
      allLayers: true,
      services(f) {
        scan = createScan(f.store, undefined, {
          state: f.state,
          notify: f.notify,
          last: { files: 0, startedMs: 1, endedMs: 2 },
        });
        return Promise.resolve({
          scan,
          library: createLibrary(f.store),
          listens: createListens(f.store),
        });
      },
    });
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const { replaceCatalog, dedicatedArtistFolders } = f.store.catalog;
    try {
      const music = `${f.dir}/music`;
      await Deno.mkdir(music);
      await tagged(`${music}/one.mp3`, {
        TIT2: 'One',
        TPE1: 'Artist',
        TALB: 'Album',
      });
      await createLibraries(f.store).add('Music', music);
      if (failure === 'publication') {
        f.store.catalog.replaceCatalog = (batch, signal) =>
          replaceCatalog({
            ...batch,
            // Fail in the real publication transaction, not in an earlier stub.
            files: [...batch.files, batch.files[0]],
          }, signal);
      } else {
        f.store.catalog.dedicatedArtistFolders = async () => {
          entered.resolve();
          await released.promise;
          throw new Error('artist acquisition failed after publication');
        };
      }
      let catalogued = false;
      const releaseCatalog = scan.onCatalogued(() => {
        catalogued = true;
      });
      const rejected = assertRejects(() => scan.run());
      if (failure === 'after publication') {
        await entered.promise;
        const persisted = await f.store.scan.last();
        assert(persisted);
        assertEquals(
          (await scan.status()).catalogScanStartedMs,
          persisted.startedMs,
          'the running service must advertise the committed catalog immediately',
        );
        const params = new URLSearchParams({
          u: 'admin',
          p: 'password-admin',
          c: 'start-review',
          v: '1.16.1',
          f: 'json',
          ifModifiedSince: '1',
        });
        const response = await f.request(`/rest/getIndexes?${params}`);
        const body = (await response.json())['subsonic-response'];
        assertEquals(body.status, 'ok', JSON.stringify(body));
        assertEquals(body.indexes.lastModified, persisted.startedMs);
        assert(
          body.indexes.index.length > 0,
          'the conditional consumer gets the new index',
        );
        released.resolve();
      }
      await rejected;
      releaseCatalog();
      assertEquals(
        catalogued,
        failure === 'after publication',
        'saved songs are looked up as soon as the catalog holds the scan',
      );
      const persisted = await f.store.scan.last();
      assertEquals(
        (await scan.status()).catalogScanStartedMs,
        persisted?.startedMs ?? 1,
        'failure cannot undo publication or advance a rolled-back timestamp',
      );
      if (failure === 'publication') {
        assertEquals(persisted, null);
        assertEquals((await f.store.catalog.scanFilesSnapshot()).length, 0);
      } else {
        assertEquals((await f.store.catalog.scanFilesSnapshot()).length, 1);
      }
    } finally {
      released.resolve();
      await scan.close();
      Object.assign(f.store.catalog, {
        replaceCatalog,
        dedicatedArtistFolders,
      });
      await f.close();
    }
  });
}

Deno.test('last scan totals and restored status exclude removed libraries', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'start-review-scan-' });
  const store = await openStore(`${dir}/data`);
  try {
    const libraries = createLibraries(store);
    for (const name of ['A', 'B']) await Deno.mkdir(`${dir}/${name}`);
    const a = await libraries.add('A', `${dir}/A`);
    const b = await libraries.add('B', `${dir}/B`);
    for (const path of ['A/one.mp3', 'A/two.mp3', 'B/three.mp3']) {
      await tagged(`${dir}/${path}`, {
        TIT2: path,
        TPE1: 'Artist',
        TALB: 'Album',
      });
    }
    await scanLibrary(store);
    assertEquals((await store.scan.last())?.files, 3);
    await libraries.remove(a.id);
    assertEquals(
      (await store.scan.last())?.files,
      1,
      'removal alone excludes A',
    );
    await scanLibrary(store, undefined, undefined, undefined, {
      selection: { libraries: [b.id] },
    });
    const last = await store.scan.last();
    assertEquals(last?.files, 1, 'a later scoped scan cannot bring A back');
    const scan = createScan(store, undefined, { last });
    try {
      assertEquals((await scan.status()).count, 1);
    } finally {
      await scan.close();
    }
    await libraries.remove(b.id);
    assertEquals(
      await store.scan.last(),
      null,
      'no current libraries means no last scan',
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** Scans as 0.5.9 does, in a database which a newer release has used. */
import { scanLibrary } from '../../src/scan.ts';
import { createCatalogStore } from '../../src/store/catalog.ts';
import { engineForTesting, registerStore } from '../../src/store/engine.ts';
import type { Store } from '../../src/store/index.ts';

/** It writes the catalog and its revision. It knows neither who else follows
 * the catalog, nor the count of recorded writes, nor picture files. */
export function scanWithRelease(store: Store) {
  const engine = engineForTesting(store);
  const released: typeof engine = {
    ...engine,
    exclusive: (work) =>
      engine.exclusive((q) =>
        work({
          ...q,
          async run(sql) {
            if (/^\s*(INSERT INTO|DELETE FROM) catalog_pictures/.test(sql)) {
              return;
            }
            await q.run(
              sql.startsWith('UPDATE catalog_revision')
                ? 'UPDATE catalog_revision SET revision = revision + 1 WHERE id = 1'
                : sql,
            );
          },
        })
      ),
  };
  const old = { ...store, catalog: createCatalogStore(released) };
  registerStore(old, released);
  return scanLibrary(old, undefined, undefined, undefined, { mode: 'quick' });
}

// Publishes a large catalog and dies by SIGKILL at the given moment.
import { openStore } from '../../src/store/index.ts';
import { engineForTesting } from '../../src/store/engine.ts';
import { catalogOf } from '../helpers/catalog-of.ts';

const [dir, moment] = Deno.args;

async function die() {
  Deno.kill(Deno.pid, 'SIGKILL');
  await new Promise(() => {});
}

const store = await openStore(dir);
const engine = engineForTesting(store);
const exclusive = engine.exclusive;
engine.exclusive = async (work) => {
  const result = await exclusive((q) =>
    work({
      ...q,
      async run(sql) {
        if (sql === 'COMMIT' && moment === 'before the commit') await die();
        await q.run(sql);
      },
    })
  );
  if (moment === 'between two parts') await die();
  return result;
};
await store.catalog.replaceCatalog(catalogOf(4500, 2, 'new'));
if (moment === 'after the commit') await die();
throw new Error('Still alive');

// Saves an accepted album cover and is killed at one step, as by a power cut.
import { parseFile } from 'music-metadata';
import { openStore } from '../../src/store/index.ts';
import { writeTags } from '../../src/tags.ts';
import { createUnify } from '../../src/unify.ts';

const [database, step, title] = Deno.args;
async function kill() {
  Deno.kill(Deno.pid, 'SIGKILL');
  await new Promise(() => {});
}
const store = await openStore(database);
if (step === 'folder') {
  const record = store.saves.recordCover;
  store.saves.recordCover = async (...args) => {
    await record(...args);
    await kill();
  };
}
const job = (await store.lookups.claimNext('core.unify'))!;
await createUnify(store, {
  async writeTags(path, change, signal) {
    const here = (await parseFile(path)).common.title === title;
    if (here && step === 'before') {
      // The writer has made its own copy when it is killed.
      await Deno.copyFile(path, `${path}.killed`);
      await kill();
    }
    await writeTags(path, change, signal);
    if (here && step === 'after') await kill();
  },
})(job, new AbortController().signal);
throw new Error('Still alive');

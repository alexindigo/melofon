// Moves an album, or brings it back, and is killed after one step, as by a power
// cut. Without a kill it prints how many steps there are.
import { openStore } from '../../src/store/index.ts';
import { engineFor } from '../helpers/relocation-library.ts';

const [dir, at, taken] = Deno.args;
const store = await openStore(`${dir}/db`);
let steps = 0;
const engine = engineFor(store, {
  async step(step) {
    // Another program takes a name in the middle, so that all files go back.
    if (step === 'begun' && taken) {
      await Deno.mkdir(`${dir}/music/Mira/Tide (2011)`, { recursive: true });
      await Deno.writeTextFile(`${dir}/music/${taken}`, 'other');
    }
    if (++steps === Number(at)) {
      Deno.kill(Deno.pid, 'SIGKILL');
      await new Promise(() => {});
    }
  },
});
await engine.move('plan');
await store.close();
console.log(`steps ${steps}`);

import { startWhileReturningWithheld } from '../withheld-restore.test.ts';

Deno.env.set('TMPDIR', Deno.args[0]);
await startWhileReturningWithheld(() => {
  throw new Error('Injected pending speaker assertion');
});

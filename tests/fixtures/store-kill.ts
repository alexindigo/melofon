// Opens a store and dies by SIGKILL: `write` after its first committed write,
// `during` while the first statement containing the given text is running.
// `hold` keeps the store open, after one write, until the parent kills it.
import { DuckDBConnection } from '@duckdb/node-api';
import { openStore } from '../../src/store/index.ts';

const [dir, moment, text] = Deno.args;

async function die() {
  Deno.kill(Deno.pid, 'SIGKILL');
  await new Promise(() => {});
}

if (moment === 'during') {
  const run = DuckDBConnection.prototype.run;
  DuckDBConnection.prototype.run = async function (sql, ...rest) {
    const running = run.call(this, sql, ...rest);
    if (sql.includes(text)) await die();
    return await running;
  };
}
const store = await openStore(dir);
if (moment === 'write' || moment === 'hold') {
  await store.players.create('Kitchen');
  if (moment === 'write') await die();
  await Deno.stdout.write(new TextEncoder().encode('open'));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
throw new Error(`Never ran: ${text}`);

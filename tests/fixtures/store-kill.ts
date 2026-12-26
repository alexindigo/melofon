// Opens a store and dies by SIGKILL: `write` after its first committed write,
// `during` while the first statement containing the given text is running.
// `hold` keeps the store open, after one write, until the parent kills it.
// `pause` waits for the parent before the given statement, or with `create`
// right after finding no database, and then saves a player with its own name.
import { DuckDBConnection } from '@duckdb/node-api';
import { openStore } from '../../src/store/index.ts';

const [dir, moment, text, name] = Deno.args;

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
if (moment === 'pause') {
  let paused = false;
  const pause = async () => {
    if (paused) return;
    paused = true;
    await Deno.stdout.write(new TextEncoder().encode('paused'));
    await Deno.stdin.read(new Uint8Array(1));
  };
  const run = DuckDBConnection.prototype.run;
  DuckDBConnection.prototype.run = async function (sql, ...rest) {
    if (text === 'create' || sql.startsWith(text)) await pause();
    return await run.call(this, sql, ...rest);
  };
  const open = Deno.open;
  Deno.open = async (path, options) => {
    if (text === 'create' && options?.create) await pause();
    return await open(path, options);
  };
}
const store = await openStore(dir);
if (moment === 'pause') {
  await store.players.create(name);
  await store.close();
  Deno.exit(0);
}
if (moment === 'write' || moment === 'hold') {
  await store.players.create('Kitchen');
  if (moment === 'write') await die();
  await Deno.stdout.write(new TextEncoder().encode('open'));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
throw new Error(`Never ran: ${text}`);

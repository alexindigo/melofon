import { assert, assertEquals } from '@std/assert';
import { acquireHeartbeat } from '../src/heartbeat.ts';
import { observeHeartbeat } from './helpers/heartbeat.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

Deno.test('heartbeat shares one unref timer and releases each lease exactly once', () => {
  using observed = observeHeartbeat();
  const first = acquireHeartbeat();
  const second = acquireHeartbeat();
  observed.assertActive();
  assertEquals(observed.timers.size, 1);
  first[Symbol.dispose]();
  first[Symbol.dispose]();
  observed.assertActive();
  second[Symbol.dispose]();
  assertEquals(observed.active.size, 0);
  using _next = acquireHeartbeat();
  observed.assertActive();
  assertEquals(observed.timers.size, 2);
  // Releasing a retired lease must not stop a later generation's timer.
  first[Symbol.dispose]();
  observed.assertActive();
});

Deno.test('heartbeat ticks the real loop and stops after its final owner releases', async () => {
  using observed = observeHeartbeat();
  const owner = acquireHeartbeat();
  try {
    await sleep(180);
    observed.assertActive();
    const timer = [...observed.timers.values()][0];
    assert(timer.ticks >= 2);
    owner[Symbol.dispose]();
    const stopped = timer.ticks;
    await sleep(120);
    assertEquals(timer.ticks, stopped);
    assertEquals(observed.active.size, 0);
  } finally {
    owner[Symbol.dispose]();
  }
});

// Imports run first, so the deadline starts with the code under test, not with
// the process, whose start only has a hang guard. Once that code is done, only a
// process that something keeps alive can turn its loop again and again: it
// reports that itself.
const watched = (code: string) => `
  console.log('started');
  ${code}
  console.log('clean exit');
  let turns = 0;
  Deno.unrefTimer(setInterval(() => {
    if (++turns < 5) return;
    console.log('kept alive');
    Deno.exit(1);
  }, 50));
`;

async function exits(code: string) {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      'eval',
      '--frozen',
      '--cached-only',
      '--node-modules-dir=manual',
      watched(code),
    ],
    cwd: new URL('../', import.meta.url),
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  const stderr = new Response(child.stderr).text();
  let stdout = '', running = false;
  let timer = setTimeout(() => child.kill(), 120_000);
  try {
    for await (
      const chunk of child.stdout.pipeThrough(new TextDecoderStream())
    ) {
      stdout += chunk;
      if (running || !stdout.includes('started')) continue;
      running = true;
      clearTimeout(timer);
      timer = setTimeout(() => child.kill(), 20_000);
    }
    const { code } = await child.status;
    assertEquals(
      { code, stdout: stdout.trim().split('\n') },
      { code: 0, stdout: ['started', 'clean exit'] },
      await stderr,
    );
  } finally {
    clearTimeout(timer);
  }
}

Deno.test('an acquired heartbeat alone never keeps a standalone process alive', async () => {
  await exits(`
    import { acquireHeartbeat } from './src/heartbeat.ts';
    acquireHeartbeat();
  `);
});

Deno.test('a standalone store drains its last save, stops the heartbeat and exits naturally', async () => {
  await exits(`
    import { assertEquals } from '@std/assert';
    import { openStore } from './src/store/index.ts';
    import { observeHeartbeat } from './tests/helpers/heartbeat.ts';
    using observed = observeHeartbeat();
    const dir = await Deno.makeTempDir({ prefix: 'heartbeat-exit-' });
    try {
      const store = await openStore(dir);
      observed.assertActive();
      const saving = store.state.set('final', 'saved');
      const closing = store.close();
      observed.assertActive();
      await Promise.all([saving, closing]);
      assertEquals(observed.active.size, 0);
      const reopened = await openStore(dir);
      try {
        assertEquals(await reopened.state.get('final'), 'saved');
      } finally {
        await reopened.close();
      }
      assertEquals(observed.active.size, 0);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  `);
});

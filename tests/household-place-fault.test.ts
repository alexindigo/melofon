import { assertEquals } from '@std/assert';
import {
  claimPlaceFault,
  createFaultCheck,
  pauseFaultMatches,
  publishJson,
  saveWithFault,
} from './household/place-fault.ts';

const fault = {
  mode: 'drop',
  user: 'admin',
  episode: 'e',
  player: '1',
  key: 'k',
  other: 'friend',
};
const player = { id: '1', episode: 'e', state: 'paused', positionMs: 8000 };
Deno.test('place fault: only the target paused position can consume a pause fault', () => {
  assertEquals(pauseFaultMatches(fault, 'admin', 'e', 8000, player), true);
  for (
    const candidate of [
      { ...player, state: 'playing' },
      { ...player, id: '2' },
      { ...player, episode: 'other' },
      { ...player, positionMs: 9000 },
      null,
    ]
  ) {
    assertEquals(
      pauseFaultMatches(fault, 'admin', 'e', 8000, candidate),
      false,
    );
  }
  assertEquals(pauseFaultMatches(fault, 'friend', 'e', 8000, player), false);
  assertEquals(pauseFaultMatches(fault, 'admin', 'other', 8000, player), false);
});
Deno.test('place fault: routine saves do not claim', async () => {
  let removed = false;
  assertEquals(
    await claimPlaceFault('f', () => false, {
      read: () => Promise.resolve(JSON.stringify(fault)),
      remove: () => {
        removed = true;
        return Promise.resolve();
      },
    }),
    undefined,
  );
  assertEquals(removed, false);
});
Deno.test('place fault: only one concurrent remover claims', async () => {
  let present = true;
  const io = {
    read: () => Promise.resolve(JSON.stringify(fault)),
    remove: () => {
      if (!present) return Promise.reject(new Deno.errors.NotFound('claimed'));
      present = false;
      return Promise.resolve();
    },
  };
  const result = await Promise.allSettled([
    claimPlaceFault('f', () => true, io),
    claimPlaceFault('f', () => true, io),
  ]);
  assertEquals(result.filter((r) => r.status === 'fulfilled').length, 2);
  assertEquals(
    result.filter((r) => r.status === 'fulfilled' && r.value).length,
    1,
  );
});
Deno.test('place fault: a half-written file is no fault yet and stays for the next look', async () => {
  const whole = JSON.stringify(fault);
  for (const text of ['', whole.slice(0, 20)]) {
    let removed = false;
    const claimed = await claimPlaceFault('f', () => true, {
      read: () => Promise.resolve(text),
      remove: () => {
        removed = true;
        return Promise.resolve();
      },
    });
    assertEquals([claimed, removed], [undefined, false]);
  }
});
Deno.test('place fault: a file appears under its name only when it is complete', async () => {
  const files = new Map<string, string>(), steps: string[] = [];
  await publishJson('f', fault, {
    write: (path, text) => {
      steps.push(`write ${path}`);
      files.set(path, text);
      return Promise.resolve();
    },
    rename: (from, to) => {
      steps.push(`rename ${from} ${to}`);
      files.set(to, files.get(from)!);
      files.delete(from);
      return Promise.resolve();
    },
  });
  assertEquals(steps, ['write f.new', 'rename f.new f']);
  assertEquals([...files], [['f', JSON.stringify(fault)]]);
});
Deno.test('place fault: a receipt follows the save which it is about', async () => {
  const run = async (mode: string, fails = false) => {
    const steps: string[] = [];
    const result = await saveWithFault(
      { ...fault, mode },
      { user: 'admin', episode: 'e', row: { positionMs: 8000 } },
      (user, episode, row) => {
        steps.push(`save ${user} ${episode} ${row.positionMs}`);
        return fails
          ? Promise.reject(new Error('disk is full'))
          : Promise.resolve(row);
      },
      () => {
        steps.push('receipt');
        return Promise.resolve();
      },
    ).then((row) => row.positionMs, String);
    return [...steps, result];
  };
  assertEquals(await run('drop'), ['receipt', 8000]);
  assertEquals(await run('other'), ['save friend e 8000', 'receipt', 8000]);
  assertEquals(await run('old'), ['save admin e 0', 'receipt', 0]);
  assertEquals(await run('again'), ['save admin e 0', 'receipt', 0]);
  for (
    const [mode, save] of [['other', 'friend e 8000'], ['old', 'admin e 0']]
  ) {
    assertEquals(await run(mode, true), [
      `save ${save}`,
      'Error: disk is full',
    ]);
  }
});
Deno.test('place fault: each fault has its own alarms, once, and no other', () => {
  const alarm = (rule: string, person: string, episode = 'e') => ({
    rule,
    person,
    episode,
  });
  const own: Record<string, [string, string][]> = {
    drop: [['pause', 'admin']],
    other: [['nobody', 'friend'], ['pause', 'admin']],
    old: [['pause', 'admin']],
    historical: [['nobody', 'admin']],
    again: [['restart', 'admin']],
  };
  for (const [mode, alarms] of Object.entries(own)) {
    const check = createFaultCheck(mode, 'e');
    assertEquals(check.missing(), alarms.map((of) => of.join(' ')), mode);
    assertEquals(check.isOwn(alarm('restart', 'friend')), false);
    for (const [rule, person] of alarms) {
      assertEquals(check.isOwn(alarm(rule, person, 'f')), false);
      assertEquals(check.isOwn(alarm(rule, person)), true, mode);
      assertEquals(check.isOwn(alarm(rule, person)), false, 'only once');
    }
    assertEquals(check.missing(), []);
  }
});

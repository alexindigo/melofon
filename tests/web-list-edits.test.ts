import { assertEquals } from '@std/assert';
import { createListEdits } from '../web/src/client/list-edits.ts';
import { settled } from './helpers/web-playback.ts';

/** A server with one list; the page shows the first `loaded` rows. With
 * `unique`, every ID means one entry, as in a queue. */
function fixture(start: string, loaded = Infinity, unique = false) {
  let server = [...start];
  let shown = server.slice(0, loaded);
  let total = server.length;
  let version = 0;
  let shownVersion = 0;
  let busy = false;
  let held: PromiseWithResolvers<void> | undefined;
  let failure: Error | undefined;
  const sent: string[] = [];
  const messages: string[] = [];
  let idles = 0;
  function read() {
    shown = server.slice(0, loaded);
    total = server.length;
    shownVersion = version;
  }
  const edits = createListEdits({
    unique,
    shown: () => ({ items: shown.map((id) => ({ id })), total }),
    settled: () => !busy,
    async save(from, to) {
      const expected = shownVersion;
      const ids = [...server];
      const [id] = ids.splice(from, 1);
      if (to !== undefined) ids.splice(to, 0, id);
      busy = true;
      await held?.promise;
      const error = failure ??
        (expected !== version ? new Error('conflict') : undefined);
      if (!error) {
        server = ids;
        version++;
        sent.push(ids.join(''));
      }
      read();
      busy = false;
      if (error?.message === 'conflict' && unique) return undefined;
      if (error) messages.push(error.message);
      return !error;
    },
    changed: () => messages.push('changed'),
    idle: () => idles++,
  });
  void edits.resume();
  return {
    edits,
    sent,
    messages,
    get shown() {
      return shown.join('');
    },
    get idles() {
      return idles;
    },
    fail(error: Error) {
      failure = error;
    },
    hold() {
      held = Promise.withResolvers();
    },
    async letGo() {
      held?.resolve();
      held = undefined;
      await settle();
    },
    /** Another person changes the list. The page sees it with its next read. */
    others(ids: string) {
      server = [...ids];
      version++;
    },
    startRead() {
      busy = true;
    },
    async finishRead(rows = loaded) {
      loaded = rows;
      read();
      busy = false;
      void edits.resume();
      await settle();
    },
  };
}
async function settle() {
  for (let i = 0; i < 20; i++) await settled();
}

Deno.test('three quick steps move three places, one save after the other', async () => {
  const f = fixture('abcde');
  f.hold();
  const { idles } = f;
  for (let i = 0; i < 3; i++) f.edits.step(0, 1);
  await settle();
  assertEquals([f.sent, f.idles], [[], idles]);
  await f.letGo();
  assertEquals(f.sent, ['bacde', 'bcade', 'bcdae']);
  assertEquals(f.idles, idles + 1, 'told once, after the last one');
  for (let i = 0; i < 3; i++) f.edits.step(3, 1);
  await settle();
  assertEquals([f.shown, f.sent.length], ['bcdea', 4], 'it stops at the end');
  f.edits.step(0, -1);
  await settle();
  assertEquals([f.shown, f.messages], ['bcdea', []]);
});

Deno.test('steps carry one of two equal songs past the other', async () => {
  const f = fixture('aabc');
  f.hold();
  const first = f.edits.at(0)!;
  f.edits.step(0, 1);
  f.edits.step(0, 1);
  await f.letGo();
  assertEquals(f.shown, 'abac');
  assertEquals(f.edits.at(2), first);
});

Deno.test('drops and removals wait for a save, in the order of the person', async () => {
  const f = fixture('abcde');
  f.hold();
  f.edits.move(f.edits.at(0)!, 3);
  f.edits.remove(1);
  f.edits.remove(1);
  f.edits.move(f.edits.at(4)!, 2);
  f.edits.move(f.edits.at(2)!, 2);
  f.edits.move(f.edits.at(3)!, 1);
  await f.letGo();
  // "d" is dropped on "b", which is gone by then: it takes that place.
  assertEquals(f.sent, ['bcdae', 'cdae', 'ecda', 'edca']);
  assertEquals(f.messages, []);
});

Deno.test('a drag and its drop go on through a read of the same list', async () => {
  const f = fixture('abcd');
  const dragged = f.edits.at(0)!;
  f.startRead();
  await f.finishRead();
  f.startRead();
  f.edits.move(dragged, 2);
  await settle();
  assertEquals(f.sent, []);
  await f.finishRead();
  assertEquals([f.sent, f.messages], [['bcad'], []]);
});

Deno.test('more rows of the same list are no change', async () => {
  const f = fixture('abcdef', 3);
  const dragged = f.edits.at(0)!;
  f.startRead();
  f.edits.step(1, 1);
  await f.finishRead(5);
  assertEquals(f.sent, ['acbdef']);
  f.edits.move(dragged, 4);
  await settle();
  assertEquals(f.shown, 'cbdea');
  f.edits.remove(0);
  f.edits.remove(1);
  await settle();
  assertEquals([f.shown, f.messages], ['deaf', []], 'the next row moves up');
});

for (
  const [changed, rows] of [['abcdefg', 3], ['abcde', 3], [
    'abcdefg',
    5,
  ]] as const
) {
  Deno.test(`somebody else made "${changed}" of it below the ${rows} loaded rows: nothing waiting is done`, async () => {
    const f = fixture('abcdef', 3);
    f.startRead();
    f.edits.step(0, 1);
    f.others(changed);
    await f.finishRead(rows);
    assertEquals([f.sent, f.messages], [[], ['changed']]);
    f.edits.remove(0);
    f.edits.step(1, 1);
    await settle();
    assertEquals([f.sent.length, f.messages.length], [2, 1], 'own ones go on');
  });
}

for (const changed of ['abc', 'abcde', 'bacd', 'xbcd']) {
  Deno.test(`somebody else made "${changed}" of it: nothing waiting is done, one message`, async () => {
    const f = fixture('abcd');
    const dragged = f.edits.at(0)!;
    f.others(changed);
    f.startRead();
    f.edits.step(0, 1);
    f.edits.remove(2);
    await f.finishRead();
    assertEquals([f.shown, f.sent, f.messages], [changed, [], ['changed']]);
    f.edits.move(dragged, 2);
    await settle();
    assertEquals([f.sent, f.messages.length], [[], 2], 'a drag from before');
    f.edits.step(0, 1);
    await settle();
    assertEquals(f.sent.length, 1, 'the new list can be changed');
  });
}

Deno.test('a change from outside is told only if something was dropped', async () => {
  const f = fixture('abcd');
  f.others('dcba');
  await f.finishRead();
  assertEquals([f.shown, f.messages], ['dcba', []]);
});

for (const error of ['conflict', 'offline']) {
  Deno.test(`a refused save drops what waits, with one message: ${error}`, async () => {
    const f = fixture('abcd');
    if (error === 'conflict') f.others('dabc');
    else f.fail(new Error(error));
    f.edits.step(0, 1);
    f.edits.step(0, 1);
    f.edits.remove(3);
    await settle();
    assertEquals([f.sent, f.messages], [[], [error]]);
    assertEquals(f.shown, error === 'conflict' ? 'dabc' : 'abcd');
    assertEquals(f.edits.at(0)?.id, f.shown[0]);
  });
}

const queue = (start: string) => fixture(start, Infinity, true);

Deno.test('with real IDs, a drag and what waits go on in a changed list', async () => {
  const f = queue('abcde');
  const dragged = f.edits.at(0)!;
  f.startRead();
  f.edits.step(4, -1);
  f.edits.remove(1);
  f.others('xacbed');
  await f.finishRead();
  // "e" stays above "d", its neighbor, and is there already.
  assertEquals([f.shown, f.sent, f.messages], ['xaced', ['xaced'], []]);
  f.others('acedy');
  await f.finishRead();
  f.edits.move(dragged, 2);
  await settle();
  assertEquals([f.shown, f.messages], ['ceady', []]);
});

Deno.test('with real IDs, only a move without its entry or neighbor is refused', async () => {
  for (const [now, wanted] of [['bcde', 'cbde'], ['abde', 'abde']]) {
    const f = queue('abcde');
    f.startRead();
    f.edits.move(f.edits.at(0)!, 2); // "a" below "c"
    f.edits.move(f.edits.at(1)!, 2); // "b" below "c"
    f.others(now);
    await f.finishRead();
    assertEquals([f.shown, f.messages], [wanted, ['changed']]);
  }
  const f = queue('abc');
  const [a, b] = [0, 1].map((row) => f.edits.at(row)!);
  f.startRead();
  f.edits.remove(0);
  f.others('bc');
  await f.finishRead();
  assertEquals([f.shown, f.messages], ['bc', []], 'it is away, as wanted');
  f.edits.move(a, 1);
  assertEquals(f.messages, ['changed'], 'a drop of what is gone');
  f.edits.move(b, 2);
  assertEquals(f.messages.length, 2, 'a drop on what is gone');
  assertEquals(f.sent, []);
});

Deno.test('with real IDs, a move which met a changed list is done once more', async () => {
  const f = queue('abcd');
  f.others('bacd');
  f.edits.step(0, 1);
  f.edits.step(0, 1);
  await settle();
  // "a" goes below "b", where it is, and then below "c".
  assertEquals([f.shown, f.sent, f.messages], ['bcad', ['bcad'], []]);
});

Deno.test('with real IDs, steps count on a save which is under way', async () => {
  const f = queue('abcd');
  f.hold();
  f.edits.step(0, 1);
  await f.finishRead();
  f.edits.step(0, 1);
  await f.letGo();
  assertEquals([f.shown, f.messages], ['bcad', []]);
});

for (
  const [now, shown, messages] of [
    ['acd', 'acd', ['changed']],
    ['bxacd', 'baxcd', []],
  ] as const
) {
  Deno.test(`with real IDs, a move on its way meets "${now}" which is shown already`, async () => {
    const f = queue('abcd');
    f.hold();
    f.edits.move(f.edits.at(0)!, 1); // "a" below "b"
    await settle();
    f.others(now);
    await f.finishRead();
    await f.letGo();
    assertEquals([f.shown, f.messages], [shown, [...messages]]);
    f.edits.step(2, 1);
    await settle();
    assertEquals(f.messages.length, messages.length, 'the next one is done');
    assertEquals(f.sent.length, messages.length ? 0 : 2);
  });
}

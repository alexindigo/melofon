import { assertEquals } from '@std/assert';
import { createListEdits } from '../web/src/client/list-edits.ts';
import { settled } from './helpers/web-playback.ts';

/** A server with one list; the page shows the first `loaded` rows. */
function fixture(start: string, loaded = Infinity) {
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
  function read() {
    shown = server.slice(0, loaded);
    total = server.length;
    shownVersion = version;
  }
  const edits = createListEdits({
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
      if (error) messages.push(error.message);
      return !error;
    },
    changed: () => messages.push('changed'),
  });
  void edits.resume();
  return {
    edits,
    sent,
    messages,
    get shown() {
      return shown.join('');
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
  for (let i = 0; i < 3; i++) f.edits.step(0, 1);
  await settle();
  assertEquals(f.sent, []);
  await f.letGo();
  assertEquals(f.sent, ['bacde', 'bcade', 'bcdae']);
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

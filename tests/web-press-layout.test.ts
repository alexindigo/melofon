import { assertEquals } from '@std/assert';
import { createPressLayout } from '../web/src/ui/primitives/press-layout.ts';

function fixture() {
  const events: string[] = [];
  const tasks: (() => void)[] = [];
  const press = createPressLayout({
    hold() {
      events.push('hold');
      return () => events.push('restore');
    },
    afterPointerUp(callback) {
      tasks.push(callback);
      return () => events.push('cancel fallback');
    },
  });
  return { press, events, tasks };
}

Deno.test('press layout holds through release until the native click has run', () => {
  const f = fixture();
  assertEquals(f.press.begin(1), true);
  assertEquals(f.press.begin(2), false);
  f.press.pointerUp(2);
  assertEquals(f.tasks.length, 0);
  f.press.pointerUp(1);
  assertEquals(f.events, ['hold']);
  f.press.click();
  assertEquals(f.events, ['hold', 'cancel fallback', 'restore']);
  f.tasks[0]();
  assertEquals(f.events, ['hold', 'cancel fallback', 'restore']);
});

Deno.test('press layout restores when a released gesture has no click', () => {
  const f = fixture();
  f.press.begin(1);
  f.press.pointerUp(1);
  f.tasks[0]();
  assertEquals(f.events, ['hold', 'cancel fallback', 'restore']);
});

Deno.test('press layout cancellation and old release cannot unlock a newer gesture', () => {
  const f = fixture();
  f.press.begin(1);
  f.press.pointerUp(1);
  f.press.cancel(2);
  assertEquals(f.events, ['hold']);
  f.press.cancel(1);
  f.press.begin(2);
  f.tasks[0]();
  assertEquals(f.events, ['hold', 'cancel fallback', 'restore', 'hold']);
  f.press.cancel();
  assertEquals(f.events, [
    'hold',
    'cancel fallback',
    'restore',
    'hold',
    'restore',
  ]);
});

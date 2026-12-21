import { assertEquals } from '@std/assert';
import { queueDragPointer } from '../web/src/ui/components/queue-drag-pointer.ts';

Deno.test('only the admitted pointer can aim or end a queue drag', () => {
  let dragging = false;
  const grip = queueDragPointer(() => dragging);
  function admit() {
    if (dragging) return false;
    return dragging = true;
  }

  assertEquals(grip.owns(1), false);
  assertEquals(grip.begin(1, admit), true);
  assertEquals(grip.begin(2, admit), false);
  assertEquals(grip.owns(2), false);
  assertEquals(grip.end(2), false);
  assertEquals(grip.owns(1), true);
  assertEquals(grip.end(1), true);
  assertEquals(grip.owns(1), false);
  assertEquals(grip.end(1), false);

  dragging = false;
  assertEquals(grip.begin(2, admit), true);
  assertEquals(grip.end(), true);
  assertEquals(grip.owns(2), false);
});

Deno.test('an invalidated queue drag cannot aim or finish with a stale pointer', () => {
  let dragging = true;
  const grip = queueDragPointer(() => dragging);
  assertEquals(grip.begin(1, () => true), true);
  dragging = false;
  assertEquals(grip.owns(1), false);
  assertEquals(grip.end(1), false);
  dragging = true;
  assertEquals(grip.begin(2, () => true), true);
  assertEquals(grip.end(1), false);
  assertEquals(grip.owns(2), true);
});

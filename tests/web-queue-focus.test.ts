import { assertEquals } from '@std/assert';
import { queueFocusIntent } from '../web/src/ui/components/queue-focus.ts';

Deno.test('Web queue keyboard focus resolves the acted occurrence in the rendered queue', () => {
  const findGrip = (id: string) => id === 'entry' ? 'new grip' : undefined;
  const onGrip = queueFocusIntent('entry', 'old grip', 'old grip');
  // The rows are drawn several times until the move is saved and read.
  assertEquals(onGrip.destination(null, findGrip, 'heading'), 'new grip');
  assertEquals(onGrip.destination('new grip', findGrip, 'heading'), undefined);
  assertEquals(onGrip.destination(null, findGrip, 'heading'), 'new grip');
  onGrip.cancel(); // It is done.
  assertEquals(onGrip.destination(null, findGrip, 'heading'), undefined);
  const removed = queueFocusIntent('removed', 'old grip', 'old grip');
  assertEquals(removed.destination(null, findGrip, 'heading'), 'heading');
});

Deno.test('Web queue does not take focus from the user or a later view', () => {
  const findGrip = () => 'new grip';
  const refocused = queueFocusIntent('entry', 'old grip', 'old grip');
  assertEquals(
    refocused.destination('old grip', findGrip, 'heading'),
    undefined,
  );
  const moved = queueFocusIntent('entry', 'old grip', 'old grip');
  assertEquals(moved.destination('library', findGrip, 'heading'), undefined);
  assertEquals(moved.destination(null, findGrip, 'heading'), undefined);
  const cancelled = queueFocusIntent('entry', 'old grip', 'old grip');
  cancelled.cancel();
  assertEquals(cancelled.destination(null, findGrip, 'heading'), undefined);
  const noFocus = queueFocusIntent('entry', 'old grip', 'library');
  assertEquals(noFocus.destination(null, findGrip, 'heading'), undefined);
});

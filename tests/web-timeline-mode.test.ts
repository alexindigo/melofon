import { assertEquals } from '@std/assert';
import { timelineMode } from '../web/src/ui/primitives/timeline-mode.ts';

Deno.test('timeline distinguishes live playback from unknown duration', () => {
  assertEquals(timelineMode(true, 0), 'live');
  assertEquals(timelineMode(true, 42_000), 'live');
  assertEquals(timelineMode(false, 0), 'elapsed');
  assertEquals(timelineMode(false, 42_000), 'range');
});

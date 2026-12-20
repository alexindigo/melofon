import { assertEquals } from '@std/assert';
import { rangeKey, rangeValue } from '../web/src/ui/primitives/range-values.ts';

Deno.test('Playback ranges clamp pointer values to the rail and round to the displayed unit', () => {
  assertEquals(rangeValue(-0.3, 100), 0);
  assertEquals(rangeValue(1.2, 90_000), 90_000);
  assertEquals(rangeValue(0.253, 100), 25);
  assertEquals(rangeValue(0.251, 100_000), 25_100);
});

Deno.test('Playback ranges support arrows, Home and End and leave other keys alone', () => {
  assertEquals(rangeKey('Home', 37, 100, 1), 0);
  assertEquals(rangeKey('End', 37, 100, 1), 100);
  assertEquals(rangeKey('ArrowDown', 37, 100, 1), 36);
  assertEquals(rangeKey('ArrowRight', 99, 100, 5), 100);
  assertEquals(rangeKey('ArrowLeft', 2, 100, 5), 0);
  assertEquals(rangeKey('Tab', 37, 100, 1), undefined);
});

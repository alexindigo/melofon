import { assertEquals } from '@std/assert';
import { replaceVisibleTracks } from '../src/playlist-order.ts';

/** Lowercase songs are shown, uppercase ones are not in the catalog. */
const replaced = (stored: string, next: string) =>
  replaceVisibleTracks(
    [...stored].map((trackId) => ({
      trackId,
      visible: trackId === trackId.toLowerCase(),
    })),
    [...next],
  ).join('');

Deno.test('replacing the visible songs keeps the hidden ones behind what they followed', () => {
  assertEquals(replaced('aXbc', 'cba'), 'cbaX');
  assertEquals(replaced('aXbYc', 'bca'), 'bYcaX');
  assertEquals(replaced('XaYb', 'ba'), 'XbaY');
  // What they followed is gone, so they follow the one before it.
  assertEquals(replaced('abXYc', 'ca'), 'caXY');
  assertEquals(replaced('aXb', 'n'), 'Xn');
  assertEquals(replaced('aXb', 'anb'), 'aXnb');
});

Deno.test('hidden songs are neither doubled nor confused with a repeated song', () => {
  // A client can know the hidden song from an earlier read.
  assertEquals(replaced('aXb', 'baX'), 'baX');
  // The client placed the first one; the second still follows b.
  assertEquals(replaced('aXbX', 'bXa'), 'bXXa');
  assertEquals(replaced('aXaYb', 'baa'), 'baXaY');
  assertEquals(replaced('aX', 'aXX'), 'aXX');
});

Deno.test('emptying the list empties it, unless it showed nothing', () => {
  assertEquals(replaced('aXb', ''), '');
  assertEquals(replaced('XY', ''), 'XY');
  assertEquals(replaced('', 'ab'), 'ab');
});

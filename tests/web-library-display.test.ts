import { assertEquals, assertThrows } from '@std/assert';
import {
  durationText,
  groupCards,
  librarySelection,
  playerMessage,
} from '../web/src/client/library-display.ts';
import { ApiError } from '../web/src/protocol/errors.ts';

Deno.test('library source scope never retains an invisible or removed selection', () => {
  const a = { id: 'a', name: 'First', isAvailable: true };
  const b = { id: 'b', name: 'Second', isAvailable: false };
  assertEquals(librarySelection('b', [a, b]), 'b');
  assertEquals(librarySelection('missing', [a, b]), '');
  assertEquals(librarySelection('b', [b]), '');
  assertEquals(librarySelection('a', []), '');
});

Deno.test('virtual card rows retain catalog order and an incomplete last row', () => {
  const albums = ['one', 'two', 'three', 'four', 'five'];
  assertEquals(groupCards(albums, 4), [['one', 'two', 'three', 'four'], [
    'five',
  ]]);
  assertEquals(groupCards(albums, 2), [['one', 'two'], ['three', 'four'], [
    'five',
  ]]);
  assertEquals(groupCards([], 4), []);
  assertThrows(() => groupCards(albums, 0), RangeError);
});

Deno.test('catalog durations use total minutes and distinguish unknown from zero', () => {
  assertEquals(durationText(3_650_999), '60:50');
  assertEquals(durationText(8_000), '0:08');
  assertEquals(durationText(0), '0:00');
  assertEquals(durationText(null), '\u2014');
});

Deno.test('player errors surface actions instead of offering unimplemented controls', () => {
  assertEquals(
    playerMessage(new ApiError(409, { code: 'no_target' })),
    'This player has no output. Choose a player with a speaker and try again.',
  );
  assertEquals(
    playerMessage(new ApiError(409, { code: 'queue_conflict' })),
    'The queue changed. Check the selected player and try again.',
  );
  assertEquals(
    playerMessage(new Error('The selected player changed. Try again.')),
    'The selected player changed. Try again.',
  );
});

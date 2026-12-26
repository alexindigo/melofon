import { assertEquals, assertThrows } from '@std/assert';
import { nullableText, wellFormedQuery } from '#melofon/input.ts';

Deno.test('nullableText distinguishes omitted, null and nonempty text', () => {
  assertEquals(nullableText({}, 'profile'), undefined);
  assertEquals(nullableText({ profile: null }, 'profile'), null);
  assertEquals(nullableText({ profile: 'name' }, 'profile'), 'name');
  assertThrows(() => nullableText({ profile: '' }, 'profile'));
  assertThrows(() => nullableText({ profile: 42 }, 'profile'));
});

Deno.test('wellFormedQuery refuses only bytes which are not UTF-8', () => {
  for (
    const search of [
      '',
      '?path=a/b.mp3',
      '?path=%C3%A9%2B+.mp3',
      '?path=%EF%BF%BD.mp3',
      '?path=100%.mp3',
      '?path=50%-%zz.mp3',
    ]
  ) assertEquals(wellFormedQuery(search), true, search);
  for (const search of ['?path=%FF', '?path=%C3.mp3', '?path=%ED%A0%80']) {
    assertEquals(wellFormedQuery(search), false, search);
  }
});

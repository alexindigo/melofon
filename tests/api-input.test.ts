import { assertEquals, assertThrows } from '@std/assert';
import { nullableText } from '#melofon/input.ts';

Deno.test('nullableText distinguishes omitted, null and nonempty text', () => {
  assertEquals(nullableText({}, 'profile'), undefined);
  assertEquals(nullableText({ profile: null }, 'profile'), null);
  assertEquals(nullableText({ profile: 'name' }, 'profile'), 'name');
  assertThrows(() => nullableText({ profile: '' }, 'profile'));
  assertThrows(() => nullableText({ profile: 42 }, 'profile'));
});

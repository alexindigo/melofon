import { HttpError } from '@pathfinder/pathfinder';
import { assertEquals, assertThrows } from '@std/assert';
import {
  browseLibrary,
  browseQuery,
  matchesLibrary,
} from '../layers/melofon/browse.ts';
import type { HatRequest } from '../layers/melofon/types.ts';

Deno.test('native library filter parses one canonical set of IDs', () => {
  const parse = (query: string) => browseLibrary(new URLSearchParams(query));
  assertEquals(parse(''), undefined);
  assertEquals(parse('libraryId=b'), ['b']);
  assertEquals(parse('libraryId=b%2Ca,b'), ['a', 'b']);
  for (const value of ['', ',a', 'a,', 'a,,b']) {
    assertThrows(() => parse(`libraryId=${value}`), HttpError);
  }
  const request = {
    _raw: new Request(
      'http://melofon.home/api/v1/songs?libraryId=a&libraryId=b',
    ),
  } as HatRequest;
  assertThrows(() => browseQuery(request, ['libraryId']), HttpError);
});

Deno.test('native library membership matches any selected ID', () => {
  assertEquals(matchesLibrary(null), true);
  assertEquals(matchesLibrary(null, ['a', 'b']), false);
  assertEquals(matchesLibrary('b', ['a', 'b']), true);
  assertEquals(matchesLibrary('c', ['a', 'b']), false);
});

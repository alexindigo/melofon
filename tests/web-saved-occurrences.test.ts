import { assertEquals, assertStrictEquals } from '@std/assert';
import { reconcileSavedOccurrences } from '../web/src/client/saved-occurrences.ts';

function reconcile(
  before: string,
  current: number,
  after: string,
  nextCurrent: number,
) {
  let nextId = 0;
  const make = (songId: string) => ({ id: String(++nextId), songId });
  const known = [...before].map(make);
  const result = reconcileSavedOccurrences(
    known,
    current,
    [...after],
    nextCurrent,
    make,
  );
  return { known, ...result };
}

Deno.test('saved occurrence identity survives insertions and removals in order', () => {
  const added = reconcile('abc', 1, 'XabYc', 2);
  assertEquals(added.visibilityOnly, true);
  assertStrictEquals(added.entries[1], added.known[0]);
  assertStrictEquals(added.entries[2], added.known[1]);
  assertStrictEquals(added.entries[4], added.known[2]);
  const removed = reconcile('abcd', 2, 'ac', 1);
  assertEquals(removed.visibilityOnly, true);
  assertStrictEquals(removed.entries[0], removed.known[0]);
  assertStrictEquals(removed.entries[1], removed.known[2]);
});

Deno.test('saved duplicate matching is anchored on the reply current occurrence', () => {
  const added = reconcile('aba', 2, 'aaba', 3);
  assertEquals(added.visibilityOnly, true);
  assertStrictEquals(added.entries[0], added.known[0]);
  assertStrictEquals(added.entries[2], added.known[1]);
  assertStrictEquals(added.entries[3], added.known[2]);
  const removed = reconcile('aba', 2, 'aa', 1);
  assertEquals(removed.visibilityOnly, true);
  assertStrictEquals(removed.entries[1], removed.known[2]);
  const impossible = reconcile('aba', 0, 'ba', 1);
  assertEquals(impossible.visibilityOnly, false);
  assertEquals(
    impossible.entries.some((entry) => impossible.known.includes(entry)),
    false,
  );
});

Deno.test('a newly returned current can retain an unambiguous old playing occurrence', () => {
  const returned = reconcile('aba', 2, 'Xaba', 0);
  assertEquals(returned.visibilityOnly, true);
  assertStrictEquals(returned.entries[3], returned.known[2]);
  const ambiguous = reconcile('aa', 1, 'Xaaa', 0);
  assertEquals(ambiguous.visibilityOnly, false);
  assertEquals(
    ambiguous.entries.some((entry) => ambiguous.known.includes(entry)),
    false,
  );
});

Deno.test('reorders and replacements never guess keys; an identical list stays identical', () => {
  for (const text of ['cba', 'aXc']) {
    const changed = reconcile('abc', 1, text, 1);
    assertEquals(changed.visibilityOnly, false);
    assertEquals(
      changed.entries.some((entry) => changed.known.includes(entry)),
      false,
    );
  }
  const same = reconcile('aba', 2, 'aba', 0);
  assertStrictEquals(same.entries, same.known);
});

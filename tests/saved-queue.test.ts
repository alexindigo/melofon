import { assertEquals } from '@std/assert';
import { replaceSavedQueue, visibleQueuePlace } from '../src/saved-queue.ts';

const entries = (text: string) =>
  [...text].map((trackId) => ({
    trackId,
    visible: trackId === trackId.toLowerCase(),
  }));

Deno.test('visible saved place uses the next occurrence or the last, never its hidden position', () => {
  const stored = entries('aXYbbZ');
  assertEquals(visibleQueuePlace(stored, { currentIndex: 2, positionMs: 70 }), {
    currentIndex: 1,
    positionMs: 0,
  });
  assertEquals(visibleQueuePlace(stored, { currentIndex: 4, positionMs: 90 }), {
    currentIndex: 2,
    positionMs: 90,
  });
  assertEquals(visibleQueuePlace(stored, { currentIndex: 5, positionMs: 90 }), {
    currentIndex: 2,
    positionMs: 0,
  });
  assertEquals(
    visibleQueuePlace(entries('XY'), { currentIndex: 0, positionMs: 90 }),
    null,
  );
});

Deno.test('saved queue edits keep hidden anchors and remap the selected duplicate', () => {
  const replace = (text: string, next: string, index: number) =>
    replaceSavedQueue(
      entries(text),
      { currentIndex: 0, positionMs: 0 },
      { trackIds: [...next], currentIndex: index, positionMs: 90 },
    );
  assertEquals(replace('aXbYac', 'cbaa', 3), {
    trackIds: [...'cbYaXa'],
    currentIndex: 5,
    positionMs: 90,
  });
  assertEquals(replace('aXb', 'bXa', 1), {
    trackIds: [...'bXa'],
    currentIndex: 1,
    positionMs: 90,
  });
  assertEquals(replace('aXb', 'n', 0).trackIds, ['n']);
  assertEquals(replace('aXb', '', 0).trackIds, []);
});

Deno.test('unchanged fallback keeps the hidden bookmark; using the fallback gives it up', () => {
  const stored = entries('aXYb');
  const place = { currentIndex: 2, positionMs: 700 };
  const next = { trackIds: ['a', 'b'], currentIndex: 1, positionMs: 0 };
  assertEquals(replaceSavedQueue(stored, place, next), {
    trackIds: [...'aXYb'],
    currentIndex: 2,
    positionMs: 700,
  });
  assertEquals(replaceSavedQueue(stored, place, { ...next, positionMs: 900 }), {
    trackIds: [...'aXYb'],
    currentIndex: 3,
    positionMs: 900,
  });
  assertEquals(
    replaceSavedQueue(entries('XY'), place, {
      trackIds: [],
      currentIndex: 0,
      positionMs: 0,
    }).trackIds,
    ['X', 'Y'],
  );
});

Deno.test('reordering a hidden current keeps its bookmark only when the new projection selects the submitted occurrence', () => {
  const stored = entries('aXb');
  const replaced = replaceSavedQueue(stored, {
    currentIndex: 1,
    positionMs: 700,
  }, {
    trackIds: ['b', 'a'],
    currentIndex: 0,
    positionMs: 0,
  });
  assertEquals(replaced, {
    trackIds: ['b', 'a', 'X'],
    currentIndex: 0,
    positionMs: 0,
  });
  const visible = visibleQueuePlace(
    entries(replaced.trackIds.join('')),
    replaced,
  );
  assertEquals(visible, { currentIndex: 0, positionMs: 0 });
  // The new fallback can even have the same song ID but be another occurrence.
  assertEquals(
    replaceSavedQueue(entries('abXaa'), {
      currentIndex: 2,
      positionMs: 700,
    }, {
      trackIds: ['a', 'a', 'b', 'a'],
      currentIndex: 1,
      positionMs: 0,
    }),
    {
      trackIds: ['a', 'a', 'b', 'X', 'a'],
      currentIndex: 1,
      positionMs: 0,
    },
  );
});

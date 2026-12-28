import { assertEquals, assertRejects } from '@std/assert';
import { createProgressMovement } from '../src/playback-progress.ts';

Deno.test('createProgressMovement: initial, restored and adopted baselines are not movement', () => {
  const tracker = createProgressMovement();
  for (const entryId of [1, 2]) {
    for (const userId of ['alice', 'bob']) {
      tracker.begin(entryId, userId, 600000);
      const facts = tracker.snapshot(600000)!;
      assertEquals([facts.entryId, facts.userId], [entryId, userId]);
      assertEquals(facts.moved, false);
      assertEquals(facts.capture(), false);
    }
  }
  tracker.begin(2, null, 600000);
  assertEquals(tracker.snapshot(700000), undefined);
});

Deno.test('createProgressMovement: audible movement queries do not consume, captures immediately advance baseline', () => {
  const tracker = createProgressMovement();
  tracker.begin(1, 'alice', 600000);
  assertEquals(tracker.snapshot(601000)!.moved, true);
  assertEquals(tracker.snapshot(601000)!.moved, true);
  assertEquals(tracker.snapshot(601000)!.capture(), true);
  assertEquals(tracker.snapshot(601000)!.capture(), false);
  assertEquals(tracker.snapshot(600000)!.capture(), true);
});

Deno.test('createProgressMovement: successful explicit same-offset seek/restart is captured only once', () => {
  const tracker = createProgressMovement();
  tracker.begin(1, 'alice', 0);
  tracker.explicit();
  assertEquals(tracker.snapshot(0)!.capture(), true);
  assertEquals(tracker.snapshot(0)!.capture(), false);
  tracker.explicit();
  assertEquals(tracker.snapshot(0)!.moved, true);
  assertEquals(tracker.snapshot(0)!.capture(), true);
});

Deno.test('createProgressMovement: explicit intent is known movement before a native cutoff resolves', async () => {
  const tracker = createProgressMovement();
  tracker.begin(1, 'alice', 600000);
  tracker.explicit();
  const receipt = Promise.withResolvers<number>();
  const facts = tracker.snapshot(receipt.promise)!;
  try {
    assertEquals(facts.moved, true);
    assertEquals(facts.capture(), true);
    assertEquals(tracker.snapshot(receipt.promise)!.moved, false);
  } finally {
    receipt.resolve(600000);
    await receipt.promise;
  }
});

for (const positionMs of [600000, 601000]) {
  Deno.test(`createProgressMovement: pending cutoff ${positionMs} is captured before it resolves and old identity survives publication`, async () => {
    const tracker = createProgressMovement();
    tracker.begin(1, 'alice', 600000);
    const receipt = Promise.withResolvers<number>();
    const old = tracker.snapshot(receipt.promise)!;
    const accepted = old.capture();
    assertEquals(tracker.snapshot(receipt.promise)!.moved, false);
    tracker.begin(2, 'bob', 1500000);
    receipt.resolve(positionMs);
    assertEquals(await accepted, positionMs !== 600000);
    assertEquals([old.entryId, old.userId], [1, 'alice']);
    assertEquals(tracker.snapshot(1500000)!.moved, false);
    assertEquals(
      old.capture(),
      false,
      'one immutable capture cannot be admitted twice',
    );
  });
}

for (const refinementMs of [1, 2, 50]) {
  Deno.test(`speaker pause refinement: reserved promise stays baseline after +${refinementMs}ms resolution and external observation`, async () => {
    const tracker = createProgressMovement();
    tracker.begin(1, 'alice', 6000);
    const receipt = Promise.withResolvers<number>();
    const exactMs = 6050 + refinementMs;
    const accepted = tracker.snapshot(receipt.promise)!.capture();
    assertEquals(tracker.snapshot(receipt.promise)!.moved, false);
    assertEquals(tracker.snapshot(receipt.promise)!.capture(), false);
    receipt.resolve(exactMs);
    assertEquals(await accepted, true);
    assertEquals(await receipt.promise, exactMs);
    // Private-row observations belong to the progress store, not this tracker.
    const external = { positionMs: 62000, isPlayed: false, changedAtMs: 123 };
    assertEquals(external.positionMs, 62000);
    assertEquals(tracker.snapshot(receipt.promise)!.moved, false);
    assertEquals(tracker.snapshot(receipt.promise)!.capture(), false);
    // Successful explicit same-offset seek is still a new occurrence of intent.
    tracker.explicit();
    assertEquals(tracker.snapshot(exactMs)!.capture(), true);
    assertEquals(tracker.snapshot(exactMs)!.capture(), false);
    // Actual playback after resume can capture movement normally.
    assertEquals(tracker.snapshot(exactMs + 1000)!.capture(), true);
    assertEquals(tracker.snapshot(exactMs + 1000)!.capture(), false);
  });
}

for (const explicit of [false, true]) {
  Deno.test(`createProgressMovement: rejected native receipt restores baseline for later valid movement (explicit=${explicit})`, async () => {
    const tracker = createProgressMovement();
    tracker.begin(1, 'alice', 600000);
    if (explicit) tracker.explicit();
    const receipt = Promise.withResolvers<number>();
    const accepted = tracker.snapshot(receipt.promise)!.capture();
    const checked = assertRejects(
      () => receipt.promise,
      Error,
      'cutoff failed',
    );
    const decision = explicit
      ? assertEquals(accepted, true, 'explicit movement is already known')
      : assertRejects(() => Promise.resolve(accepted), Error, 'cutoff failed');
    receipt.reject(new Error('cutoff failed'));
    await checked;
    await decision;
    const position = explicit ? 600000 : 601000;
    assertEquals(await tracker.snapshot(position)!.capture(), true);
    assertEquals(await tracker.snapshot(position)!.moved, false);
  });
}

Deno.test('createProgressMovement: natural completion forces a capture even at an unchanged unknown-length place', () => {
  const tracker = createProgressMovement();
  tracker.begin(1, 'alice', 600000);
  assertEquals(tracker.snapshot(600000, true)!.capture(), true);
  assertEquals(tracker.snapshot(600000)!.capture(), false);
});

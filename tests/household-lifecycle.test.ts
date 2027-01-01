import { assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  ActionFailure,
  actionProblem,
  closeHousehold,
  expectedRefusal,
  ownTimeout,
  restartReadFailure,
  sessionKey,
} from './household/lifecycle.ts';

Deno.test('household: assertions and unknown refusals count, known refusals and reported failures do not', () => {
  assertEquals(actionProblem(new Error('assertion failed')), true);
  assertEquals(actionProblem('unexpected throw'), true);
  for (
    const code of [
      'no_target',
      'target_unavailable',
      'playback_cancelled',
      'episode_not_downloaded',
      'queue_conflict',
    ]
  ) {
    assertEquals(expectedRefusal(409, code), true);
    assertEquals(actionProblem(new ActionFailure(409, code)), false);
  }
  assertEquals(actionProblem(new ActionFailure(409, 'unknown')), true);
  assertEquals(actionProblem(new ActionFailure(404, 'unknown')), true);
  assertEquals(actionProblem(new ActionFailure(400, 'no_target')), true);
  assertEquals(actionProblem(new ActionFailure(404, 'not_found')), false);
  assertEquals(actionProblem(new ActionFailure(500, 'internal', true)), false);
  assertEquals(actionProblem(new ActionFailure(0, 'no_answer', true)), false);
});

Deno.test('household: own restart interruption is expected, assertions remain problems', () => {
  const transport = new TypeError('fetch failed');
  assertEquals(actionProblem(restartReadFailure(transport, true)), false);
  assertEquals(actionProblem(restartReadFailure(transport, false)), true);
  assertEquals(
    actionProblem(restartReadFailure(new Error('assertion'), true)),
    true,
  );
});

Deno.test('household: browser cleanup closes every page then stops and joins ingress', async () => {
  const calls: string[] = [];
  const fail = new Error('first close');
  const cleanup = closeHousehold([
    {
      close() {
        calls.push('first');
        throw fail;
      },
    },
    {
      close() {
        calls.push('second');
        return Promise.resolve();
      },
    },
  ], {
    stop() {
      calls.push('stop');
      return Promise.resolve();
    },
    waitForExit() {
      calls.push('wait');
      return Promise.resolve();
    },
  });
  const error = await assertRejects(() => cleanup, AggregateError);
  assertEquals(error.errors, [fail]);
  assertEquals(calls, ['first', 'second', 'stop', 'wait']);
});

Deno.test('household: ingress exit is awaited even when stop fails', async () => {
  const fail = new Error('stop');
  let joined = false;
  const error = await assertRejects(() =>
    closeHousehold([], {
      stop() {
        return Promise.reject(fail);
      },
      waitForExit() {
        joined = true;
        return Promise.resolve();
      },
    }), AggregateError);
  assertEquals(error.errors, [fail]);
  assertEquals(joined, true);
});

Deno.test('household: a sign-in without a usable key fails, it does not go on without one', () => {
  // The server creates a session, so it answers 201.
  assertEquals(sessionKey('friend', 201, '{"key":"k"}'), 'k');
  for (
    const [status, text] of [
      [401, '{"error":{"code":"invalid_credentials"}}'],
      [401, '{"key":"k"}'],
      [201, '{}'],
      [201, '{"key":""}'],
      [201, '{"key":1}'],
      [502, 'bad gateway'],
    ] as const
  ) {
    assertThrows(
      () => sessionKey('friend', status, text),
      Error,
      `Sign-in of friend gave no key: ${status}`,
    );
  }
});

Deno.test('household: a deadline which passed while the driver stood still is its own', () => {
  const late = new DOMException('Signal timed out.', 'TimeoutError');
  // The session of 2026-12-31: 15.8 s, all of them on the disk of the driver.
  assertEquals(ownTimeout(late, 15_830, 15_830, 5000), true);
  assertEquals(ownTimeout(late, 7000, 2500, 5000), true);
  // Without the standstill the answer would have been late as well.
  assertEquals(ownTimeout(late, 5010, 0, 5000), false);
  assertEquals(ownTimeout(late, 9000, 3000, 5000), false);
  assertEquals(
    ownTimeout(new TypeError('refused'), 15_830, 15_830, 5000),
    false,
  );
});

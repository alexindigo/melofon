import { assertEquals, assertRejects } from '@std/assert';
import {
  ActionFailure,
  actionProblem,
  closeHousehold,
  expectedRefusal,
  restartReadFailure,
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

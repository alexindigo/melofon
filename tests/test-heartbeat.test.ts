import { assertEquals } from '@std/assert';
import { acquireHeartbeat } from '../src/heartbeat.ts';
import { observeHeartbeat } from './helpers/heartbeat.ts';

function needsNewTimer(): boolean {
  using observed = observeHeartbeat();
  using _lease = acquireHeartbeat();
  return observed.timers.size !== 0;
}

// Capture during test module evaluation, without importing the preload or a store.
const neededTimerAtLoad = needsNewTimer();

Deno.test('test process holds the shared heartbeat from module load', () => {
  assertEquals(neededTimerAtLoad, false);
  assertEquals(needsNewTimer(), false);
});

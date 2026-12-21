import { assertEquals } from '@std/assert';
import { ApiError } from '../web/src/protocol/errors.ts';
import { reportQueueCopy } from '../web/src/ui/components/queue-copy-feedback.ts';

Deno.test('queue copy reports terminal outcomes without a surviving menu', () => {
  const calls: unknown[] = [];
  const app = {
    setNotice: (text: string) => calls.push(text),
    reportError: (error: unknown) => calls.push(error),
  };
  const error = new Error('Copy failed.');
  reportQueueCopy(undefined, 'Bedroom', app);
  reportQueueCopy('applied', 'Bedroom', app);
  reportQueueCopy('conflict', 'Bedroom', app);
  reportQueueCopy({ error }, 'Bedroom', app);
  assertEquals(calls, [
    'Queue copied to Bedroom.',
    'The destination queue changed. Review the replacement again.',
    error,
  ]);
});

Deno.test('a surviving queue menu handles conflict and ordinary errors locally', () => {
  const calls: unknown[] = [];
  const app = {
    setNotice: (message: string) => calls.push(['notice', message]),
    reportError: (error: unknown) => calls.push(['error', error]),
  };
  const menu = {
    close: () => calls.push(['close']),
    conflict: (message: string) => calls.push(['conflict', message]),
    status: (message: string) => calls.push(['status', message]),
  };
  const noTarget = new ApiError(409, { code: 'no_target' });
  reportQueueCopy('conflict', 'Bedroom', app, menu);
  reportQueueCopy({ error: new Error('Copy failed.') }, 'Bedroom', app, menu);
  reportQueueCopy({ error: noTarget }, 'Bedroom', app, menu);
  reportQueueCopy('applied', 'Bedroom', app, menu);
  assertEquals(calls, [
    [
      'conflict',
      'The destination queue changed. Review the replacement again.',
    ],
    ['status', 'Copy failed.'],
    ['close'],
    ['error', noTarget],
    ['notice', 'Queue copied to Bedroom.'],
    ['close'],
  ]);
});

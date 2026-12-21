import { assertEquals } from '@std/assert';
import { noTargetPresentation } from '../web/src/ui/components/management-recovery.ts';

Deno.test('no output is shown as recovery only when the modal presents it', () => {
  assertEquals(noTargetPresentation(null), 'open-recovery');
  assertEquals(
    noTargetPresentation({ kind: 'speakers', needsSpeaker: true }),
    'recovering',
  );
  assertEquals(noTargetPresentation({ kind: 'players' }), 'notice');
  assertEquals(noTargetPresentation({ kind: 'speakers' }), 'notice');
});

import { consumer } from './helpers/consumer.ts';

Deno.test('episode queues survive production boot before the first scan', () =>
  consumer('episode-queue-boot-consumer.ts'));

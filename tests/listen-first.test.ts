import { consumer } from './helpers/consumer.ts';

Deno.test('a server listens before its first scan and keeps what only the scan can confirm', () =>
  consumer('listen-first-consumer.ts'));

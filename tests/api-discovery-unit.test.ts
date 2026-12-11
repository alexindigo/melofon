import { assertEquals } from '@std/assert';
import { withApiIdentity } from '../layers/melofon/discovery.ts';
import {
  mergeEvent,
  type PendingEvents,
  projectEvent,
} from '../layers/melofon/events.ts';

Deno.test('withApiIdentity adds API discovery separately from the build version', () => {
  assertEquals(withApiIdentity({ version: '0.1.0' }), {
    version: '0.1.0',
    api: { version: 1, features: [] },
  });
});

Deno.test('projectEvent uses the native allow-list and a single broad marker', () => {
  for (
    const name of [
      'update',
      'database',
      'pairing',
      'spotify',
      'lastfm',
      'future',
      'toString',
    ]
  ) assertEquals(projectEvent(name), undefined);
  assertEquals(projectEvent('volume', ['1']), {
    collection: 'players',
    change: { ids: ['1'], aspects: ['volume'] },
  });
  assertEquals(projectEvent('outputs', []), {
    collection: 'speakers',
    change: { ids: '*', aspects: [] },
  });
});

Deno.test('mergeEvent deduplicates ids and aspects and keeps aspects after going broad', () => {
  const pending: PendingEvents = new Map();
  mergeEvent(
    pending,
    'players',
    { ids: ['1', '2', '1'], aspects: ['list'] },
    2,
  );
  assertEquals(pending.get('players'), { ids: ['1', '2'], aspects: ['list'] });
  mergeEvent(pending, 'players', { ids: ['3'], aspects: ['volume'] }, 2);
  mergeEvent(
    pending,
    'players',
    { ids: ['3'], aspects: ['volume', 'state'] },
    2,
  );
  assertEquals(pending.get('players'), {
    ids: '*',
    aspects: ['list', 'volume', 'state'],
  });
});

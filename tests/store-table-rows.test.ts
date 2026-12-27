import { assertEquals } from '@std/assert';
import { createTableRows } from '../src/store/table-rows.ts';

Deno.test('table rows replace, read, put and remove independent committed values', () => {
  const rows = createTableRows<{ id: string; data: { value: string } }>(
    (row) => row.id,
  );
  const initial = [{ id: 'a', data: { value: 'loaded' } }];
  rows.load(initial);
  initial[0].data.value = 'caller mutation';
  assertEquals(rows.get('a'), { id: 'a', data: { value: 'loaded' } });
  const first = rows.get('a')!;
  first.data.value = 'get mutation';
  rows.all()[0].data.value = 'all mutation';
  assertEquals(rows.get('a')?.data.value, 'loaded');
  const next = { id: 'b', data: { value: 'put' } };
  rows.put(next);
  next.data.value = 'put mutation';
  assertEquals(rows.get('b')?.data.value, 'put');
  rows.remove('a');
  assertEquals(rows.get('a'), undefined);
  assertEquals(rows.all(), [{ id: 'b', data: { value: 'put' } }]);
  rows.load([]);
  assertEquals(rows.all(), []);
});

import { assertEquals } from '@std/assert';
import { wrapBoundaryTab } from '../web/src/ui/primitives/focus-boundary.ts';

Deno.test('wrapBoundaryTab owns only unhandled Tabs at the boundary', () => {
  const events: string[] = [];
  const first = { focus: () => events.push('first') };
  const last = { focus: () => events.push('last') };
  const tab = {
    key: 'Tab',
    shiftKey: false,
    defaultPrevented: false,
    preventDefault: () => events.push('prevent'),
  };
  wrapBoundaryTab(tab, first, first, last);
  wrapBoundaryTab(tab, last, null, last);
  wrapBoundaryTab({ ...tab, key: 'Escape' }, last, first, last);
  wrapBoundaryTab({ ...tab, defaultPrevented: true }, last, first, last);
  assertEquals(events, []);
  wrapBoundaryTab(tab, last, first, last);
  wrapBoundaryTab({ ...tab, shiftKey: true }, first, first, last);
  assertEquals(events, ['prevent', 'first', 'prevent', 'last']);
});

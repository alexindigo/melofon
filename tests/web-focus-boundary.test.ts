import { assertEquals } from '@std/assert';
import {
  boundaryStops,
  wrapBoundaryTab,
} from '../web/src/ui/primitives/focus-boundary.ts';

Deno.test('boundary stops follow visible sequential controls, including an added notice', () => {
  function candidate(
    { tabIndex = 0, disabled = false, inert = false, visible = true } = {},
  ) {
    return {
      tabIndex,
      focus() {},
      matches: () => disabled,
      closest: () => inert ? {} : null,
      checkVisibility: () => visible,
    };
  }
  const first = candidate();
  const last = candidate();
  const notice = candidate();
  const unavailable = [
    candidate({ tabIndex: -1 }),
    candidate({ disabled: true }),
    candidate({ inert: true }),
    candidate({ visible: false }),
  ];
  assertEquals(boundaryStops(unavailable), [undefined, undefined]);
  assertEquals(boundaryStops([...unavailable, first, last, ...unavailable]), [
    first,
    last,
  ]);
  assertEquals(boundaryStops([first, last, ...unavailable, notice]), [
    first,
    notice,
  ]);
});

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

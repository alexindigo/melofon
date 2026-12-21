import { assertEquals } from '@std/assert';
import { folderPageControls } from '../web/src/ui/components/folder-paging.ts';

Deno.test('folder paging keeps a way back when the directory shrinks', () => {
  assertEquals(folderPageControls({ offset: 2, limit: 2, total: 1 }, 0), {
    range: '0 of 1',
    previous: 0,
    next: undefined,
  });
  assertEquals(
    folderPageControls({ offset: 0, limit: 2, total: 1 }, 1),
    undefined,
  );
});

Deno.test('folder paging advances by displayed rows and not from an empty page', () => {
  assertEquals(folderPageControls({ offset: 0, limit: 2, total: 4 }, 2), {
    range: '1-2 of 4',
    previous: undefined,
    next: 2,
  });
  assertEquals(folderPageControls({ offset: 2, limit: 2, total: 4 }, 0), {
    range: '0 of 4',
    previous: 0,
    next: undefined,
  });
});

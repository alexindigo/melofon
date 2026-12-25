import { assertEquals } from '@std/assert';
import { rightsForRole } from '../layers/melofon/payloads.ts';

Deno.test('rightsForRole reports only the native API role-gated capabilities', () => {
  assertEquals(rightsForRole('user'), []);
  assertEquals(rightsForRole('admin').sort(), [
    'admin.events',
    'admin.hats',
    'admin.libraries',
    'admin.log',
    'admin.plugins',
    'admin.privatePlaylists',
    'admin.proposals',
    'admin.scans',
    'admin.serverDiagnostics',
    'admin.settings',
    'admin.users',
  ]);
});

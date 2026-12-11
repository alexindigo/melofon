import { assertEquals } from '@std/assert';
import { hasBodyBytes } from '../layers/melofon/json.ts';

Deno.test('hasBodyBytes checks actual bytes, not the presence of a stream', async () => {
  assertEquals(await hasBodyBytes(null), false);
  assertEquals(await hasBodyBytes(new Response(new Uint8Array(0)).body), false);
  assertEquals(await hasBodyBytes(new Response(' ').body), true);
});

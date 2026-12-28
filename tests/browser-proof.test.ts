import { assertEquals } from '@std/assert';
import { writeBrowserProof } from './helpers/browser-proof.ts';

Deno.test('browser proof does not write or serialize an unrequested receipt', () => {
  const writes: unknown[] = [];
  writeBrowserProof(undefined, [], (...args) => writes.push(args));
  assertEquals(writes, []);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  writeBrowserProof(undefined, cycle, (...args) => writes.push(args));
  assertEquals(writes, []);
});

Deno.test('browser proof writes exactly the explicitly requested receipt', () => {
  const writes: unknown[] = [];
  writeBrowserProof(
    '/requested/proof.json',
    [{ ok: true }],
    (...args) => writes.push(args),
  );
  assertEquals(writes, [[
    '/requested/proof.json',
    '[\n  {\n    "ok": true\n  }\n]\n',
  ]]);
});

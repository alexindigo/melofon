import { strict as assert } from 'node:assert';
import {
  raopFfiInternals,
  shutdownNativeLogging,
} from '../src/boots/raop-ffi.ts';

export async function proveProductionNativeLoad() {
  const expected = '/app/helper/raop/libmelofon_raop.so';
  try {
    const resolved = await Deno.realPath(raopFfiInternals.resolveLibPath());
    assert.equal(resolved, expected);
    // Unlike createFfiSpawn, this seam throws if dlopen or initialization fails.
    raopFfiInternals.loadLibrary();
    const maps = await Deno.readTextFile('/proc/self/maps');
    assert(
      maps.split('\n').some((line) => line.trimEnd().endsWith(` ${expected}`)),
      'The final-image RAOP library must be mapped in this process',
    );
    console.log(`PASS RAOP FFI load: resolved and mapped ${resolved}`);
  } finally {
    shutdownNativeLogging();
  }
}

if (import.meta.main) await proveProductionNativeLoad();

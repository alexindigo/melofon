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

async function checkRuntimePackages(path: string): Promise<void> {
  try {
    for await (const entry of Deno.readDir(path)) {
      assert(
        !/^(?:vite|rolldown|solid-js|@solidjs|@rolldown)(?:@|$)/.test(
          entry.name,
        ),
        `Unexpected frontend package in the runtime image: ${path}/${entry.name}`,
      );
      // Inspect package stores as well as visible symlinks, without following links.
      if (entry.isDirectory) {
        await checkRuntimePackages(`${path}/${entry.name}`);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function proveProductionWebBundle() {
  const denoDir = Deno.env.get('DENO_DIR');
  assert(denoDir, 'The runtime image must declare DENO_DIR');
  await checkRuntimePackages('/app/node_modules');
  await checkRuntimePackages(`${denoDir}/npm`);
  const webEntries = [];
  for await (const entry of Deno.readDir('/app/web')) {
    webEntries.push(entry.name);
  }
  assert.deepEqual(webEntries, ['dist']);
  const manifest: Record<string, { file: string; isEntry?: boolean }> = JSON
    .parse(
      await Deno.readTextFile('/app/web/dist/manifest.json'),
    );
  const html = await Deno.readTextFile('/app/web/dist/index.html');
  const entry = Object.values(manifest).find(({ isEntry, file }) =>
    isEntry && file.startsWith('_ui/assets/') && file.endsWith('.js') &&
    html.includes(`src="./${file}"`)
  );
  assert(
    entry,
    'Built index must reference a manifest-listed JavaScript entry',
  );
  console.log(
    'PASS WebUI: runtime contains only built frontend files and no build packages',
  );
}

if (import.meta.main) {
  await proveProductionNativeLoad();
  await proveProductionWebBundle();
}

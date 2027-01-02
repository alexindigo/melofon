// A limit by the wall clock runs out while the host stands still, before the
// answer can come. Requests and processes of a test use `hangGuard` instead.
import { assertEquals } from '@std/assert';

const wallClock = /\bAbortSignal\s*\.\s*timeout\b/;
const reasons: Record<string, string> = {
  'airplay-real-qualification.test.ts':
    'asks whether a real speaker is there; no answer in time means no',
  'api-hls.test.ts': "replaces the product's own limit",
  'hls-cache.test.ts': "replaces the product's own limit",
  'http-readiness.test.ts': 'compares hangGuard with the wall clock',
};

async function wallClockLimits(directory: URL, prefix = '') {
  const found: string[] = [];
  for await (const { name, isDirectory } of Deno.readDir(directory)) {
    const path = prefix + name;
    // Drives a real server for hours and measures how it answers.
    if (path === 'household') continue;
    const url = new URL(
      encodeURIComponent(name) + (isDirectory ? '/' : ''),
      directory,
    );
    if (isDirectory) found.push(...await wallClockLimits(url, `${path}/`));
    else if (name.endsWith('.ts')) {
      if (wallClock.test(await Deno.readTextFile(url))) found.push(path);
    }
  }
  return found.sort();
}

Deno.test('no request of a test is limited by the wall clock', async () => {
  assertEquals(
    await wallClockLimits(new URL('.', import.meta.url)),
    Object.keys(reasons).sort(),
    'use hangGuard() of helpers/http.ts, or give the reason here',
  );
});

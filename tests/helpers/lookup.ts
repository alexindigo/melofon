import { abortable } from '../../src/net-address.ts';
import type { Store } from '../../src/store/index.ts';
import { HANG_GUARD_MS, withinRunningTime } from './http.ts';

export const lookupManifest = (overrides: Record<string, unknown> = {}) => ({
  contract: 1,
  name: 'Fixture',
  version: '1.0.0',
  capabilities: [{
    id: 'cover',
    accepts: 'album',
    provides: ['album.image.front'],
    requires: [],
  }],
  network: { hosts: ['fixture.test', '*.images.test'], ratePerMinute: 600000 },
  settings: {
    type: 'object',
    properties: { behavior: { type: 'string', default: 'found' } },
  },
  ...overrides,
});
export async function lookupPlugin(
  root: string,
  code = `export default { cover() { return { candidates: [] }; } };`,
  id = 'fixture',
  manifest = lookupManifest(),
) {
  const dir = `${root}/${id}`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/manifest.json`, JSON.stringify(manifest));
  await Deno.writeTextFile(`${dir}/index.ts`, code);
  return dir;
}
/** Waits until a source has answered everything which it is asked without a
 * request, as after a change of its settings. Returns how many jobs are done. */
export async function settledLookups(
  runner: { afterScan(): Promise<void> },
  store: Store,
  plugin: string,
): Promise<number> {
  await runner.afterScan();
  await eventually(async () => {
    const { waiting, active } = await store.lookups.stats(plugin);
    return waiting + active === 0;
  });
  return (await store.lookups.stats(plugin)).done;
}
/** Waits for an outcome of the lookup queue. The guard also ends a check which
 * itself never answers. */
export async function eventually(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = HANG_GUARD_MS,
) {
  try {
    await withinRunningTime(timeoutMs, async (signal) => {
      while (!await abortable(Promise.resolve(fn()), signal)) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        signal.throwIfAborted();
      }
    });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'TimeoutError')) {
      throw error;
    }
    throw new Error('Timed out waiting for lookup outcome', { cause: error });
  }
}

/** A server has one scanner. Before a test scans the same store beside it, that
 * one has to be done, or both add the same songs. */
export function scansEnded(
  read: () => Promise<{
    scan: {
      isScanning: boolean;
      queued: unknown;
      lastScanEndedAtMs: number | null;
    };
  }>,
): Promise<void> {
  return eventually(async () => {
    const { scan } = await read();
    return !scan.isScanning && !scan.queued && scan.lastScanEndedAtMs !== null;
  });
}

/** What the place watch has to report, as rule and person. A save which went to
 * the friend changes a place which nobody touched, and is missing at the
 * admin's paused player. `again` steps back at a restart, while the admin hears
 * a finished episode once more. */
const ALARMS: Record<string, string[]> = {
  drop: ['pause admin'],
  other: ['nobody friend', 'pause admin'],
  old: ['pause admin'],
  historical: ['nobody admin'],
  again: ['restart admin'],
};
export const PLACE_FAULTS = Object.keys(ALARMS);
export type PlaceFault = {
  mode: string;
  user: string;
  episode: string;
  player: string;
  key: string;
  other: string;
};
export type PauseView = {
  id: string;
  episode: string | null;
  state: string;
  positionMs: number;
};

export function pauseFaultMatches(
  fault: PlaceFault,
  user: string,
  episode: string,
  positionMs: number,
  player: PauseView | null,
) {
  return fault.user === user && fault.episode === episode &&
    player?.id === fault.player && player.episode === episode &&
    player.state === 'paused' && player.positionMs === positionMs;
}
/** The other process polls for this file: it must never see half of it. */
export async function publishJson(
  path: string,
  value: unknown,
  io: {
    write(path: string, text: string): Promise<void>;
    rename(from: string, to: string): Promise<void>;
  } = { write: Deno.writeTextFile, rename: Deno.rename },
) {
  await io.write(`${path}.new`, JSON.stringify(value));
  await io.rename(`${path}.new`, path);
}
export async function claimPlaceFault(
  path: string,
  accept: (fault: PlaceFault) => boolean | Promise<boolean>,
  io = { read: Deno.readTextFile, remove: Deno.remove },
): Promise<PlaceFault | undefined> {
  const fault = await io.read(path).then(JSON.parse).catch(() => null);
  if (!fault || !await accept(fault)) return;
  const removed = await io.remove(path).then(() => true, (error) => {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  });
  if (removed) return fault;
}
/** The save which claimed the fault. The receipt tells that its effect is there,
 * which for a dropped save is that nothing happens. */
export async function saveWithFault<R extends { positionMs: number }>(
  fault: PlaceFault,
  { user, episode, row }: { user: string; episode: string; row: R },
  save: (user: string, episode: string, row: R) => Promise<R>,
  receipt: () => Promise<void>,
): Promise<R> {
  const saved = fault.mode === 'drop' ? row : await save(
    fault.mode === 'other' ? fault.other : user,
    episode,
    ['old', 'again'].includes(fault.mode) ? { ...row, positionMs: 0 } : row,
  );
  await receipt();
  return saved;
}

/** A fault is only noticed if exactly its own alarms come, each once. */
export function createFaultCheck(mode: string, episode: string) {
  const missing = new Set(ALARMS[mode]);
  return {
    isOwn: (finding: { rule: string; person: string; episode: string }) =>
      finding.episode === episode &&
      missing.delete(`${finding.rule} ${finding.person}`),
    missing: () => [...missing],
  };
}

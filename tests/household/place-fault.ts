export const PLACE_FAULTS = ['drop', 'other', 'old', 'historical'];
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

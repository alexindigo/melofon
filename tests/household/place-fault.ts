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
export async function claimPlaceFault(
  path: string,
  accept: (fault: PlaceFault) => boolean | Promise<boolean>,
  io = { read: Deno.readTextFile, remove: Deno.remove },
): Promise<PlaceFault | undefined> {
  const fault = await io.read(path).then(JSON.parse, () => null);
  if (!fault || !await accept(fault)) return;
  const removed = await io.remove(path).then(() => true, (error) => {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  });
  if (removed) return fault;
}

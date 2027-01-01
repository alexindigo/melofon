// External observations only. Unknown ownership is a skipped comparison.
import { PLACE_FAULTS } from './place-fault.ts';

export type Place = { positionMs: number; isPlayed: boolean };
export type PlacePlayer = {
  id: string;
  episode: string | null;
  positionMs: number;
  durationMs?: number;
  state: string;
};
export type PlaceReading = {
  places: Record<string, Record<string, Place>>;
  players: PlacePlayer[];
};
export type PlaceAction = {
  person: string;
  player?: string;
  episode?: string;
  kind: 'start' | 'resume' | 'reset' | 'pause' | 'browser' | 'unknown';
};
/** Why these options would run a session whose places nobody watches. */
export function placeSetupFault(args: string[]): string | undefined {
  const asked = args.filter((arg) => arg.startsWith('--place'));
  if (!asked.length) return;
  const known = [
    '--place',
    ...PLACE_FAULTS.map((mode) => `--place-fault=${mode}`),
  ];
  const unknown = asked.find((arg) => !known.includes(arg));
  if (unknown) return `${unknown} is not one of ${known.join(', ')}`;
  if (!asked.includes('--place')) return 'A place fault needs --place';
  if (!args.includes('--podcasts')) return '--place needs --podcasts';
  if (args.includes('--qualify')) {
    return '--qualify plays no episodes; --place would watch nothing';
  }
}

/** An episode counts as played a little before its end, but only the end is
 * saved with its full length, give or take the rounding. */
export function heardToEnd(place: Place, durationMs: number | undefined) {
  return place.isPlayed && durationMs !== undefined &&
    place.positionMs >= durationMs - 1;
}

export function createPlaceWatch() {
  const counts = Object.fromEntries(
    ['nobody', 'restart', 'pause'].map((
      rule,
    ) => [rule, { comparisons: 0, skipped: 0, alarms: 0 }]),
  );
  const owners = new Map<string, string>();
  const touched = new Set<string>();
  const resets = new Set<string>();
  const pauses = new Set<string>();
  /** Players which a person has started or moved since they were last seen. */
  const moved = new Set<string>();
  /** Players on which a person hears again what the saved place is already
   * past. It stays there until the first save of the new hearing. */
  const again = new Map<string, { heard: string; place: Place }>();
  let departed = new Set<string>();
  let browserPerson = '';
  const actions: PlaceAction[] = [];
  let previous: PlaceReading | undefined;
  let restart: 'SIGTERM' | 'SIGKILL' | undefined;
  const key = (person: string, episode: string) => `${person}/${episode}`;
  function action(a: PlaceAction) {
    if (a.kind === 'browser') browserPerson = a.person;
    if (a.kind === 'unknown' && !a.player) browserPerson = '';
    actions.push(a);
    if (a.episode) touched.add(key(a.person, a.episode));
    if (a.player) {
      const owner = owners.get(a.player);
      if (['start', 'reset', 'unknown'].includes(a.kind)) {
        resets.add(owner ?? a.person);
        resets.add(a.person);
      }
      if (a.kind === 'start' || (a.kind === 'resume' && !owner)) {
        owners.set(a.player, a.person);
      }
      if (a.kind === 'pause') pauses.add(a.player);
      if (a.kind === 'start' || a.kind === 'reset') moved.add(a.player);
    }
  }
  function followAgain(now: PlaceReading) {
    for (const { id, episode, positionMs, durationMs } of now.players) {
      const owner = owners.get(id);
      const place = owner && episode ? now.places[owner]?.[episode] : undefined;
      const prior = previous?.players.find((p) => p.id === id);
      const started = moved.delete(id);
      const heard = place ? key(owner!, episode!) : '';
      const old = again.get(id);
      if (
        old && (old.heard !== heard ||
          old.place.positionMs !== place!.positionMs ||
          old.place.isPlayed !== place!.isPlayed)
      ) again.delete(id);
      if (!place || positionMs >= place.positionMs) continue;
      // Its turn has come once more, after another one or right after its end.
      const repeated = prior?.episode !== episode
        ? place.isPlayed
        : positionMs < prior.positionMs && heardToEnd(place, durationMs);
      if (started || repeated) again.set(id, { heard, place });
    }
  }
  /** What a restart has to keep: the saved place, or how far a person was who
   * hears the episode again. */
  function kept(person: string, episode: string, before: Place) {
    return Math.min(
      before.positionMs,
      ...(previous?.players ?? []).filter(({ id }) =>
        again.get(id)?.heard === key(person, episode)
      ).map(({ positionMs }) => positionMs),
    );
  }
  function read(now: PlaceReading, ambiguous = false) {
    const findings: {
      rule: string;
      person: string;
      episode: string;
      before: Place;
      after: Place;
      actions: PlaceAction[];
    }[] = [];
    const active = new Set<string>();
    const prior = previous?.players ?? [];
    function unknownEpisode(episode: string) {
      return [...now.players, ...prior].some((p) =>
        p.episode === episode && !owners.has(p.id)
      );
    }
    const departing = new Set<string>();
    for (const player of prior) {
      const owner = owners.get(player.id);
      if (!owner || !player.episode) continue;
      touched.add(key(owner, player.episode));
      if (
        now.players.find((p) => p.id === player.id)?.episode !== player.episode
      ) departing.add(key(owner, player.episode));
    }
    for (const player of now.players) {
      const owner = owners.get(player.id);
      if (owner && player.episode) {
        touched.add(key(owner, player.episode));
        if (player.state === 'playing') active.add(key(owner, player.episode));
      }
    }
    function compare(
      rule: string,
      person: string,
      episode: string,
      before: Place,
      after: Place,
      bad: boolean,
      skip = ambiguous,
    ) {
      if (skip) {
        counts[rule].skipped++;
        return;
      }
      counts[rule].comparisons++;
      if (bad) {
        counts[rule].alarms++;
        findings.push({
          rule,
          person,
          episode,
          before,
          after,
          actions: [...actions],
        });
      }
    }
    for (const [person, episodes] of Object.entries(now.places)) {
      for (const [episode, after] of Object.entries(episodes)) {
        const before = previous?.places[person]?.[episode];
        if (!before) continue;
        const changed = before.positionMs !== after.positionMs ||
          before.isPlayed !== after.isPlayed;
        const unknown = unknownEpisode(episode);
        compare(
          'nobody',
          person,
          episode,
          before,
          after,
          !touched.has(key(person, episode)) && changed,
          ambiguous || unknown || resets.has(person) ||
            browserPerson === person,
        );
        if (restart) {
          const tolerance = restart === 'SIGKILL' ? 15000 : 0;
          const playing = active.has(key(person, episode)) ||
            previous?.players.some((p) =>
              p.episode === episode &&
              p.state === 'playing' && owners.get(p.id) === person
            );
          compare(
            'restart',
            person,
            episode,
            before,
            after,
            after.positionMs < kept(person, episode, before) - tolerance ||
              (!playing &&
                (after.positionMs > before.positionMs ||
                  after.isPlayed !== before.isPlayed)),
            ambiguous || unknown || resets.has(person),
          );
        }
      }
    }
    for (const player of now.players) {
      if (!player.episode || player.state === 'playing') continue;
      const owner = owners.get(player.id);
      if (!owner) {
        counts.pause.skipped++;
        continue;
      }
      const after = now.places[owner]?.[player.episode];
      const old = previous?.players.find((p) => p.id === player.id);
      // An unmoved paused player must not overwrite a newer private place.
      const moved = pauses.has(player.id) && old?.episode === player.episode &&
        (old.state === 'playing' || old.positionMs !== player.positionMs);
      const stable = old?.episode === player.episode &&
        old.state !== 'playing' &&
        old.positionMs === player.positionMs && !actions.length;
      if (after && (moved || stable)) {
        const before = previous?.places[owner]?.[player.episode] ?? after;
        compare(
          'pause',
          owner,
          player.episode,
          before,
          after,
          moved
            ? after.positionMs !== player.positionMs
            : after.positionMs !== before.positionMs ||
              after.isPlayed !== before.isPlayed,
          ambiguous || unknownEpisode(player.episode) ||
            browserPerson === owner ||
            active.has(key(owner, player.episode)) ||
            // Another player's departure may still save its own position here.
            !moved &&
              [departing, departed].some((left) =>
                left.has(key(owner, player.episode!))
              ) ||
            now.players.some((other) =>
              other.id !== player.id &&
              other.episode === player.episode && owners.get(other.id) === owner
            ),
        );
      } else counts.pause.skipped++;
    }
    if (ambiguous) return findings;
    touched.clear();
    // The departure can be read before its queued save. Carry only that
    // observed transition into the next interval, never a time-based lease.
    for (const place of departing) touched.add(place);
    departed = departing;
    followAgain(now);
    previous = now;
    actions.length = 0;
    resets.clear();
    pauses.clear();
    restart = undefined;
    return findings;
  }
  return {
    action,
    read,
    counts,
    /** Whether the next reading reports a change of this place which nobody
     * made: no player is there, and no departure or action explains it. */
    wouldReport: (person: string, episode: string) =>
      previous?.places[person]?.[episode] !== undefined &&
      !previous.players.some((player) => player.episode === episode) &&
      !touched.has(key(person, episode)) && !resets.has(person) &&
      browserPerson !== person,
    /** Zero means that the session proves nothing about places. */
    compared: () =>
      Object.values(counts).reduce((sum, rule) => sum + rule.comparisons, 0),
    disabled: {
      backwards:
        'withdrawn after two false alarms: natural replay and delayed Previous save',
    },
    restarting(signal: 'SIGTERM' | 'SIGKILL') {
      restart = signal;
    },
  };
}

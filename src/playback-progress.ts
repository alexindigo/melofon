type Position = number | Promise<number>;
type Place = Readonly<{ positionMs: number; explicit: number }>;
type Baseline = Readonly<{
  position: Position;
  explicit: number;
  resolved: Place | Promise<Place>;
}>;
type Occurrence = {
  entryId: number;
  userId: string;
  explicit: number;
  baseline: Baseline;
};

export interface ProgressMovementFacts {
  readonly entryId: number;
  readonly userId: string;
  readonly moved: boolean | Promise<boolean>;
  capture(): boolean | Promise<boolean>;
}

/** Playback owns movement per occurrence/owner, independently of private PUTs.
 * Snapshots retain the outgoing occurrence even after the next one is published. */
export function createProgressMovement() {
  let current: Occurrence | undefined;
  function begin(entryId: number, userId: string | null, positionMs: number) {
    current = userId
      ? {
        entryId,
        userId,
        explicit: 0,
        baseline: {
          position: positionMs,
          explicit: 0,
          resolved: { positionMs, explicit: 0 },
        },
      }
      : undefined;
  }
  function explicit() {
    if (current) current.explicit++;
  }
  function snapshot(position: Position, naturalEnd = false) {
    if (!current) return;
    const occurrence = current;
    const before = occurrence.baseline;
    const intent = occurrence.explicit;
    function differs(place: Place, positionMs: number) {
      return intent !== place.explicit || positionMs !== place.positionMs;
    }
    function qualifies(baseline: Baseline) {
      return naturalEnd || intent > baseline.explicit
        ? true
        : position === baseline.position && intent === baseline.explicit
        ? false
        : typeof position === 'number' &&
            !(baseline.resolved instanceof Promise)
        ? differs(baseline.resolved, position)
        : Promise.all([baseline.resolved, position]).then((
          [place, positionMs],
        ) => differs(place, positionMs));
    }
    const moved = qualifies(before);
    // The core owns the rejection's report and ordering. Observe it here too:
    // callers can retain/query a snapshot without ever capturing it.
    if (moved instanceof Promise) void moved.catch(() => {});
    let captured = false;
    function capture() {
      if (captured) return false;
      captured = true;
      const before = occurrence.baseline;
      const accepted = qualifies(before);
      if (accepted === false) return false;
      // Reserve this cutoff immediately, not after its receipt. On failure the
      // next comparison recovers the preceding baseline, including its intent.
      occurrence.baseline = {
        position,
        explicit: intent,
        resolved: typeof position === 'number'
          ? { positionMs: position, explicit: intent }
          : position.then(
            (positionMs) => ({ positionMs, explicit: intent }),
            () => before.resolved,
          ),
      };
      return accepted;
    }
    return Object.freeze({
      entryId: occurrence.entryId,
      userId: occurrence.userId,
      moved,
      capture,
    });
  }
  return { begin, explicit, snapshot };
}

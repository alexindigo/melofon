// Only queue-held, household-safe source facts live here. No URLs, pixels,
// registry knowledge or persistence: composition supplies queues and invalidation.
import type { ArtworkDescription, ArtworkRef } from './artwork.ts';
import type { Notify } from './notify.ts';
import type { Log } from './logging.ts';

export interface ArtworkQueue {
  playerId: number;
  currentEntryId: number | null;
  items: readonly {
    id: number;
    facts:
      | { kind: 'song'; song: { id: string } }
      | { kind: 'episode'; channelId: string }
      | { kind: 'web' };
  }[];
}
type HeldRef = { kind: 'song' | 'podcast'; id: string };
type Selection = { ref: HeldRef; players: number[] };
const key = (ref: ArtworkRef) => `${ref.kind}:${ref.id}`;

/** Current references across all players precede all other held references. */
export function queueArtworkReferences(
  queues: readonly ArtworkQueue[],
): Selection[] {
  const held = new Map<string, Selection>();
  function select(queue: ArtworkQueue, current: boolean) {
    for (const item of queue.items) {
      if ((item.id === queue.currentEntryId) !== current) continue;
      const ref: HeldRef | null = item.facts.kind === 'song'
        ? { kind: 'song', id: item.facts.song.id }
        : item.facts.kind === 'episode'
        ? { kind: 'podcast', id: item.facts.channelId }
        : null;
      if (!ref) continue;
      let selected = held.get(key(ref));
      if (!selected) held.set(key(ref), selected = { ref, players: [] });
      if (!selected.players.includes(queue.playerId)) {
        selected.players.push(queue.playerId);
      }
    }
  }
  for (const queue of queues) select(queue, true);
  for (const queue of queues) select(queue, false);
  return [...held.values()];
}

/** Missing and unknown are known results, distinct from never described. */
export function artworkDescriptionsEqual(
  left: ArtworkDescription,
  right: ArtworkDescription,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind !== 'image' || right.kind !== 'image') return true;
  const a = left.descriptor, b = right.descriptor;
  return a.sourceHash === b.sourceHash && a.version === b.version &&
    a.sourceKind === b.sourceKind && a.width === b.width &&
    a.height === b.height && a.mime === b.mime &&
    (a.thumbHash ?? null) === (b.thumbHash ?? null) &&
    (a.dominantColor ?? null) === (b.dominantColor ?? null);
}

function copy(value: ArtworkDescription): ArtworkDescription {
  return value.kind === 'image'
    ? { kind: 'image', descriptor: { ...value.descriptor } }
    : { kind: value.kind };
}
type First = ReturnType<typeof Promise.withResolvers<ArtworkDescription>>;
interface Held {
  ref: HeldRef;
  players: number[];
  value?: ArtworkDescription;
  running: boolean;
  first?: First;
}

export function createArtworkViews(options: {
  describePage(
    refs: readonly ArtworkRef[],
    options?: { stored?: (done: Promise<void>) => void },
  ): Promise<ArtworkDescription[]>;
  changed(players: number[]): void;
  log: Log;
}) {
  const held = new Map<string, Held>();
  const pending = new Set<Held>();
  const checking = new Set<Held>();
  const standalone = new Map<
    Promise<ArtworkDescription[]>,
    ReturnType<typeof Promise.withResolvers<ArtworkDescription[]>>
  >();
  /** Changes which are told already to whoever asks, and to all once stored. */
  const announcing = new Set<Promise<void>>();
  let closed = false;
  let running: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  const closedError = () =>
    new DOMException('Artwork views are closed', 'AbortError');

  function retained(entry: Held): boolean {
    return held.get(key(entry.ref)) === entry;
  }
  function rejectFirst(entry: Held, error: unknown) {
    entry.first?.reject(error);
    entry.first = undefined;
  }
  async function describe(entries: Held[]) {
    const changed = new Set<number>();
    let stored = Promise.resolve();
    try {
      const values = await options.describePage(
        entries.map((entry) => entry.ref),
        { stored: (done) => stored = done },
      );
      entries.forEach((entry, i) => {
        const value = copy(values[i]);
        if (!closed && retained(entry)) {
          if (entry.value && !artworkDescriptionsEqual(entry.value, value)) {
            entry.players.forEach((id) => changed.add(id));
          }
          entry.value = value;
        }
        entry.first?.resolve(value);
        entry.first = undefined;
      });
    } catch (error) {
      if (!closed) options.log.event('artwork_facts_failed', { error });
      entries.forEach((entry) => rejectFirst(entry, error));
    } finally {
      entries.forEach((entry) => {
        entry.running = false;
        checking.delete(entry);
      });
    }
    // Know the whole completed page before listeners can start a refetch.
    if (closed || !changed.size) return;
    const announced = stored.then(() => {
      if (!closed) options.changed([...changed]);
    }).finally(() => announcing.delete(announced));
    announcing.add(announced);
  }
  async function drain() {
    while (!closed && pending.size) {
      const entries = [...pending].slice(0, 25);
      for (const entry of entries) {
        pending.delete(entry);
        entry.running = true;
        checking.add(entry);
      }
      await describe(entries);
    }
  }
  function start() {
    if (closed || !pending.size) return;
    running ??= Promise.resolve().then(drain).finally(() => {
      running = undefined;
      start();
    });
  }
  function schedule(entry: Held) {
    if (closed) return;
    pending.add(entry);
    start();
  }
  function followQueues(
    readQueues: () => readonly ArtworkQueue[],
    notify: Pick<Notify, 'subscribe'>,
  ) {
    if (closed) throw closedError();
    unsubscribe?.();
    function update() {
      if (closed) return;
      const selected = queueArtworkReferences(readQueues());
      const wanted = new Set(selected.map(({ ref }) => key(ref)));
      for (const [id, entry] of held) {
        if (wanted.has(id)) continue;
        held.delete(id);
        entry.players = [];
        // A caller already waiting for its first result is still owed it.
        if (!entry.first) pending.delete(entry);
      }
      for (const { ref, players } of selected) {
        const previous = held.get(key(ref));
        if (previous) previous.players = players;
        else {
          const entry: Held = { ref, players, running: false };
          held.set(key(ref), entry);
          schedule(entry);
        }
      }
      // An upcoming reference may have become current while an earlier page
      // was blocked. Reorder already-waiting work without requesting new checks.
      const waiting = new Set(pending);
      pending.clear();
      for (const { ref } of selected) {
        const entry = held.get(key(ref))!;
        if (waiting.has(entry)) pending.add(entry);
      }
      for (const entry of waiting) {
        if (!retained(entry)) pending.add(entry);
      }
    }
    unsubscribe = notify.subscribe((types) => {
      if (types.some((type) => ['queue', 'player', 'players'].includes(type))) {
        update();
      }
    });
    update();
  }
  function first(entry: Held): Promise<ArtworkDescription> {
    if (!entry.first) {
      entry.first = Promise.withResolvers<ArtworkDescription>();
      if (!entry.running) schedule(entry);
    }
    return entry.first.promise;
  }
  async function lastKnown(
    refs: readonly ArtworkRef[],
  ): Promise<ArtworkDescription[]> {
    if (closed) throw closedError();
    // Capture every warm value before starting or awaiting any disk work.
    const values = refs.map((ref) => {
      const entry = held.get(key(ref));
      if (!entry) return undefined;
      if (!entry.value) return first(entry);
      const value = copy(entry.value);
      schedule(entry);
      return Promise.resolve(value);
    });
    const unheld = new Map<string, ArtworkRef>();
    refs.forEach((ref, i) => {
      if (!values[i]) unheld.set(key(ref), ref);
    });
    if (unheld.size) {
      const page = [...unheld.values()];
      const indexes = new Map(page.map((ref, i) => [key(ref), i]));
      const work = options.describePage(page);
      const described = Promise.withResolvers<ArtworkDescription[]>();
      standalone.set(work, described);
      void work.then(described.resolve, described.reject).finally(() => {
        standalone.delete(work);
      });
      refs.forEach((ref, i) => {
        if (!values[i]) {
          values[i] = described.promise.then((found) =>
            found[indexes.get(key(ref))!]
          );
        }
      });
    }
    return (await Promise.all(values)).map((value) => copy(value!));
  }
  async function idle() {
    while (running || standalone.size || announcing.size) {
      await Promise.all([running, ...standalone.keys(), ...announcing]);
    }
  }
  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    unsubscribe?.();
    unsubscribe = undefined;
    const error = closedError();
    for (const caller of standalone.values()) caller.reject(error);
    for (const entry of new Set([...held.values(), ...pending, ...checking])) {
      rejectFirst(entry, error);
    }
    pending.clear();
    held.clear();
    closing = Promise.all([
      running,
      Promise.allSettled(standalone.keys()),
    ]).then(() => {});
    return closing;
  }
  return { followQueues, lastKnown, idle, close };
}

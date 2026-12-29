/** The object is the identity of a row: a song can be in a list twice. */
export type Entry = { readonly id: string };
/** An entry goes above or below another one, to the top, or away. */
type Edit = { entry: Entry; beside?: Entry; below?: boolean; next?: 'next' };

/** Does what a person does with a list one after the other, each once the
 * save or read before it is done. The list after an own save is known, so any
 * other list comes from somebody else: then nothing which waits is done, or
 * if an ID means one entry, only what still has its entry and neighbor. */
export function createListEdits(ports: {
  unique?: boolean;
  shown(): { items: readonly Entry[]; total: number } | null;
  settled(): boolean;
  /** Saves and reads the list again. Without `to`, the entry is removed.
   * Undefined: the list was another one by then, once more. */
  save(from: number, to?: number, next?: 'next'): Promise<boolean | undefined>;
  changed(): void;
  /** Everything is done. */
  idle?(): void;
}) {
  let entries: Entry[] = [];
  let expected = entries; // after the last save
  let planned = entries; // after everything which waits
  let waiting: Edit[] = [];
  let total = 0; // with the rows which are not loaded
  let running: Edit | undefined;

  /** Is the shown list one of those it may be? */
  function follow(...likely: Entry[][]) {
    const { items, total: now } = ports.shown() ?? { items: [], total: 0 };
    const known = likely.find((list) =>
      now - total === list.length - entries.length &&
      list.every(({ id }, i) => id === items[i]?.id)
    );
    const added = items.slice(known?.length ?? 0).map(({ id }) =>
      ports.unique && entries.find((entry) => entry.id === id) || { id }
    );
    [entries, expected, planned] = [known, known && expected, known && planned]
      .map((list) => [...list ?? [], ...added]);
    if (!known) replan();
    total = now;
  }
  /** What waits goes on from the shown list, if it still can. */
  function replan() {
    expected = planned = running && place(entries, running) || entries;
    // Somebody else has removed an entry already? That was wanted.
    const lost = waiting.splice(0).filter((edit) => !plan(edit))
      .some(({ beside }) => beside || !ports.unique);
    if (lost) ports.changed();
  }
  /** Undefined if the entry or its neighbor is gone. */
  function place(list: Entry[], { entry, beside, below, next }: Edit) {
    const rest = list.filter((other) => other !== entry);
    if (rest.length === list.length) return;
    if (!beside) return rest;
    const at = next ? 0 : rest.indexOf(beside);
    if (at >= 0) return rest.toSpliced(below ? at + 1 : at, 0, entry);
  }
  function plan(edit: Edit) {
    const list = place(planned, edit);
    if (list) waiting.push(edit);
    return list && (planned = list);
  }
  function add(edit: Edit) {
    if (plan(edit)) void resume();
  }
  function at(row: number): Entry {
    follow(entries, expected);
    return entries[row];
  }
  async function resume(): Promise<void> {
    follow(entries, expected);
    while (!running && ports.settled() && waiting.length) {
      const edit = running = waiting.shift()!;
      expected = place(entries, edit)!;
      const from = entries.indexOf(edit.entry);
      const to = edit.beside && expected.indexOf(edit.entry);
      const saved = from === to || await ports.save(from, to, edit.next);
      running = undefined;
      if (saved === undefined) waiting.unshift(edit);
      if (saved === false) waiting = [];
      follow(...saved ? [expected, entries] : [entries]);
      if (!saved) replan();
    }
    if (!running && !waiting.length) ports.idle?.();
  }

  return {
    at,
    move(entry: Entry, row: number, next?: 'next') {
      const from = entries.indexOf(entry);
      if (from < 0 || !entries[row]) return ports.changed();
      // The row itself may wait for its removal.
      const beside = planned.includes(entries[row])
        ? entries[row]
        : planned[row] ?? planned.at(-1);
      add({ entry, beside, below: from < row, next });
    },
    step(row: number, by: number) {
      const entry = at(row);
      const beside = planned[planned.indexOf(entry) + by];
      if (beside) add({ entry, beside, below: by > 0 });
    },
    remove: (row: number) => add({ entry: at(row) }),
    resume,
  };
}

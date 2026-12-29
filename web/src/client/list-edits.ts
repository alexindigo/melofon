/** The object is the identity of a row: a song can be in a list twice. */
export type Entry = { readonly id: string };

/** Does what a person does with a list one after the other, each once the
 * save or read before it is done. The list after an own save is known, so any
 * other list comes from somebody else: then nothing which waits is done. */
export function createListEdits(ports: {
  shown(): { items: readonly Entry[]; total: number } | null;
  settled(): boolean;
  /** Saves and reads the list again. Without `to`, the entry is removed. */
  save(from: number, to?: number): Promise<boolean>;
  changed(): void;
}) {
  let entries: Entry[] = [];
  let expected = entries; // after the last save
  let planned = entries; // after everything which waits
  let waiting: [from: number, to?: number][] = [];
  let partial = false;
  let saving = false;

  /** Is the shown list one of those it may be? */
  function follow(...likely: Entry[][]) {
    const { items, total } = ports.shown() ?? { items: [], total: 0 };
    const known = likely.find((list) =>
      (partial || list.length === items.length) &&
      list.every(({ id }, i) => id === items[i]?.id)
    );
    const added = items.slice(known?.length ?? 0).map(({ id }) => ({ id }));
    if (!known && waiting.splice(0).length) ports.changed();
    [entries, expected, planned] = [known, known && expected, known && planned]
      .map((list) => [...list ?? [], ...added]);
    partial = entries.length < total;
  }
  function edit(list: Entry[], from: number, to?: number) {
    const rest = list.toSpliced(from, 1);
    return to === undefined ? rest : rest.toSpliced(to, 0, list[from]);
  }
  function add(from: number, to?: number) {
    if (!planned[from] || from === to || !planned[to ?? from]) return;
    planned = edit(planned, from, to);
    waiting.push([from, to]);
    void resume();
  }
  function at(row: number): Entry {
    follow(entries, expected);
    return entries[row];
  }
  async function resume(): Promise<void> {
    follow(entries, expected);
    while (!saving && ports.settled() && waiting.length) {
      const [from, to] = waiting.shift()!;
      expected = edit(entries, from, to);
      saving = true;
      const saved = await ports.save(from, to);
      if (!saved) waiting = [];
      follow(...saved ? [expected, entries] : [entries]);
      if (!saved) expected = planned = entries;
      saving = false;
    }
  }

  return {
    at,
    move(entry: Entry, row: number) {
      const from = entries.indexOf(entry);
      if (from < 0) return ports.changed();
      if (from === row) return;
      const rest = planned.filter((other) => other !== entry);
      const target = rest.indexOf(entries[row]);
      const to = target < 0 ? row : target + (from < row ? 1 : 0);
      add(planned.indexOf(entry), Math.min(to, rest.length));
    },
    step(row: number, by: number) {
      const from = planned.indexOf(at(row));
      add(from, from + by);
    },
    remove: (row: number) => add(planned.indexOf(at(row))),
    resume,
  };
}

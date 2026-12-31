/** A long computation keeps the whole server from doing anything else. Awaited
 * after each of its items, this lets the others in after so many of them. */
export function createTurns(items: number): () => Promise<void> | undefined {
  let done = 0;
  return () => {
    if (++done % items) return;
    return new Promise((resolve) => setTimeout(resolve, 0));
  };
}

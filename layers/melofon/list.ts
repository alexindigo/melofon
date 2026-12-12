/** Metadata for collections that return their complete result in one page. */
export function onePage(items: readonly unknown[]) {
  return { offset: 0, limit: items.length, total: items.length };
}

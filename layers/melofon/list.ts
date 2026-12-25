import type { Page } from '#protocol/types.ts';

/** Metadata for collections that return their complete result in one page. */
export function onePage(items: readonly unknown[]): Page {
  return { offset: 0, limit: items.length, total: items.length };
}

import type { Page } from '../../protocol/types.ts';

export function folderPageControls(
  { offset, limit, total }: Page,
  count: number,
) {
  if (offset === 0 && total <= limit) return undefined;
  const end = offset + count;
  return {
    range: `${count > 0 ? `${offset + 1}-${end}` : '0'} of ${total}`,
    previous: offset > 0 ? Math.max(0, offset - limit) : undefined,
    next: count > 0 && end < total ? end : undefined,
  };
}

export interface PageWindow {
  offset: number;
  limit: number;
}

export function pageWindowSql({ limit, offset }: PageWindow): string {
  return `LIMIT ${Math.max(0, Math.trunc(limit))} OFFSET ${
    Math.max(0, Math.trunc(offset))
  }`;
}

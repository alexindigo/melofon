export const apiIdentity = {
  version: 1,
  features: ['podcasts-write'] as readonly string[],
} as const;

export function withApiIdentity<T extends object>(status: T) {
  return { ...status, api: apiIdentity };
}

import type { ApiFeature, Me, Server } from './types.ts';

export function hasFeature(server: Server | null, name: ApiFeature): boolean {
  return server?.api.features.includes(name) ?? false;
}

export function hasRight(me: Me | null, right: string): boolean {
  return me?.rights.includes(right) ?? false;
}

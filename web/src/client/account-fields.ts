import type { Me } from '../protocol/types.ts';

export type ProfileField = 'displayName' | 'email';
export type ProfileDraft = Partial<Record<ProfileField, string>>;
export type ProfilePatch = Partial<Record<ProfileField, string | null>>;

export function profilePatch(
  me: Pick<Me, ProfileField>,
  draft: ProfileDraft,
): ProfilePatch {
  const patch: ProfilePatch = {};
  for (const key of ['displayName', 'email'] as const) {
    const value = draft[key];
    if (value === undefined) continue;
    const normalized = value.trim() || null;
    if (normalized !== me[key]) patch[key] = normalized;
  }
  return patch;
}

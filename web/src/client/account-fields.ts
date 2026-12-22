import type { Me } from '../protocol/types.ts';

export type ProfileField = 'displayName' | 'email';
export type ProfileDraft = Partial<Record<ProfileField, string>>;
export type ProfilePatch = Partial<Record<ProfileField, string | null>>;

export const languageMaxLength = 35;

export function parseLanguagePreference(value: string) {
  if (!value) return null;
  if (
    value.length > languageMaxLength ||
    !/^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/.test(value)
  ) return undefined;
  return value;
}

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

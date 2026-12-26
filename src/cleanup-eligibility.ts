import type { FieldFixes, TextField } from './cleanup-rules.ts';
import { canRestoreEmptyTextTag } from './tags.ts';

/** The tag writer refuses every WAV: the second copy of the text that it keeps
 * there reads as an unrelated change. Don't offer what cannot be applied. */
export function canApplyCleanup(format: string): boolean {
  return format.toUpperCase() !== 'WAV';
}

/** Same eligibility for a probed library file and an advertised client format.
 * The writer still makes the final preservation decision from real content. */
export function eligibleCleanupFields(
  fields: FieldFixes,
  format: string,
): FieldFixes {
  if (!canApplyCleanup(format)) return {};
  return Object.fromEntries(
    (Object.keys(fields) as TextField[]).filter((field) =>
      canRestoreEmptyTextTag(format) || !fields[field]!.before?.includes('')
    ).map((field) => [field, fields[field]]),
  );
}

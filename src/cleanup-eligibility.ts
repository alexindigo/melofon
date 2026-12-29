import type { FieldFixes, TextField } from './cleanup-rules.ts';
import { canRestoreEmptyTextTag } from './tags.ts';

/** Same eligibility for a probed library file and an advertised client format.
 * The writer still makes the final preservation decision from real content. */
export function eligibleCleanupFields(
  fields: FieldFixes,
  format: string,
): FieldFixes {
  return Object.fromEntries(
    (Object.keys(fields) as TextField[]).filter((field) =>
      canRestoreEmptyTextTag(format) || !fields[field]!.before?.includes('')
    ).map((field) => [field, fields[field]]),
  );
}

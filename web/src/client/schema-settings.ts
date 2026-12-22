import { ApiError } from '../protocol/errors.ts';

type Scalar = string | number | boolean;
export type SettingValue = Scalar | Scalar[] | null;

export interface SettingSchema {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array';
  title?: string;
  description?: string;
  enum?: Exclude<SettingValue, null>[];
  items?: SettingSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  default?: SettingValue;
  writeOnly?: boolean;
}

export interface SchemaField {
  key: string;
  schema: SettingSchema;
  value: SettingValue;
  revision: number;
  secret?: { isSet: boolean };
  source?: 'stored' | 'default';
  invalid?: boolean;
  choices?: readonly { value: string; description?: string }[];
  canReset?: boolean;
}

export interface SettingChange {
  key: string;
  value: SettingValue;
  revision: number;
}

type FieldInput = { text: string } | { value: SettingValue };
type FieldDraft = { input: FieldInput; revision: number };
export type SettingsDraft = ReadonlyMap<string, FieldDraft>;

export function fieldText(value: SettingValue): string {
  return Array.isArray(value) ? value.join('\n') : String(value ?? '');
}

function scalar(schema: SettingSchema, text: string): Scalar {
  if (schema.type === 'string') return text;
  if (schema.type === 'boolean') {
    if (text !== 'true' && text !== 'false') {
      throw new Error('Enter true or false.');
    }
    return text === 'true';
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim())) {
    throw new Error('Enter a decimal number.');
  }
  const value = Number(text);
  if (schema.type === 'integer' && !Number.isSafeInteger(value)) {
    throw new Error('Enter a safe integer.');
  }
  if (!Number.isFinite(value)) throw new Error('Enter a finite number.');
  return value;
}

function parseField(schema: SettingSchema, input: FieldInput): SettingValue {
  if ('value' in input) return input.value;
  const { text } = input;
  if (schema.type !== 'array') return scalar(schema, text);
  const items = schema.items!;
  const strings = items.type === 'string';
  if ((strings ? text : text.trim()) === '') return [];
  return text.split('\n').map((line) =>
    scalar(items, strings ? line : line.trim())
  );
}

export function editSchemaDraft(
  draft: SettingsDraft,
  field: SchemaField,
  input: FieldInput,
): SettingsDraft {
  const next = new Map(draft);
  const previous = draft.get(field.key);
  // A refresh must never change the expected revision of an existing edit.
  const revision = previous?.revision ?? field.revision;
  if (field.secret && 'text' in input && input.text === '') {
    next.delete(field.key); // Blank means unchanged, never delete a stored secret.
    return next;
  }
  if (revision === field.revision && !field.secret && !field.invalid) {
    try {
      const value = parseField(field.schema, input);
      // Reset is an intent even when a stored override equals the default.
      if (
        value !== null && JSON.stringify(value) === JSON.stringify(field.value)
      ) {
        next.delete(field.key);
        return next;
      }
    } catch {
      // Preserve incomplete / invalid input so it can be corrected in place.
    }
  }
  next.set(field.key, { input, revision });
  return next;
}

export function schemaChanges(
  fields: readonly SchemaField[],
  draft: SettingsDraft,
) {
  const changes: SettingChange[] = [];
  const errors = new Map<string, string>();
  for (const [key, edit] of draft) {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field) {
      errors.set(key, 'This setting is no longer available.');
      continue;
    }
    try {
      changes.push({
        key,
        value: parseField(field.schema, edit.input),
        revision: edit.revision,
      });
    } catch (error) {
      errors.set(key, (error as Error).message);
    }
  }
  return { changes, errors };
}

export function conflictKeys(error: unknown): string[] | null {
  if (!(error instanceof ApiError) || error.code !== 'revision_conflict') {
    return null;
  }
  const revisions = error.details?.revisions;
  return revisions && typeof revisions === 'object' && !Array.isArray(revisions)
    ? Object.keys(revisions)
    : [];
}

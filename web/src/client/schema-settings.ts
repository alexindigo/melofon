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
  // The API omits top-level storage metadata, but passes through item schemas.
  storage?: 'onOff' | 'clampedNumberList';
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
  return Number(text);
}

function parseText(schema: SettingSchema, text: string): SettingValue {
  if (schema.type !== 'array') return scalar(schema, text);
  const items = schema.items!;
  const strings = items.type === 'string';
  if ((strings ? text : text.trim()) === '') return [];
  return text.split('\n').map((line) =>
    scalar(items, strings ? line : line.trim())
  );
}

// Match the constraints exposed by the Server and Plugin settings APIs.
// The server still validates every write and handles reference / owner policy.
function validateValue(schema: SettingSchema, value: unknown): void {
  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') throw new Error('Enter text.');
      if (schema.minLength !== undefined || schema.maxLength !== undefined) {
        const length = [...value].length;
        if (schema.minLength !== undefined && length < schema.minLength) {
          throw new Error(`Enter at least ${schema.minLength} characters.`);
        }
        if (schema.maxLength !== undefined && length > schema.maxLength) {
          throw new Error(`Enter at most ${schema.maxLength} characters.`);
        }
      }
      if (
        schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)
      ) {
        throw new Error(`Enter text matching ${schema.pattern}.`);
      }
      break;
    }
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('Enter a finite number.');
      }
      if (schema.type === 'integer' && !Number.isSafeInteger(value)) {
        throw new Error('Enter a safe integer.');
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new Error(`Enter a value of at least ${schema.minimum}.`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new Error(`Enter a value of at most ${schema.maximum}.`);
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') throw new Error('Enter true or false.');
      break;
    case 'array': {
      if (!Array.isArray(value)) throw new Error('Enter a list of items.');
      const items = schema.items!;
      for (const item of value) validateValue(items, item);
      // Legacy array storage joins items with commas and trims on read.
      // One empty string becomes indistinguishable from an empty list.
      if (items.type === 'string') {
        const strings = value as string[];
        if (
          strings.some((item) => item.includes(',') || item.trim() !== item)
        ) {
          throw new Error(
            'List items cannot contain commas or surrounding whitespace.',
          );
        }
        if (strings.length === 1 && strings[0] === '') {
          throw new Error('A list cannot contain just one empty item.');
        }
      }
      if (value.length && items.storage === 'onOff') {
        throw new Error('This setting cannot store a non-empty list.');
      }
      break;
    }
  }
  if (
    schema.enum &&
    !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))
  ) {
    throw new Error('Choose an allowed value.');
  }
}

function parseField(schema: SettingSchema, input: FieldInput): SettingValue {
  const value = 'value' in input ? input.value : parseText(schema, input.text);
  if (value !== null) validateValue(schema, value);
  return value;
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

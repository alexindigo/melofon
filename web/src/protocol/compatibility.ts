import type { SettingSchema } from './admin.ts';
import type { JsonValue, MeAuth } from './types.ts';
import type { CleanupFields } from './cleanup.ts';

// In a response type, `?` marks a field that older servers omit. Clients read
// it as optional; this server must always send it. A value that can be missing
// is `null` instead, except in these types, where absence has its own meaning.
type OptionalByDesign = MeAuth | SettingSchema | CleanupFields;

type IsOneOf<T, Types> = Types extends unknown
  ? [T, Types] extends [Types, T] ? true : never
  : never;

/** What this server must send for a `T` that clients read, at every depth. */
export type Sent<T> = [JsonValue] extends [T] ? T
  : T extends readonly (infer Item)[] ? Sent<Item>[]
  : T extends object ? true extends IsOneOf<T, OptionalByDesign> ? T
    : { [K in keyof T]-?: Sent<T[K]> }
  : T;

/** Compiles only for `never`, so an error names exactly what is missing. */
export type NoneMissing<Missing extends never> = Missing;

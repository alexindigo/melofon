export class SettingsError extends Error {
  override name = 'SettingsError';
  constructor(
    readonly code: 'unknown_setting' | 'invalid_value' | 'revision_conflict',
    message: string,
    readonly key?: string,
    readonly revisions?: Record<string, number>,
    readonly unknownField?: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

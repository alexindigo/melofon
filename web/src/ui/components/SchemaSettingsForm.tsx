import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import {
  conflictKeys,
  editSchemaDraft,
  fieldText,
  schemaChanges,
  type SchemaField,
  type SettingChange,
  type SettingsDraft,
} from '../../client/schema-settings.ts';
import type { SettingValue } from '../../protocol/admin.ts';
import { Button } from '../primitives/Button.tsx';
import { Select } from '../primitives/Select.tsx';

type DraftInput = NonNullable<ReturnType<SettingsDraft['get']>>['input'];

function FieldControl(props: {
  field: SchemaField;
  draft?: DraftInput;
  update(input: DraftInput): void;
}) {
  const label = () => props.field.schema.title ?? props.field.key;
  const pendingReset = () =>
    props.draft && 'value' in props.draft && props.draft.value === null;
  const value = () =>
    props.draft && 'value' in props.draft
      ? pendingReset() ? props.field.schema.default ?? null : props.draft.value
      : props.field.value;
  const text = () =>
    props.draft && 'text' in props.draft
      ? props.draft.text
      : props.field.secret
      ? ''
      : fieldText(value());
  const hosts = () => (value() ?? []) as string[];
  const extra = () =>
    hosts().filter((host) =>
      !props.field.choices?.some((item) => item.value === host)
    );
  const edit = (value: SettingValue) => props.update({ value });
  const editText = (text: string) => props.update({ text });
  const options = () =>
    (props.field.schema.enum ?? []).map((item, index) => ({
      value: String(index),
      label: fieldText(item).replaceAll('\n', ', '),
    }));
  function selectOption(index: string) {
    if (index !== '') edit(props.field.schema.enum![Number(index)]);
  }
  return (
    <Switch>
      <Match when={props.field.secret}>
        <label>
          {label()}
          <input
            type='password'
            name={props.field.key}
            autocomplete='new-password'
            value={text()}
            placeholder={props.field.secret?.isSet
              ? 'Leave blank to keep the existing secret'
              : 'Enter a new secret'}
            onInput={(event) => editText(event.currentTarget.value)}
          />
        </label>
      </Match>
      <Match when={props.field.choices}>
        <fieldset class='schema-hosts'>
          <legend>{label()}</legend>
          <p>Grant access only to the hosts this plugin requests.</p>
          <For each={props.field.choices?.map((item) => item.value)}>
            {(host) => (
              <label class='schema-check'>
                <input
                  type='checkbox'
                  name={host}
                  checked={hosts().includes(host)}
                  onChange={(event) =>
                    edit(
                      event.currentTarget.checked
                        ? [...hosts(), host]
                        : hosts().filter((item) => item !== host),
                    )}
                />
                <span>
                  {host}
                  <small>
                    {props.field.choices?.find((item) => item.value === host)
                      ?.description}
                  </small>
                </span>
              </label>
            )}
          </For>
          <For each={extra()}>
            {(host) => (
              <div class='settings-action-row'>
                <span>{host} (existing narrower approval)</span>
                <Button
                  onClick={() => edit(hosts().filter((item) => item !== host))}
                >
                  Remove {host}
                </Button>
              </div>
            )}
          </For>
        </fieldset>
      </Match>
      <Match when={props.field.schema.enum}>
        <div class='settings-field'>
          <span>{label()}</span>
          <Select
            label={label()}
            options={[{ value: '', label: 'Not set' }, ...options()]}
            value={String((props.field.schema.enum ?? []).findIndex((item) =>
              JSON.stringify(item) === JSON.stringify(value())
            )).replace(/^-1$/, '')}
            onChange={selectOption}
          />
        </div>
      </Match>
      <Match when={props.field.schema.type === 'boolean'}>
        <label class='schema-check'>
          <input
            type='checkbox'
            name={props.field.key}
            checked={value() === true}
            onChange={(event) =>
              edit(event.currentTarget.checked)}
          />
          {label()}
        </label>
      </Match>
      <Match when={props.field.schema.type === 'array'}>
        <label>
          {label()}
          <textarea
            name={props.field.key}
            rows={3}
            value={text()}
            onInput={(event) => editText(event.currentTarget.value)}
          />
          <small>One item per line.</small>
        </label>
      </Match>
      <Match
        when={props.field.schema.type === 'string' ||
          props.field.schema.type === 'number' ||
          props.field.schema.type === 'integer'}
      >
        <label>
          {label()}
          <input
            name={props.field.key}
            inputmode={props.field.schema.type === 'number' ||
                props.field.schema.type === 'integer'
              ? 'decimal'
              : undefined}
            value={text()}
            onInput={(event) => editText(event.currentTarget.value)}
          />
        </label>
      </Match>
    </Switch>
  );
}

function appliedText(field: SchemaField): string {
  if (field.secret) return field.secret.isSet ? 'Secret set' : 'No secret set';
  return field.value === null
    ? 'Not set'
    : Array.isArray(field.value)
    ? field.value.join(', ') || 'None'
    : String(field.value);
}

export function SchemaSettingsForm(props: {
  label: string;
  fields: readonly SchemaField[];
  visible?: readonly string[];
  save(changes: readonly SettingChange[]): Promise<unknown>;
  reload(): Promise<void>;
  guard(dirty: () => boolean): void;
  errorMessage(error: unknown): string;
}) {
  const [draft, setDraft] = createSignal<SettingsDraft>(new Map());
  const [busy, setBusy] = createSignal(false);
  const [errors, setErrors] = createSignal<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [message, setMessage] = createSignal('');
  const [rejected, setRejected] = createSignal<string[] | null>(null);
  const [saved, setSaved] = createSignal(false);
  const dirty = () => draft().size > 0;
  props.guard(dirty);

  const conflict = createMemo(() =>
    props.fields.filter((field) => {
      const edit = draft().get(field.key);
      return edit &&
        (edit.revision !== field.revision || rejected()?.includes(field.key));
    }).map((field) => field.key)
  );

  function update(field: SchemaField, input: DraftInput) {
    setSaved(false);
    setErrors(new Map());
    setMessage('');
    setDraft((prev) => editSchemaDraft(prev, field, input));
  }

  function undo(key: string) {
    setDraft((prev) => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    setErrors(new Map());
    setRejected((keys) => keys?.filter((item) => item !== key) ?? null);
    setMessage('');
  }

  function discardAll() {
    setDraft(new Map());
    setRejected(null);
    setErrors(new Map());
    setMessage('');
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy() || !dirty() || conflict().length) return;
    const { changes, errors } = schemaChanges(props.fields, draft());
    setErrors(errors);
    if (errors.size) return;
    setBusy(true);
    setMessage('');
    setSaved(false);
    try {
      await props.save(changes);
      discardAll();
      setSaved(true);
      await props.reload();
    } catch (error) {
      const keys = conflictKeys(error);
      if (keys) {
        const matching = keys.filter((key) =>
          changes.some((change) => change.key === key)
        );
        setRejected(
          matching.length === keys.length && matching.length
            ? matching
            : changes.map((change) => change.key),
        );
        await props.reload();
      } else {
        setMessage(props.errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      class='settings-form schema-form'
      aria-label={props.label}
      onSubmit={submit}
    >
      <div class='settings-card schema-form-actions'>
        <div class='settings-action-row'>
          <Button
            type='submit'
            variant='primary'
            disabled={busy() || !dirty() || !!conflict().length}
          >
            {busy() ? 'Saving...' : 'Save changes'}
          </Button>
          <Button onClick={discardAll} disabled={busy() || !dirty()}>
            Discard changes
          </Button>
          <Show when={dirty()}>
            <span>{draft().size} unsaved</span>
          </Show>
          <Show when={saved()}>
            <span role='status'>Changes saved.</span>
          </Show>
        </div>
        <Show when={conflict().length}>
          <p role='alert' class='settings-error'>
            Settings changed on the server. No changes were saved. Review the
            current values and discard the conflicting edits before trying
            again.
          </p>
        </Show>
        <Show when={errors().size}>
          <p role='alert' class='settings-error'>
            Correct the following settings: {[...errors().keys()].join(', ')}.
          </p>
        </Show>
        <Show when={message()}>
          <p role='alert' class='settings-error'>{message()}</p>
        </Show>
      </div>
      <fieldset disabled={busy()}>
        <For each={props.visible ?? props.fields.map((field) => field.key)}>
          {(key) => {
            const field = () => props.fields.find((item) => item.key === key)!;
            const entry = () => draft().get(key);
            const reset = () => {
              const input = entry()?.input;
              return input && 'value' in input && input.value === null;
            };
            return (
              <div class='settings-card schema-field' data-setting={key}>
                <FieldControl
                  field={field()}
                  draft={entry()?.input}
                  update={(input) => update(field(), input)}
                />
                <Show when={field().schema.description}>
                  <p>{field().schema.description}</p>
                </Show>
                <p class='schema-applied'>
                  {field().secret
                    ? appliedText(field())
                    : `Applied: ${appliedText(field())}`}
                  {field().source ? ` (${field().source})` : ''}
                </p>
                <Show when={field().invalid}>
                  <p class='settings-error'>
                    The stored value is invalid. The server is using the
                    fallback.
                  </p>
                </Show>
                <Show when={errors().get(key)}>
                  <p class='settings-error'>{errors().get(key)}</p>
                </Show>
                <Show when={conflict().includes(key)}>
                  <p class='settings-error' role='status'>
                    Changed on the server.
                  </p>
                </Show>
                <Show when={reset()}>
                  <p role='status'>Reset pending.</p>
                </Show>
                <div class='settings-action-row'>
                  <Show
                    when={field().canReset !== false && (field().secret
                      ? field().secret?.isSet
                      : field().source !== 'default')}
                  >
                    <Button
                      class='schema-reset'
                      disabled={!!reset()}
                      onClick={() => update(field(), { value: null })}
                    >
                      {field().secret ? 'Clear secret' : 'Reset to default'}
                    </Button>
                  </Show>
                  <Show when={entry()}>
                    <Button class='schema-undo' onClick={() => undo(key)}>
                      Discard edit
                    </Button>
                  </Show>
                </div>
              </div>
            );
          }}
        </For>
      </fieldset>
    </form>
  );
}

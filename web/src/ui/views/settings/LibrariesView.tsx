import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  libraryPathError,
  type ScanScopeKind,
  scanTarget,
} from '../../../client/admin-libraries.ts';
import { fileNamesFeature } from '../../../client/admin-file-names.ts';
import type { AdminLibrary, ScanMode } from '../../../protocol/admin.ts';
import { hasRight } from '../../../protocol/capabilities.ts';
import { useApp } from '../../context.ts';
import { Button } from '../../primitives/Button.tsx';
import { Select } from '../../primitives/Select.tsx';
import { LibraryNaming } from './LibraryNaming.tsx';
import {
  guardSettingsForm,
  settingsDate,
  SettingsError,
  settingsError,
  SettingsReadStatus,
  useSettingsAction,
} from './SettingsParts.tsx';

function libraryError(error: unknown): string {
  return libraryPathError(error) ?? settingsError(error);
}

function LibraryForm(
  props: { library?: AdminLibrary; saved(): void; cancel?(): void },
) {
  const app = useApp();
  const [name, setName] = createSignal<string>();
  const [path, setPath] = createSignal<string>();
  const action = useSettingsAction(libraryError);
  const changed = () =>
    (name() !== undefined && name() !== (props.library?.name ?? '')) ||
    (path() !== undefined && path() !== (props.library?.path ?? ''));
  guardSettingsForm(changed);

  function save(event: SubmitEvent): void {
    event.preventDefault();
    const library = props.library;
    const editedName = name();
    const editedPath = path();
    void action.run(async () => {
      if (!library) {
        await app.catalog.addLibrary(editedName ?? '', editedPath ?? '');
      } else {await app.adminLibraries.update(library.id, {
          ...(editedName !== undefined && editedName !== library.name &&
            { name: editedName }),
          ...(editedPath !== undefined && editedPath !== library.path &&
            { path: editedPath }),
        });}
    }, () => {
      setName(undefined);
      setPath(undefined);
      props.saved();
    });
  }

  return (
    <form
      class='settings-form'
      aria-label={props.library ? 'Edit library' : 'Add library'}
      onSubmit={save}
    >
      <fieldset disabled={action.busy()}>
        <label>
          Name<input
            name='name'
            value={name() ?? props.library?.name ?? ''}
            required
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label>
          Folder path on the server<input
            name='path'
            value={path() ?? props.library?.path ?? ''}
            required
            onInput={(event) => setPath(event.currentTarget.value)}
          />
        </label>
      </fieldset>
      <SettingsError message={action.error()} />
      <div class='settings-action-row'>
        <Show when={props.cancel}>
          <Button disabled={action.busy()} onClick={props.cancel}>
            Cancel
          </Button>
        </Show>
        <Button
          type='submit'
          variant='primary'
          disabled={action.busy() || !changed()}
        >
          {props.library ? 'Save library' : 'Add library'}
        </Button>
      </div>
    </form>
  );
}

function RemoveLibrary(
  props: { library: AdminLibrary; removed(): void; cancel(): void },
) {
  const app = useApp();
  const action = useSettingsAction(libraryError);
  function remove(): void {
    void action.run(
      () => app.adminLibraries.remove(props.library.id),
      props.removed,
    );
  }
  return (
    <div class='settings-form'>
      <p>
        Remove {props.library.name}{' '}
        and its catalog entries? Media files on disk will not be deleted.
      </p>
      <div class='settings-action-row'>
        <Button onClick={props.cancel} disabled={action.busy()}>Cancel</Button>
        <Button
          class='settings-danger'
          onClick={remove}
          disabled={action.busy()}
        >
          Confirm remove library
        </Button>
      </div>
      <SettingsError message={action.error()} />
    </div>
  );
}

function LibraryList() {
  const app = useApp();
  const list = app.adminLibraries.list();
  const [selected, select] = createSignal<
    { id: string; action: 'edit' | 'naming' | 'remove' }
  >();
  onCleanup(list.dispose);
  createEffect(
    () => [selected()?.id, list.state.data] as const,
    function clearMissingSelection([id, libraries]) {
      if (id && libraries && !libraries.some((library) => library.id === id)) {
        select(undefined);
      }
    },
  );
  const saved = () => {
    select(undefined);
    void list.refresh();
  };
  return (
    <>
      <section class='settings-card' aria-label='Configured libraries'>
        <h2>Configured libraries</h2>
        <SettingsReadStatus state={list.state} retry={list.refresh} />
        <Show when={list.state.data}>
          {(data) => (
            <ul class='settings-list settings-library-list'>
              <For
                each={data().map((library) => library.id)}
                fallback={<li>No libraries configured.</li>}
              >
                {(id) => {
                  const library = () =>
                    data().find((entry) => entry.id === id)!;
                  return (
                    <li>
                      <h3>{library().name}</h3>
                      <p>{library().path}</p>
                      <Show when={!library().isAvailable}>
                        <p>Folder unavailable</p>
                      </Show>
                      <Show
                        when={selected()?.id === id &&
                          selected()?.action === 'edit'}
                      >
                        <LibraryForm
                          library={library()}
                          saved={saved}
                          cancel={() => select(undefined)}
                        />
                      </Show>
                      <Show
                        when={selected()?.id === id &&
                          selected()?.action === 'naming'}
                      >
                        <LibraryNaming
                          library={library()}
                          saved={saved}
                          cancel={() => select(undefined)}
                        />
                      </Show>
                      <Show
                        when={selected()?.id === id &&
                          selected()?.action === 'remove'}
                      >
                        <RemoveLibrary
                          library={library()}
                          removed={saved}
                          cancel={() => select(undefined)}
                        />
                      </Show>
                      <Show when={!selected()}>
                        <div class='settings-action-row'>
                          <Button
                            onClick={() => select({ id, action: 'edit' })}
                          >
                            Edit library
                          </Button>
                          <Show when={app.featureAvailable(fileNamesFeature)}>
                            <Button
                              onClick={() => select({ id, action: 'naming' })}
                            >
                              File names
                            </Button>
                          </Show>
                          <Button
                            onClick={() => select({ id, action: 'remove' })}
                          >
                            Remove library
                          </Button>
                        </div>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          )}
        </Show>
      </section>
      <section class='settings-card' aria-label='Add a library'>
        <h2>Add library</h2>
        <p>Choose a music folder accessible to this Melofon server.</p>
        <LibraryForm saved={() => void list.refresh()} />
      </section>
    </>
  );
}

const modes = [{ value: 'quick', label: 'Quick scan' }, {
  value: 'full',
  label: 'Full scan',
}] as const;
const scopes = [{ value: 'all', label: 'All libraries' }, {
  value: 'library',
  label: 'One library',
}, { value: 'folder', label: 'One folder' }] as const;

function ScansView() {
  const app = useApp();
  const scan = app.adminLibraries.scan();
  const problems = app.adminLibraries.problems();
  const action = useSettingsAction(libraryError);
  const [mode, setMode] = createSignal<ScanMode>('quick');
  const [scope, setScope] = createSignal<ScanScopeKind>('all');
  const [libraryId, setLibraryId] = createSignal('');
  const [path, setPath] = createSignal('');
  const sources = app.catalog.libraries;
  const currentId = () =>
    sources.state.data?.some((library) => library.id === libraryId())
      ? libraryId()
      : '';
  const options = () => [
    { value: '', label: 'Choose a library' },
    ...(sources.state.data ?? []).map((item) => ({
      value: item.id,
      label: item.name,
    })),
  ];
  onCleanup(scan.dispose);
  onCleanup(problems.dispose);

  function start(event: SubmitEvent): void {
    event.preventDefault();
    void action.run(
      () =>
        app.adminLibraries.startScan(
          mode(),
          scanTarget(scope(), currentId(), path()),
        ),
      () => void scan.refresh(),
    );
  }
  return (
    <>
      <section class='settings-card' aria-label='Scan status'>
        <h2>Scan status</h2>
        <SettingsReadStatus state={scan.state} retry={scan.refresh} />
        <Show when={scan.state.data}>
          {(data) => (
            <>
              <p
                role='status'
                data-scan-state={data().isScanning ? 'running' : 'idle'}
              >
                {data().isScanning
                  ? `Scan running${data().phase ? `: ${data().phase}` : ''}`
                  : 'No scan running'}
              </p>
              <dl class='settings-metrics'>
                <div>
                  <dt>Libraries processed</dt>
                  <dd>
                    {data().librariesDone ?? '-'} /{' '}
                    {data().librariesTotal ?? '-'}
                  </dd>
                </div>
                <div>
                  <dt>Files found</dt>
                  <dd>{data().filesSeen?.toLocaleString() ?? '-'}</dd>
                </div>
                <div>
                  <dt>Files read</dt>
                  <dd>{data().filesRead?.toLocaleString() ?? '-'}</dd>
                </div>
                <div>
                  <dt>Problems</dt>
                  <dd>{data().problems?.toLocaleString() ?? '-'}</dd>
                </div>
                <div>
                  <dt>Last successful scan</dt>
                  <dd data-last-scan={data().lastScanEndedAtMs ?? ''}>
                    {settingsDate(data().lastScanEndedAtMs)}
                  </dd>
                </div>
              </dl>
              <Show when={data().queued}>
                {(queued) => <p>A {queued().mode} scan is queued.</p>}
              </Show>
              <SettingsError message={data().lastError ?? undefined} />
            </>
          )}
        </Show>
      </section>
      <form
        class='settings-card settings-form'
        aria-label='Start scan'
        onSubmit={start}
      >
        <h2>Start scan</h2>
        <fieldset disabled={action.busy()}>
          <div class='settings-field'>
            <span>Mode</span>
            <Select
              label='Scan mode'
              options={modes}
              value={mode()}
              onChange={setMode}
            />
          </div>
          <div class='settings-field'>
            <span>Scope</span>
            <Select
              label='Scan scope'
              options={scopes}
              value={scope()}
              onChange={setScope}
            />
          </div>
          <Show when={scope() !== 'all'}>
            <div class='settings-field'>
              <span>Library</span>
              <Select
                label='Scan library'
                options={options()}
                value={currentId()}
                onChange={setLibraryId}
              />
            </div>
            <SettingsReadStatus state={sources.state} retry={sources.refresh} />
            <Show when={scope() === 'folder'}>
              <label>
                Folder relative to the library root<input
                  name='path'
                  placeholder='Leave blank for the root'
                  value={path()}
                  onInput={(event) => setPath(event.currentTarget.value)}
                />
              </label>
            </Show>
          </Show>
        </fieldset>
        <SettingsError message={action.error()} />
        <Button
          type='submit'
          variant='primary'
          disabled={action.busy() || (scope() !== 'all' && !currentId())}
        >
          Start scan
        </Button>
      </form>
      <section class='settings-card' aria-label='Last scan problems'>
        <h2>Last scan problems</h2>
        <SettingsReadStatus state={problems.state} retry={problems.refresh} />
        <Show when={problems.state.data}>
          {(data) => (
            <>
              <Show when={data().isTruncated}>
                <p>
                  Showing {data().problems.length} of {data().total} problems.
                </p>
              </Show>
              <div class='settings-table-wrap'>
                <table class='settings-table'>
                  <thead>
                    <tr>
                      <th scope='col'>Library</th>
                      <th scope='col'>Path</th>
                      <th scope='col'>Problem</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For
                      each={data().problems}
                      fallback={
                        <tr>
                          <td colspan='3'>No scan problems reported.</td>
                        </tr>
                      }
                    >
                      {(problem) => (
                        <tr>
                          <td>
                            {sources.state.data?.find((library) =>
                              library.id === problem.libraryId
                            )?.name ?? problem.libraryId}
                          </td>
                          <td>{problem.path}</td>
                          <td>{problem.message}</td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Show>
      </section>
    </>
  );
}

export function LibrariesView() {
  const app = useApp();
  return (
    <>
      <Show when={hasRight(app.account(), 'admin.libraries')}>
        <LibraryList />
      </Show>
      <Show when={hasRight(app.account(), 'admin.scans')}>
        <ScansView />
      </Show>
    </>
  );
}

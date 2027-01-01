import type { LibraryNaming, NamingPreview } from '../protocol/admin.ts';
import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import { proposalsRight } from './admin-proposals.ts';
import type { Clock } from './events.ts';
import {
  adminRequest,
  createSettingsRead,
  type SettingsPorts,
} from './settings-resource.ts';
import { createState } from './state.ts';

export const fileNamesFeature = 'file-names' as const;
const TYPING_MS = 300;

const albums = (n: number) =>
  `${n.toLocaleString()} ${n === 1 ? 'album' : 'albums'}`;

/** What a template would do, in two sentences at most. */
export function previewTexts(preview: NamingPreview): string[] {
  if (!preview.albumCount) return ['This library has no albums yet.'];
  const { renamedCount, tidyCount, unnamedCount } = preview;
  return [
    `${renamedCount.toLocaleString()} of ${
      albums(preview.albumCount)
    } would get other names, ${
      tidyCount === 1 ? '1 is' : `${tidyCount.toLocaleString()} are`
    } named like this already.`,
    ...(unnamedCount
      ? [
        `${albums(unnamedCount)} ${
          unnamedCount === 1 ? 'gets' : 'get'
        } no suggestion: ${
          preview.reasons.map(({ message }) => message).join(', ')
        }.`,
      ]
      : []),
  ];
}

export function createAdminFileNames(ports: SettingsPorts & { clock: Clock }) {
  const path = (libraryId: string) =>
    `/admin/libraries/${encodeURIComponent(libraryId)}/naming`;
  const request = <T>(
    libraryId: string,
    method: 'GET' | 'PATCH' | 'POST',
    body?: Record<string, string | boolean>,
    signal?: AbortSignal,
  ) =>
    adminRequest<T>(
      ports,
      'admin.libraries',
      `${path(libraryId)}${method === 'POST' ? '/preview' : ''}`,
      { method, signal, priority: 'interactive', ...(body && { body }) },
      fileNamesFeature,
    );

  /** How far accepted albums got. */
  function moves() {
    return createSettingsRead(
      ports,
      async (signal) =>
        (await adminRequest<ApiResponse<'GET /admin/moves'>>(
          ports,
          proposalsRight(ports.account()),
          '/admin/moves',
          { signal },
          fileNamesFeature,
        )).moves,
      (changes) => !!changes.proposals,
    );
  }
  function stop() {
    return adminRequest<ApiResponse<'POST /admin/moves/stop'>>(
      ports,
      proposalsRight(ports.account()),
      '/admin/moves/stop',
      { method: 'POST', priority: 'interactive', body: {} },
      fileNamesFeature,
    );
  }

  /** One library's setting while somebody edits it. The examples follow the
   * template, and only a save keeps it. */
  function editor(libraryId: string) {
    const state = (ports.factory ?? createState)({
      saved: null as LibraryNaming | null,
      isEnabled: false,
      template: '',
      preview: null as NamingPreview | null,
      isLooking: false,
      /** What is wrong with the template. */
      templateError: null as string | null,
      /** Why it can't be shown. */
      error: null as unknown,
      saveError: null as unknown,
      busy: false,
    });
    const closed = new AbortController();
    let look: AbortController | undefined;
    let cancelLook: (() => void) | undefined;
    const current = () => !closed.signal.aborted;

    async function showPreview(): Promise<void> {
      look?.abort();
      const mine = look = new AbortController();
      const { template } = state.state;
      state.update({ isLooking: true });
      try {
        const { preview } = await request<
          ApiResponse<'POST /admin/libraries/{id}/naming/preview'>
        >(libraryId, 'POST', { template }, mine.signal);
        if (mine.signal.aborted) return;
        state.update({
          preview,
          templateError: null,
          error: null,
          isLooking: false,
        });
      } catch (error) {
        if (mine.signal.aborted) return;
        const isTemplate = error instanceof ApiError &&
          error.code === 'invalid_field';
        state.update({
          preview: null,
          isLooking: false,
          templateError: isTemplate ? error.message : null,
          error: isTemplate ? null : error,
        });
      }
    }
    async function load(): Promise<void> {
      state.update({ error: null, saveError: null });
      try {
        const { naming } = await request<
          ApiResponse<'GET /admin/libraries/{id}/naming'>
        >(libraryId, 'GET', undefined, closed.signal);
        if (!current()) return;
        state.update({ saved: naming, ...naming });
        await showPreview();
      } catch (error) {
        if (current()) state.update({ error });
      }
    }
    void load();

    return {
      get state() {
        return state.state;
      },
      changed(): boolean {
        const { saved, isEnabled, template } = state.state;
        return !!saved &&
          (saved.isEnabled !== isEnabled || saved.template !== template);
      },
      enable(isEnabled: boolean): void {
        state.update({ isEnabled });
      },
      write(template: string): void {
        look?.abort();
        cancelLook?.();
        state.update({ template, isLooking: true, templateError: null });
        cancelLook = ports.clock.after(TYPING_MS, () => void showPreview());
      },
      async save(): Promise<boolean> {
        const { isEnabled, template, busy } = state.state;
        if (busy) return false;
        state.update({ busy: true, saveError: null });
        try {
          const { naming } = await request<
            ApiResponse<'PATCH /admin/libraries/{id}/naming'>
          >(libraryId, 'PATCH', { isEnabled, template });
          if (!current()) return false;
          state.update({ saved: naming, busy: false });
          return true;
        } catch (error) {
          if (current()) state.update({ saveError: error, busy: false });
          return false;
        }
      },
      retry: load,
      dispose(): void {
        closed.abort();
        look?.abort();
        cancelLook?.();
      },
    };
  }
  return { moves, stop, editor };
}

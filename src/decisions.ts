import type { Store } from './store/index.ts';
import type { Notify } from './notify.ts';
import { lyricsCollectionHash, LyricsSelectionError } from './lyrics.ts';
import {
  type Candidate,
  CandidateNotFoundError,
  type CandidateWithPublication,
  ProposalAppliedError,
  ProposalChangedError,
  PublicationPendingError,
} from './store/candidates.ts';
import { candidateImagePath, imageContentType } from './images.ts';
import { libraryCall, openLibraryFile } from './library-files.ts';
import { scopedLog } from './logging.ts';
import {
  materializeArtistPhoto,
  materializeCandidate,
  materializeLyrics,
} from './unify.ts';
import {
  prepareFieldPublication,
  settleFieldPublication,
  TagFixSelectionError,
} from './field-fixes.ts';
import type { TextField } from './cleanup-rules.ts';
import type { CoverForecast, ProposalCheck } from './proposal-check.ts';
import { knownAnswer, savedFile } from './save-check.ts';
import { fieldsChange, SaveRefusedError } from './tag-refusal.ts';
import type { MoveQueue } from './move-queue.ts';
import { RelocationBusyError } from './store/relocations.ts';
import type { NameDetails } from './name-suggestions.ts';

/** New folders would belong to somebody else than the old ones. */
export class FolderAccessError extends Error {
  override name = 'FolderAccessError';
  readonly code = 'folder_access';
  constructor() {
    super(
      "New folders can't get the owner, group and permissions of the old ones",
    );
  }
}

function isImageUnavailable(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory ||
    error instanceof Deno.errors.PermissionDenied;
}

export function createDecisions(
  store: Store,
  options: {
    dataDir?: string;
    notify?: Notify;
    check?: Pick<ProposalCheck, 'look'>;
    moves?: Pick<MoveQueue, 'wake' | 'undo'>;
    /** A tag fix was put away: names that waited for it can be suggested. */
    fixDismissed?: () => void;
  } = {},
) {
  const log = scopedLog('decisions');

  async function get(id: string): Promise<Candidate> {
    const candidate = await store.candidates.byId(id);
    if (!candidate) throw new CandidateNotFoundError();
    return candidate;
  }

  async function getProposal(
    id: string,
    from: Pick<Store['candidates'], 'proposal'> = store.candidates.forWriting,
  ): Promise<CandidateWithPublication> {
    const candidate = await from.proposal(id);
    if (!candidate) throw new CandidateNotFoundError();
    return candidate;
  }

  async function openImage(candidate: Candidate) {
    const { kind, imageHash, imageExt, libraryId } = candidate;
    if (
      kind !== 'cover' || !/^[a-f0-9]{64}$/.test(imageHash) ||
      !['jpg', 'png', 'webp', 'gif', 'avif'].includes(imageExt)
    ) return null;
    // Lookups store artist photos in the data directory and covers in the
    // associated library. A removed library must not fall back to dataDir.
    const root = libraryId === null
      ? options.dataDir
      : (await store.catalog.listLibraries()).find((row) =>
        row.id === libraryId
      )
        ?.path;
    if (root === undefined) return null;
    const path = candidateImagePath({ path: root }, imageHash, imageExt);
    let file: Deno.FsFile | undefined;
    try {
      if (!(await libraryCall(path, () => Deno.lstat(path))).isFile) {
        return null;
      }
      file = await openLibraryFile(path);
      const info = await file.stat();
      if (!info.isFile) return null;
      const result = {
        file,
        size: info.size,
        contentType: imageContentType(imageExt),
      };
      file = undefined; // ownership transfers to the caller
      return result;
    } catch (error) {
      if (!isImageUnavailable(error)) throw error;
      return null;
    } finally {
      file?.close();
    }
  }

  /** Optional response metadata must not change the outcome of a decision. */
  async function hasImage(candidate: Candidate): Promise<boolean> {
    try {
      const image = await openImage(candidate);
      if (image === null) return false;
      image.file.close();
      return true;
    } catch (error) {
      log.event('proposal_image_probe_failed', {
        proposalId: candidate.id,
        error,
      });
      return false;
    }
  }

  function notifyDecision(
    candidate: CandidateWithPublication,
  ): CandidateWithPublication {
    options.notify?.emit(['library'], undefined, 'all');
    options.notify?.emit(
      ['proposals'],
      { proposals: [candidate.id] },
      'admins',
    );
    return candidate;
  }

  /** Only an answer about the file as it is now counts. */
  async function assertNotRefused({ entityId, kind, imageHash }: Candidate) {
    if (kind === 'cover') return; // The album's folder can always take it.
    const song = await store.catalog.forWriting.getSong(entityId);
    if (!song) return;
    let file;
    try {
      file = await savedFile(song.path);
    } catch {
      return; // What follows finds out and says so.
    }
    const change = kind === 'fields' ? fieldsChange(imageHash) : 'lyrics';
    const reason = await knownAnswer(store, entityId, change, file);
    if (reason) throw new SaveRefusedError(reason);
  }

  /** The yes to other names. The files move when it is their turn. */
  async function acceptNames(
    candidate: Candidate,
    otherAccess: boolean,
  ): Promise<CandidateWithPublication> {
    const names = candidate.details.names as NameDetails;
    if (names.otherAccess !== null && !otherAccess) {
      throw new FolderAccessError();
    }
    const accepted = await store.candidates.acceptNames(candidate, {
      id: candidate.id,
      albumId: candidate.entityId,
      libraryId: candidate.libraryId!,
      otherAccess,
      files: names.files,
    });
    options.moves?.wake();
    return notifyDecision(accepted);
  }

  return {
    get: (id: string) => getProposal(id, store.candidates),
    /** For somebody who is about to decide: also what saving would do. */
    async view(
      id: string,
    ): Promise<CandidateWithPublication & { forecast: CoverForecast | null }> {
      const proposal = await getProposal(id, store.candidates);
      return { ...proposal, forecast: options.check?.look(proposal) ?? null };
    },
    hasImage,
    openImage,
    page(options: Parameters<Store['candidates']['page']>[0]) {
      return store.candidates.page(options);
    },
    async accept(
      candidateId: string,
      selection: {
        lyricsEntries?: number[];
        fields?: TextField[];
        otherAccess?: boolean;
      } = {},
    ): Promise<CandidateWithPublication> {
      const candidate = await get(candidateId);
      await assertNotRefused(candidate);
      if (candidate.kind !== 'lyrics' && 'lyricsEntries' in selection) {
        throw new LyricsSelectionError(
          'Lyrics selection requires a lyrics candidate',
        );
      }
      if (candidate.kind !== 'fields' && 'fields' in selection) {
        throw new TagFixSelectionError();
      }
      if (candidate.kind === 'path') {
        return await acceptNames(candidate, selection.otherAccess ?? false);
      }
      if (candidate.kind === 'fields') {
        if ((await getProposal(candidateId)).publication.state === 'pending') {
          throw new PublicationPendingError();
        }
        const payload = await prepareFieldPublication(
          store,
          candidate,
          'accept',
          selection.fields,
        );
        return notifyDecision(
          await store.candidates.queueFieldPublication(candidate, {
            ...payload,
          }),
        );
      }
      // All filesystem checks precede the atomic decision + queue operation.
      if (candidate.entityType === 'artist') {
        await materializeArtistPhoto(store, candidate, options.dataDir);
      } else if (candidate.kind === 'lyrics') {
        const { entries, proposal } = await materializeLyrics(
          store,
          candidate,
          selection.lyricsEntries,
        );
        const selected = await store.candidates.acceptLyricsSelection(
          candidate,
          entries.length === proposal.length ? undefined : {
            ...candidate,
            source: `selection:${candidate.id}`,
            imageHash: await lyricsCollectionHash(entries),
            details: {
              selectedFrom: candidate.id,
              lyrics: { origin: candidate.origin, entries },
            },
          },
        );
        return notifyDecision(selected);
      } else {
        // Its album can lie in two folders just now.
        const albumId = candidate.entityId;
        if (await store.relocations.isMoving({ albumId })) {
          throw new RelocationBusyError();
        }
        await materializeCandidate(store, candidate);
      }
      return notifyDecision(await store.candidates.accept(candidateId));
    },
    async reject(candidateId: string): Promise<CandidateWithPublication> {
      const { kind, publication } = await getProposal(candidateId);
      if (kind === 'fields' && publication.state === 'pending') {
        throw new PublicationPendingError();
      }
      const outcome = await settleFieldPublication(store, candidateId, true);
      if (outcome === 'pending') throw new PublicationPendingError();
      if (outcome === 'written') {
        const proposal = notifyDecision(await getProposal(candidateId));
        // A failed Undo that had worked after all leaves nothing to dismiss.
        if (proposal.state === 'rejected') return proposal;
        throw new ProposalAppliedError();
      }
      const rejected = await store.candidates.reject(candidateId);
      if (!rejected) throw new CandidateNotFoundError();
      if (kind === 'fields') options.fixDismissed?.();
      return notifyDecision(rejected);
    },
    async revert(
      candidateId: string,
      otherAccess = false,
    ): Promise<CandidateWithPublication> {
      const proposal = await getProposal(candidateId);
      if (proposal.publication.state === 'pending') {
        throw new PublicationPendingError();
      }
      if (proposal.kind === 'path') {
        if (proposal.state !== 'accepted') throw new ProposalChangedError();
        await options.moves?.undo(candidateId, otherAccess);
        return notifyDecision(await getProposal(candidateId));
      }
      const outcome = await settleFieldPublication(store, candidateId);
      if (outcome === 'pending') throw new PublicationPendingError();
      const candidate = await get(candidateId);
      if (outcome === 'written' && candidate.state === 'rejected') {
        return notifyDecision(await getProposal(candidateId));
      }
      const payload = await prepareFieldPublication(store, candidate, 'revert');
      return notifyDecision(
        await store.candidates.queueFieldPublication(candidate, { ...payload }),
      );
    },
  };
}

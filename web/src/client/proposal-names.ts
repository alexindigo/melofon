import type { AlbumNames, FileMoves, StayReason } from '../protocol/admin.ts';
import type { Proposal } from './admin-proposals.ts';

/** Whether a yes to this proposal moves files. */
export function movesFiles(proposal: Pick<Proposal, 'kind'>): boolean {
  return proposal.kind === 'path';
}

export function albumNames(
  proposal: Pick<Proposal, 'kind' | 'details'>,
): AlbumNames | null {
  const { names } = proposal.details;
  return movesFiles(proposal) && names && typeof names === 'object' &&
      !Array.isArray(names)
    ? names as unknown as AlbumNames
    : null;
}

const waits = (proposal: Proposal) => proposal.publication?.state === 'pending';

/** Whether new folders would belong to somebody else than the old ones, so
 * that it takes a second yes. A dismissed suggestion can't be accepted here,
 * so it asks for nothing. */
export function needsAccess(proposal: Proposal): boolean {
  if (
    !movesFiles(proposal) || waits(proposal) || proposal.state === 'rejected'
  ) return false;
  return proposal.publication?.error?.code === 'folder_access' ||
    proposal.state === 'open' && !!albumNames(proposal)?.otherAccess;
}

const count = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

function joined(texts: string[]): string {
  return texts.length < 2
    ? texts.join('')
    : `${texts.slice(0, -1).join(', ')} and ${texts.at(-1)}`;
}

/** Files with the old names in them that nobody can keep working. */
function brokenListsText({ staying }: AlbumNames): string {
  const lists = staying.filter(({ reason }) => reason === 'names_old_files');
  if (!lists.length) return '';
  return lists.length === 1
    ? ` ${
      lists[0].path.split('/').at(-1)
    } names the old files, and won't find them any more.`
    : ` ${lists.length} cue sheets or playlists name the old files, and won't find them any more.`;
}

/** Whether its files have their new names. */
export function hasMoved(proposal: Proposal): boolean {
  return proposal.state === 'accepted' && !waits(proposal);
}

export function namesHeading(proposal: Proposal): {
  title: string;
  about: string;
} {
  const names = albumNames(proposal);
  if (!names) return { title: 'File names', about: proposal.origin };
  const moved = hasMoved(proposal);
  const files = names.files.length;
  const moves = moved
    ? `${count(files, 'file', 'files')} moved`
    : count(files, 'file moves', 'files move');
  const stays = names.stayingCount
    ? `, ${names.stayingCount} ${
      moved ? 'stayed' : names.stayingCount === 1 ? 'stays' : 'stay'
    }`
    : '';
  return {
    title: names.albumName ?? 'Unnamed album',
    about: `${names.artistName ?? 'Unknown artist'}, ${
      count(names.songCount, 'song', 'songs')
    }. ${moves}${stays}.${brokenListsText(names)}`,
  };
}

const stayReasons: Record<StayReason, string> = {
  unknown: "Melofon doesn't know this file",
  folder: 'A folder without songs',
  names_old_files: "Names the old files, and won't find them any more",
  unreadable_song: "Melofon can't read this song",
  same_name: 'Another file with this name moves',
  several_songs: 'These lyrics fit several songs',
};

/** The deepest folder that holds all of these. */
function commonFolder(folders: string[]): string {
  const [first = [], ...others] = folders.map((folder) => folder.split('/'));
  const end = first.findIndex((part, index) =>
    others.some((parts) => parts[index] !== part)
  );
  return first.slice(0, end < 0 ? first.length : end).join('/');
}
const within = (path: string, folder: string) =>
  folder && path.startsWith(`${folder}/`)
    ? path.slice(folder.length + 1)
    : path;
const folderText = (folder: string) =>
  folder ? `${folder}/` : "The library's own folder";

const FEW_FILES = 3;
/** So short that a button for the rest would not make it shorter. */
const SHORT_LIST = 5;

/** The rows of a suggestion: old and new place, short where they can be. */
export function namesRows(names: AlbumNames, all: boolean, moved = false) {
  const from = commonFolder(names.from);
  const [first = '', ...others] = names.from;
  const more = others.slice(0, 2).map((folder) =>
    folderText(within(folder, from))
  );
  if (others.length > more.length) {
    more.push(count(others.length - more.length, 'other', 'others'));
  }
  const total = names.files.length + names.stayingCount;
  const long = total > SHORT_LIST;
  const open = all || !long;
  return {
    folder: {
      old: joined([folderText(first), ...more]),
      new: folderText(names.to),
    },
    files: (open ? names.files : names.files.slice(0, FEW_FILES)).map(
      (file) => ({
        old: within(file.old, from),
        new: within(file.new, names.to),
        isLyrics: file.kind === 'lyrics',
      }),
    ),
    staying: open
      ? names.staying.map(({ path, reason }) => ({
        name: within(path, from),
        reason: stayReasons[reason] ?? stayReasons.unknown,
      }))
      : [],
    stayTitle: moved ? 'Stayed where they were' : 'Stay where they are',
    stayNotes: open ? stayNotes(names, moved) : [],
    toggle: long ? all ? 'Show fewer files' : `Show all ${total} files` : null,
  };
}

/** Whether it stays in the album's folder, which has its name already. */
const isBeside = ({ to }: AlbumNames, { path }: { path: string }) =>
  path.slice(0, path.lastIndexOf('/')) === to;

function stayNotes(names: AlbumNames, moved: boolean): string[] {
  const hidden = names.stayingCount - names.staying.length;
  const folders = joined(names.sharedFolders.map(folderText));
  return [
    ...(hidden > 0
      ? [`And ${count(hidden, 'other file', 'other files')}.`]
      : []),
    ...(hidden > 0 || names.staying.some((file) => !isBeside(names, file))
      ? [
        moved
          ? 'Their folder stayed, because it was not empty.'
          : 'Their folder stays, because it is not empty.',
      ]
      : []),
    ...(names.sharedFolders.length
      ? [
        moved
          ? `Songs of other albums were in ${folders} too, so everything else stayed there.`
          : `Songs of other albums are in ${folders} too, so everything else stays there.`,
      ]
      : []),
  ];
}

export const accessText =
  "New folders can't get the owner, group and permissions of the old ones. Other programs may not be able to read the music there.";

/** Where a suggestion is now. What went wrong is told apart from this. */
export function namesState(
  proposal: Proposal,
  moves: FileMoves | null,
): string {
  if (waits(proposal)) {
    // Its message says that it is tried again.
    if (proposal.publication?.error) return '';
    if (moves?.waitingFor === 'scan') {
      return 'Waiting for the scan. The files move by themselves when it ends.';
    }
    if (moves?.waitingFor === 'interrupted') {
      return 'Waiting. An earlier move has to be finished first.';
    }
    if (moves && moves.albumCount - moves.doneCount > 1) {
      return 'Moving, or waiting for its turn.';
    }
    return proposal.state === 'accepted' ? 'Moving back.' : 'Moving.';
  }
  if (proposal.publication?.state === 'failed') return '';
  switch (proposal.state) {
    case 'accepted':
      return 'Moved.';
    case 'rejected':
      return proposal.details.isUndone === true
        ? 'Undone. The files have their old names again.'
        : 'Dismissed.';
    case 'edited':
      return 'No longer current.';
    case 'open':
      return '';
  }
}

/** How far many albums got. A single one tells it in its row, and is only here
 * while it can still be stopped. */
export function movesText(moves: FileMoves | null): string | null {
  if (!moves) return null;
  if (moves.albumCount < 2) {
    return moves.waitingFor === 'scan'
      ? '1 album is waiting for the scan.'
      : null;
  }
  const waiting = {
    scan: ' Waiting for the scan.',
    interrupted: ' Waiting. An earlier move has to be finished first.',
  };
  return `${moves.doneCount} of ${moves.albumCount} albums done.${
    moves.waitingFor ? waiting[moves.waitingFor] : ''
  }`;
}

import type { TagField } from '../protocol/admin.ts';
import { ApiError } from '../protocol/errors.ts';
import type { JsonValue, Song } from '../protocol/types.ts';
import type { Proposal } from './admin-proposals.ts';

const fieldLabels = {
  title: 'Title',
  artists: 'Artists',
  album: 'Album',
  albumArtists: 'Album artists',
  genre: 'Genre',
  trackNumber: 'Track number',
} as const;

export function tagFixSongLabel(
  song: Pick<Song, 'label' | 'artistLabel' | 'albumLabel'>,
): string {
  return `${song.label} - ${song.artistLabel}${
    song.albumLabel ? `, ${song.albumLabel}` : ''
  }`;
}

export function proposalSongHeading(proposal: Proposal, song: Song | null) {
  if (song) {
    return {
      title: song.label,
      label: tagFixSongLabel(song),
      context: `${song.artistLabel}${
        song.albumLabel ? `, ${song.albumLabel}` : ''
      }`,
      albumId: song.albumId,
    };
  }
  const fields = proposal.details.fields;
  const title = fields && typeof fields === 'object' && !Array.isArray(fields)
    ? fields.title
    : null;
  const text = title && typeof title === 'object' && !Array.isArray(title)
    ? [title.before, title.after].flatMap((value) =>
      Array.isArray(value) ? value : []
    )
      .find((value) => typeof value === 'string' && value.length > 0)
    : undefined;
  return {
    title: typeof text === 'string' ? visibleTagText(text) : 'Untitled song',
    context: 'No longer in the library',
    label: 'No longer in the library',
    albumId: null,
  };
}
export function tagFix(proposal: Pick<Proposal, 'kind' | 'source'>): boolean {
  return proposal.kind === 'fields' && proposal.source === 'cleanup';
}

export function reasonText(reason: unknown): string {
  switch (reason) {
    case 'transport_characters':
      return 'Invisible characters or extra spaces';
    case 'title_cleanup':
      return 'Downloaded title';
    case 'filename':
      return 'Missing tags found in the file name';
    case 'youtube_category':
      return 'Video category';
    case 'encoding_roundtrip':
      return 'Broken text encoding';
    default:
      return 'Suggested tag correction';
  }
}

function values(value: JsonValue | undefined): value is string[] | null {
  return value === null ||
    Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function visibleTagText(text: string): string {
  return text.replace(
    /[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}\u00a0]|^ +| +$| {2,}/gu,
    (value) =>
      [...value].map((char) =>
        char === ' '
          ? '[space]'
          : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`
      ).join(''),
  );
}

export interface TagTextPart {
  text: string;
  changed: boolean;
}

/** Hirschberg's LCS uses linear memory even for very long stored tag values. */
function tagMatchLengths(a: string[], b: string[]) {
  const row = new Uint32Array(b.length + 1);
  for (const char of a) {
    let diagonal = 0;
    for (let j = 0; j < b.length; j++) {
      const previous = row[j + 1];
      row[j + 1] = char === b[j] ? diagonal + 1 : Math.max(row[j], previous);
      diagonal = previous;
    }
  }
  return row;
}

function tagMatches(
  a: string[],
  b: string[],
  ai = 0,
  bi = 0,
): [number, number][] {
  if (!a.length || !b.length) return [];
  if (a.length === 1) {
    const index = b.indexOf(a[0]);
    return index < 0 ? [] : [[ai, bi + index]];
  }
  const middle = Math.floor(a.length / 2);
  const left = tagMatchLengths(a.slice(0, middle), b);
  const right = tagMatchLengths(a.slice(middle).reverse(), b.slice().reverse());
  let split = 0;
  for (let j = 1; j <= b.length; j++) {
    if (left[j] + right[b.length - j] > left[split] + right[b.length - split]) {
      split = j;
    }
  }
  return [
    ...tagMatches(a.slice(0, middle), b.slice(0, split), ai, bi),
    ...tagMatches(a.slice(middle), b.slice(split), ai + middle, bi + split),
  ];
}

/** Ordered character diff, after making otherwise invisible changes legible. */
export function tagTextDiff(before: string, after: string) {
  const a = [...visibleTagText(before)];
  const b = [...visibleTagText(after)];
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix && suffix < b.length - prefix &&
    a[a.length - suffix - 1] === b[b.length - suffix - 1]
  ) suffix++;
  const matches: [number, number][] = [
    ...Array.from({ length: prefix }, (_, i): [number, number] => [i, i]),
    ...tagMatches(
      a.slice(prefix, a.length - suffix),
      b.slice(prefix, b.length - suffix),
      prefix,
      prefix,
    ),
    ...Array.from(
      { length: suffix },
      (
        _,
        i,
      ): [number, number] => [a.length - suffix + i, b.length - suffix + i],
    ),
    [a.length, b.length],
  ];
  const previous: TagTextPart[] = [];
  const next: TagTextPart[] = [];
  function append(parts: TagTextPart[], text: string, changed: boolean) {
    const last = parts.at(-1);
    if (last?.changed === changed) last.text += text;
    else parts.push({ text, changed });
  }
  let i = 0, j = 0;
  for (const [ai, bi] of matches) {
    while (i < ai) append(previous, a[i++], true);
    while (j < bi) append(next, b[j++], true);
    if (i < a.length && j < b.length) {
      append(previous, a[i++], false);
      append(next, b[j++], false);
    }
  }
  return { before: previous, after: next };
}

export function proposalFields(proposal: Pick<Proposal, 'kind' | 'details'>) {
  const fields = proposal.details.fields;
  if (
    proposal.kind !== 'fields' || !fields || typeof fields !== 'object' ||
    Array.isArray(fields)
  ) return [];
  return (Object.keys(fieldLabels) as TagField[]).flatMap((field) => {
    const fix = fields[field];
    if (
      !fix || typeof fix !== 'object' || Array.isArray(fix) ||
      !values(fix.before) || !values(fix.after)
    ) return [];
    const before = fix.before?.length ? fix.before : [''];
    const after = fix.after?.length ? fix.after : [''];
    return [{
      field,
      label: fieldLabels[field],
      reason: reasonText(fix.reason),
      selection: Array.isArray(proposal.details.selectedFields)
        ? proposal.details.selectedFields.includes(field)
          ? null
          : 'Left as it was'
        : null,
      values: Array.from(
        { length: Math.max(before.length, after.length) },
        (_, i) => tagTextDiff(before[i] ?? '', after[i] ?? ''),
      ),
    }];
  });
}

export function tagFixState(proposal: Proposal): string {
  if (proposal.publication?.state === 'pending') {
    return 'Applying';
  }
  if (proposal.publication?.state === 'failed') return 'Failed';
  if (proposal.state === 'accepted') return 'Applied';
  if (proposal.state === 'rejected') {
    const receipt = proposal.details.fieldPublication;
    return receipt && typeof receipt === 'object' && !Array.isArray(receipt) &&
        receipt.direction === 'revert' && receipt.completed === true
      ? 'Undone'
      : 'Dismissed';
  }
  if (proposal.state === 'edited') return 'No longer current';
  return '';
}

export function tagFixCanDecide(proposal: Proposal): boolean {
  return proposal.state === 'open' && proposal.publication?.state !== 'pending';
}

/** A fix that its file can't take can only be dismissed. */
export function tagFixCanApply(proposal: Proposal): boolean {
  return tagFixCanDecide(proposal) && !proposal.refusal;
}

export function refusedFixesText(count: number): string {
  return `${count} ${
    count === 1 ? 'song has a fix' : 'songs have fixes'
  } that can't be saved.`;
}

/** The server takes another choice until it may have replaced the file. */
export function tagFixChoiceLocked(proposal: Proposal): boolean {
  if (!tagFixCanDecide(proposal)) return true;
  const receipt = proposal.details.fieldPublication;
  return !!receipt && typeof receipt === 'object' && !Array.isArray(receipt) &&
    !!receipt.stagedFileHash;
}

/** `excluded` is this page's own choice; without one, a failed attempt shows
 * the fields it was asked to write. */
export function proposalFieldChecked(
  proposal: Proposal,
  field: TagField,
  excluded?: TagField[],
): boolean {
  const selected = proposal.details.selectedFields;
  if (
    Array.isArray(selected) &&
    (tagFixChoiceLocked(proposal) ||
      !excluded && proposal.publication?.state === 'failed')
  ) {
    return selected.includes(field);
  }
  return !excluded?.includes(field);
}

export function proposalError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'proposal_changed') {
      return 'The file has changed since this suggestion. It was left alone.';
    }
    if (error.code === 'file_refused') return error.message;
    if (error.code === 'library_read_only') {
      return 'This library is read-only. Tag fixes cannot be applied or undone.';
    }
    return error.message;
  }
  return 'Request failed. Try again.';
}

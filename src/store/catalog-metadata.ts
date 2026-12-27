// SQL representation of catalog metadata. The scanner supplies facts; only the
// store knows columns, literals and read projections.
import { esc } from './engine.ts';
import type { Row, RowValue } from './row-sets.ts';
import type { AlbumMetadata, SongMetadata } from '../metadata.ts';

export const songMetadataColumns: Record<keyof SongMetadata, string> = {
  bitRate: 'bit_rate',
  bitDepth: 'bit_depth',
  sampleRate: 'sample_rate',
  channels: 'channels',
  trackGain: 'track_gain',
  trackPeak: 'track_peak',
  albumGain: 'album_gain',
  albumPeak: 'album_peak',
  baseGain: 'base_gain',
  recordingMbid: 'recording_mbid',
  artistMbid: 'artist_mbid',
  albumArtistMbid: 'album_artist_mbid',
  isrc: 'isrc',
  genres: 'genres',
  moods: 'moods',
  comment: 'comment',
  sortTitle: 'sort_title',
  artistSortName: 'artist_sort_name',
  albumArtistSortName: 'album_artist_sort_name',
  bpm: 'bpm',
  explicit: 'explicit',
  discSubtitle: 'disc_subtitle',
  albumMbid: 'album_mbid',
  recordLabels: 'record_labels',
  releaseTypes: 'release_types',
  releaseDate: 'release_date',
  originalReleaseDate: 'original_release_date',
  compilation: 'compilation',
  version: 'version',
  albumSortName: 'album_sort_name',
  tagDetails: 'tag_details',
  videoWidth: 'video_width',
  videoHeight: 'video_height',
};
export const albumMetadataColumns: Record<keyof AlbumMetadata, string> = {
  musicBrainzId: 'musicbrainz_id',
  recordLabels: 'record_labels',
  releaseTypes: 'release_types',
  genres: 'genres',
  moods: 'moods',
  releaseDate: 'release_date',
  originalReleaseDate: 'original_release_date',
  compilation: 'compilation',
  version: 'version',
  sortName: 'sort_name',
  explicit: 'explicit',
  discTitles: 'disc_titles',
  artistDetails: 'artist_details',
};

const jsonFields = ['discTitles', 'tagDetails', 'artistDetails'];

export function metadataSelect(
  columns: Record<string, string>,
  alias: string,
  aggregate = false,
): string {
  const entries = Object.entries(columns).flatMap(([key, column]) => {
    const raw = `${alias}.${column}`;
    const value =
      ['isrc', 'genres', 'moods', 'recordLabels', 'releaseTypes'].includes(key)
        ? `COALESCE(${raw}, []::VARCHAR[])`
        : key === 'discTitles'
        ? `COALESCE(${raw}, '[]'::JSON)`
        : key === 'compilation'
        ? `COALESCE(${raw}, false)`
        : raw;
    return [esc(key), aggregate ? `first(${value})` : value];
  });
  // An unscanned row has no metadata facts at all. Keep that distinct from a
  // scanned row with known-empty tags; wire defaults belong to each hat.
  const present = Object.values(columns).map((column) => {
    const raw = `${alias}.${column}`;
    return `${aggregate ? `first(${raw})` : raw} IS NOT NULL`;
  }).join(' OR ');
  return `CASE WHEN ${present} THEN json_object(${
    entries.join(', ')
  })::VARCHAR ELSE NULL END AS metadata_json`;
}

/** The metadata columns of a row. Without metadata all of them are NULL. */
export function metadataRow(
  table: 'files' | 'albums',
  metadata: SongMetadata | AlbumMetadata | undefined,
): Row {
  const columns = table === 'files'
    ? songMetadataColumns
    : albumMetadataColumns;
  return Object.fromEntries(
    Object.entries(columns).map(([key, column]) => {
      const value = (metadata as unknown as Record<string, unknown>)?.[key];
      return [
        column,
        value != null && jsonFields.includes(key)
          ? JSON.stringify(value)
          : value as RowValue | undefined,
      ];
    }),
  );
}

import { episodeStatus } from '../../client/podcasts.ts';
import type { Episode } from '../../protocol/types.ts';

export function EpisodeStatusBadge(props: { status: Episode['status'] }) {
  return (
    <span class='episode-status' data-status={props.status}>
      {episodeStatus(props.status).label}
    </span>
  );
}

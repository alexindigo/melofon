import { episodePlaybackStatus } from '../../client/podcasts.ts';
import type { Episode } from '../../protocol/types.ts';

export function EpisodeStatusBadge(props: {
  status: Episode['status'];
  playAfterDownload?: boolean;
}) {
  return (
    <span class='episode-status' data-status={props.status}>
      {episodePlaybackStatus(props.status, props.playAfterDownload).label}
    </span>
  );
}

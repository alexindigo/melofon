import { createEffect, createSignal } from 'solid-js';
import type { Artwork, QueueItem } from '../../protocol/types.ts';
import { useApp } from '../context.ts';
import { ArtworkImage } from '../primitives/ArtworkImage.tsx';

export function PlaybackArtwork(props: {
  media?: QueueItem['reference'];
  artwork?: Artwork | null;
  size: number;
}) {
  const { playback, queue } = useApp();
  const [artwork, setArtwork] = createSignal<Artwork | null>(null);
  let slot!: HTMLSpanElement;
  createEffect(
    () =>
      props.artwork
        ? undefined
        : [props.media, playback().queue, queue.artworkRevision()] as const,
    (fallback) => {
      setArtwork(null);
      if (!fallback) return;
      const [reference, targetQueue] = fallback;
      if (!reference) return;
      const controller = new AbortController();
      const observer = new IntersectionObserver((entries) => {
        if (
          controller.signal.aborted ||
          !entries.some((entry) => entry.isIntersecting)
        ) return;
        observer.disconnect();
        void targetQueue.artwork(reference, controller.signal).then((art) => {
          if (!controller.signal.aborted) setArtwork(art);
        }).catch(() => {
          // ArtworkImage already renders the missing-cover state.
        });
      });
      observer.observe(slot);
      return () => {
        observer.disconnect();
        controller.abort();
      };
    },
  );
  return (
    <span class='playback-artwork' ref={slot}>
      <ArtworkImage artwork={props.artwork ?? artwork()} size={props.size} />
    </span>
  );
}

type ManagementRequest = { kind: 'players' } | {
  kind: 'speakers';
  needsSpeaker?: boolean;
};

/** An open modal owns feedback; only speaker recovery already shows this error. */
export function noTargetPresentation(request: ManagementRequest | null) {
  if (!request) return 'open-recovery';
  if (request.kind === 'speakers' && request.needsSpeaker) return 'recovering';
  return 'notice';
}

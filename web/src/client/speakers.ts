import { ApiError } from '../protocol/errors.ts';
import type { ApiResponse } from '../protocol/responses.ts';
import type {
  ApiFeature,
  ConnectionStrategy,
  PlayerDetails,
  Speaker,
  SpeakerEntry,
  SpeakerError,
  SpeakerPairing,
} from '../protocol/types.ts';
import type { ApiClient, ApiOptions } from './api.ts';
import type { EventBus } from './events.ts';
import { playerPath, volumeLevel } from './players.ts';
import { createState, type StateFactory } from './state.ts';

export function isSpeaker(entry: SpeakerEntry): entry is Speaker {
  return 'protocol' in entry;
}

/** The detail route can answer with an ignored speaker's identity alone. */
export function visibleSpeaker(entry: SpeakerEntry): Speaker {
  if (isSpeaker(entry)) return entry;
  throw new ApiError(404, {
    code: 'not_found',
    message: 'Speaker not found',
  });
}

export function joinedRooms(
  player: PlayerDetails | null,
  entries: readonly SpeakerEntry[],
) {
  const inventory = new Map(
    entries.filter(isSpeaker).map((speaker) => [speaker.id, speaker]),
  );
  return (player?.speakers ?? []).map((member) => ({
    member,
    speaker: inventory.get(member.id),
  }));
}

export function isRoomError(error: unknown): error is ApiError {
  return error instanceof ApiError &&
    ['target_unavailable', 'speaker_busy'].includes(error.code);
}

export function acceptsPin(speaker: Speaker | undefined): boolean {
  const airplay = speaker?.airplay;
  return !!airplay && (airplay.pairing?.state === 'awaitingPin' ||
    (!airplay.pairing && airplay.authentication === 'pinRequired'));
}

export function validPin(pin: string): boolean {
  return /^[0-9]{4}$/.test(pin);
}

export function pairingInProgress(
  pairing: SpeakerPairing | null | undefined,
): boolean {
  return pairing?.state === 'preparing' || pairing?.state === 'awaitingPin' ||
    pairing?.state === 'pairing';
}

export function pairingProgress(speaker: Speaker): string {
  const pairing = speaker.airplay?.pairing;
  switch (pairing?.state) {
    case 'preparing':
      return 'Waiting for the speaker to display a PIN.';
    case 'awaitingPin':
      return 'Enter the PIN shown by the speaker.';
    case 'pairing':
      return 'Checking the PIN with the speaker.';
    case 'complete':
      return pairing.isSaved
        ? 'Speaker paired and saved.'
        : 'Speaker paired for this server session. Adopt the speaker to save the pairing.';
    case 'failed':
      return pairing.error?.code === 'pairing_timeout'
        ? 'Pairing timed out. Pair again to request a new PIN.'
        : pairing.error?.message || 'Pairing failed. Try again.';
    case 'cancelled':
      return 'The server ended pairing. Pair again to request a new PIN.';
    default:
      return acceptsPin(speaker)
        ? 'Enter the PIN shown by the speaker.'
        : 'Start pairing to request a PIN from the speaker.';
  }
}

export function speakerRecovery(
  speaker: Speaker | undefined,
): 'password' | 'pin' | 'retry' | null {
  if (!speaker?.airplay) return null;
  if (speaker.airplay.authentication === 'passwordRequired') return 'password';
  if (
    speaker.airplay.authentication === 'pinRequired' ||
    pairingInProgress(speaker.airplay.pairing)
  ) return 'pin';
  return 'retry';
}

export type AttachResult = { transferFrom: string | null } | undefined;

function conflictingOwner(error: unknown): string | null | undefined {
  if (
    error instanceof ApiError && error.status === 409 &&
    error.code === 'speaker_owner_conflict'
  ) {
    const owner = error.details?.owner;
    if (owner === null || typeof owner === 'string') return owner;
  }
}

interface SpeakersState {
  entries: SpeakerEntry[];
  pairingSpeaker: Speaker | null;
  pairingId: string | null;
  pairingBusy: boolean;
  checkingPairing: boolean;
  pairingError: unknown;
  loading: boolean;
  error: unknown;
  roomErrors: Readonly<Record<string, SpeakerError>>;
}

const empty: SpeakersState = {
  entries: [],
  pairingSpeaker: null,
  pairingId: null,
  pairingBusy: false,
  checkingPairing: false,
  pairingError: null,
  loading: false,
  error: null,
  roomErrors: {},
};

export function createSpeakers(ports: {
  api: ApiClient;
  events: Pick<EventBus, 'onChanged' | 'onReconnect'>;
  featureAvailable(name: ApiFeature): boolean;
  refreshPlayers(ids: readonly string[]): Promise<unknown>;
  factory?: StateFactory;
}) {
  const { api } = ports;
  const store = (ports.factory ?? createState)(empty);
  let generation: number | null = null;
  let visible = false;
  let pairingVisible = false;
  let listRead: AbortController | undefined;
  let detailRead: AbortController | undefined;

  function current(): boolean {
    return generation === api.generation;
  }

  function speakerPath(id: string): string {
    return `/speakers/${encodeURIComponent(id)}`;
  }

  async function refresh(): Promise<void> {
    if (!current()) return;
    listRead?.abort();
    const read = listRead = new AbortController();
    store.update({ loading: true });
    try {
      const { data } = await api.request<ApiResponse<'GET /speakers'>>(
        '/speakers?includeIgnored=true',
        { signal: read.signal },
      );
      if (current() && listRead === read) {
        store.update({ entries: data.speakers, error: null });
      }
    } catch (error) {
      if (current() && listRead === read) store.update({ error });
    } finally {
      if (current() && listRead === read) {
        listRead = undefined;
        store.update({ loading: false });
      }
    }
  }

  async function detail(id: string, signal?: AbortSignal): Promise<Speaker> {
    const { data } = await api.request<ApiResponse<'GET /speakers/{id}'>>(
      speakerPath(id),
      { signal },
    );
    return visibleSpeaker(data.speaker);
  }

  async function refreshPairing(): Promise<void> {
    const id = store.state.pairingId;
    if (!current() || !id || store.state.pairingBusy) return;
    detailRead?.abort();
    const read = detailRead = new AbortController();
    try {
      const speaker = await detail(id, read.signal);
      if (current() && detailRead === read) {
        store.update({ pairingSpeaker: speaker });
      }
    } catch (error) {
      if (current() && detailRead === read) {
        store.update({ pairingError: error });
      }
    } finally {
      if (detailRead === read) {
        detailRead = undefined;
        store.update({ checkingPairing: false });
      }
    }
  }

  function reset(): void {
    generation = null;
    visible = false;
    pairingVisible = false;
    listRead?.abort();
    detailRead?.abort();
    listRead = detailRead = undefined;
    store.update(empty);
  }

  function activate(): void {
    if (!current()) {
      reset();
      generation = api.generation;
    }
  }

  function show(next: boolean): Promise<void> | undefined {
    if (next) activate();
    if (visible === next) return;
    visible = next;
    if (visible) return refresh();
  }

  function setRoomError(id: string, error: SpeakerError | null): void {
    const roomErrors = { ...store.state.roomErrors };
    if (error) roomErrors[id] = { code: error.code, message: error.message };
    else delete roomErrors[id];
    store.update({ roomErrors });
  }

  function reportRoomError(
    error: unknown,
    player: PlayerDetails | null,
  ): string | null {
    if (!isRoomError(error)) return null;
    const affected = error.details?.speakerId;
    const id = typeof affected === 'string'
      ? affected
      : player?.speakers.length === 1
      ? player.speakers[0].id
      : null;
    if (!id) return null;
    activate();
    setRoomError(id, error);
    if (visible) void refresh();
    return id;
  }

  async function mutate(
    path: string,
    options: ApiOptions,
    speakerId?: string,
    players: readonly string[] = [],
  ): Promise<void> {
    if (!current()) return;
    const at = generation;
    const applies = () => current() && at === generation;
    let affected = players;
    if (speakerId) setRoomError(speakerId, null);
    try {
      await api.request(path, { ...options, priority: 'interactive' });
    } catch (error) {
      if (!applies()) return;
      const owner = conflictingOwner(error);
      if (owner && !players.includes(owner)) affected = [...players, owner];
      if (speakerId && isRoomError(error)) setRoomError(speakerId, error);
      else throw error;
    } finally {
      if (applies()) {
        await Promise.all([
          refresh(),
          affected.length && ports.refreshPlayers(affected),
        ]);
      }
    }
  }

  function membership(playerId: string, id: string): string {
    return `${playerPath(playerId)}${speakerPath(id)}`;
  }

  async function attach(
    playerId: string,
    id: string,
    confirmedOwner?: string | null,
  ): Promise<AttachResult> {
    if (!current()) return;
    const at = generation;
    const applies = () => current() && generation === at;
    const conditional = ports.featureAvailable('speaker-transfer-precondition');
    let owner = confirmedOwner;
    if (!conditional || owner === undefined) {
      const speaker = await detail(id);
      if (!applies() || speaker.playerId === playerId) return;
      owner = speaker.playerId;
      if (owner !== null && owner !== confirmedOwner) {
        return { transferFrom: owner };
      }
    }
    try {
      await mutate(
        membership(playerId, id),
        {
          method: 'PUT',
          ...(conditional && { body: { expectedOwner: owner } }),
        },
        id,
        owner ? [playerId, owner] : [playerId],
      );
    } catch (error) {
      if (!applies()) return;
      const latest = conflictingOwner(error);
      if (latest === undefined) throw error;
      if (latest !== playerId) return { transferFrom: latest };
    }
  }

  function detach(playerId: string, id: string): Promise<void> {
    return mutate(membership(playerId, id), { method: 'DELETE' }, id, [
      playerId,
    ]);
  }

  function link(
    playerId: string,
    id: string,
    isLinked: boolean,
  ): Promise<void> {
    return mutate(
      membership(playerId, id),
      { method: 'PATCH', body: { isLinked } },
      id,
      [playerId],
    );
  }

  function setVolume(id: string, value: number): Promise<void> | undefined {
    const speaker = store.state.entries.find((entry) => entry.id === id);
    if (
      !speaker || !isSpeaker(speaker) ||
      speaker.abilities?.isVolumeSupported === false || !Number.isFinite(value)
    ) return;
    return mutate(`${speakerPath(id)}/volume`, {
      method: 'PUT',
      body: { volume: volumeLevel(value) },
    }, id);
  }

  function add(address: string): Promise<void> {
    return mutate('/speakers', {
      method: 'POST',
      body: { protocol: 'airplay', address },
    });
  }

  function speakerAction(
    id: string,
    action: 'adopt' | 'ignore' | 'unignore' | 'forget' | 'retry',
  ): Promise<void> {
    const speaker = store.state.entries.find((entry) => entry.id === id);
    const owner = speaker && isSpeaker(speaker) ? speaker.playerId : null;
    const suffix = action === 'forget'
      ? ''
      : `/${action === 'unignore' ? 'ignore' : action}`;
    const method = action === 'forget' || action === 'unignore'
      ? 'DELETE'
      : 'POST';
    return mutate(
      `${speakerPath(id)}${suffix}`,
      { method },
      id,
      owner ? [owner] : [],
    );
  }

  function setStrategy(
    id: string,
    connectionStrategy: ConnectionStrategy,
  ): Promise<void> {
    return mutate(speakerPath(id), {
      method: 'PATCH',
      body: { connectionStrategy },
    }, id);
  }

  function setPassword(id: string, password: string | null): Promise<void> {
    return mutate(
      `${speakerPath(id)}/password`,
      password === null
        ? { method: 'DELETE' }
        : { method: 'PUT', body: { password } },
      id,
    );
  }

  function showPairing(id: string): Promise<void> | undefined {
    if (!current()) return;
    pairingVisible = true;
    if (store.state.pairingId !== id) {
      const speaker = store.state.entries.find((item) => item.id === id);
      store.update({
        pairingId: id,
        pairingSpeaker: speaker && isSpeaker(speaker) ? speaker : null,
        pairingBusy: false,
        pairingError: null,
      });
    }
    store.update({ checkingPairing: true, pairingError: null });
    return refreshPairing();
  }

  function closePairing(): void {
    pairingVisible = false;
  }

  async function pairingAction(
    action: 'pair' | 'pin' | 'cancel',
    pin?: string,
  ): Promise<boolean | undefined> {
    const { pairingId: id, pairingBusy, checkingPairing, pairingSpeaker } =
      store.state;
    if (
      !current() || !id || !pairingSpeaker?.airplay || pairingBusy ||
      checkingPairing
    ) return;
    if (
      action === 'pair' && pairingInProgress(pairingSpeaker.airplay.pairing)
    ) return;
    if (
      action === 'pin' &&
      (!pin || !validPin(pin) || !acceptsPin(pairingSpeaker))
    ) return;
    if (
      action === 'cancel' && (!ports.featureAvailable('speaker-pair-cancel') ||
        !pairingInProgress(pairingSpeaker.airplay.pairing))
    ) return;
    detailRead?.abort();
    detailRead = undefined;
    const at = generation;
    const applies = () =>
      current() && generation === at && store.state.pairingId === id;
    let cancelled = false;
    store.update({ pairingBusy: true, pairingError: null });
    try {
      const result = await api.request<
        ApiResponse<'POST /speakers/{id}/pair' | 'POST /speakers/{id}/pin'>
      >(
        `${speakerPath(id)}/${action === 'cancel' ? 'pair' : action}`,
        {
          method: action === 'cancel' ? 'DELETE' : 'POST',
          priority: 'interactive',
          ...(pin === undefined ? {} : { body: { pin } }),
        },
      );
      cancelled = action === 'cancel';
      if (applies()) {
        store.update({
          pairingSpeaker: {
            ...pairingSpeaker,
            airplay: cancelled
              ? {
                ...pairingSpeaker.airplay,
                authentication: 'none',
                pairing: null,
              }
              : { ...pairingSpeaker.airplay, pairing: result.data.pairing },
          },
        });
      }
    } catch (error) {
      if (applies()) store.update({ pairingError: error });
    } finally {
      if (applies()) {
        store.update({ pairingBusy: false });
        await refreshPairing();
      }
    }
    return cancelled && applies() && pairingVisible;
  }

  function refreshVisible(): void {
    if (visible) void refresh();
    if (
      pairingVisible ||
      pairingInProgress(store.state.pairingSpeaker?.airplay?.pairing)
    ) void refreshPairing();
  }

  const unwatch = ports.events.onChanged((changes) => {
    if (changes.speakers) refreshVisible();
    else if (changes.players?.aspects.includes('volume') && visible) {
      void refresh();
    }
  });
  const unlisten = ports.events.onReconnect(refreshVisible);

  function dispose(): void {
    reset();
    unwatch();
    unlisten();
  }

  return {
    get state() {
      return store.state;
    },
    show,
    reset,
    dispose,
    refresh,
    attach,
    detach,
    link,
    setVolume,
    add,
    speakerAction,
    setStrategy,
    setPassword,
    reportRoomError,
    showPairing,
    closePairing,
    startPairing: () => pairingAction('pair'),
    cancelPairing: () => pairingAction('cancel'),
    submitPin: (pin: string) => pairingAction('pin', pin),
  };
}

export type Speakers = ReturnType<typeof createSpeakers>;

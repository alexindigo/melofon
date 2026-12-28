// Pure CPU/no-answer observations for the manual household probe. No process,
// clock or network access: the caller supplies observations of one real server.
export type CpuStat = { ticks: number; started: number };

/** Linux stat's command may contain spaces and parentheses. Field offsets are
 * relative to the state after the final ')', not to whitespace in the command. */
export function readCpuStat(text: string): CpuStat {
  const end = text.lastIndexOf(')');
  if (!/^[1-9]\d*\s+\(/.test(text) || end < text.indexOf('(')) {
    throw new Error('Malformed process stat');
  }
  const fields = text.slice(end + 1).trim().split(/\s+/);
  const values = [fields[11], fields[12], fields[19]];
  if (
    !/^\s+[A-Za-z]\s+/.test(text.slice(end + 1)) ||
    values.some((value) =>
      value === undefined || !/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value))
    )
  ) throw new Error('Malformed process CPU stat');
  const [user, system, started] = values.map(Number);
  const ticks = user + system;
  if (!Number.isSafeInteger(ticks)) {
    throw new Error('Malformed process CPU ticks');
  }
  return { ticks, started };
}

export type BusySample = CpuStat & {
  atMs: number;
  pid: number;
  ticksPerSecond: number;
  quiet: boolean;
  writeHeld: boolean;
  restarting: boolean;
  serverSilentMs: number;
  hostHealthy: boolean;
};

export type BusyAlarm = 'busy-loop' | 'unanswered-without-write-hold';
export type BusyObservation = {
  /** One core is 100%; null until this process has a CPU window. */
  cpuPercent: number | null;
  busyMs: number;
  noAnswerMs: number;
  alarms: BusyAlarm[];
};

/** Only consecutive observed windows count. CPU measurement continues during
 * demand/holds, but a mixed eligible/ineligible window cannot accuse a server. */
export function createBusyWatchdog() {
  let previous: BusySample | null = null;
  let cpuBase: BusySample | null = null;
  let cpuWindowEligible = false;
  let cpuPercent: number | null = null;
  let busyMs = 0;
  let noAnswerMs = 0;
  let busyReported = false;
  let noAnswerReported = false;

  return {
    observe(sample: BusySample): BusyObservation {
      const eligible = !sample.writeHeld && !sample.restarting &&
        sample.hostHealthy;
      const busyEligible = eligible && sample.quiet;
      const unanswered = eligible && sample.serverSilentMs >= 1_000;
      const sameProcess = previous !== null &&
        previous.pid === sample.pid && previous.started === sample.started;
      const elapsedMs = previous === null ? 0 : sample.atMs - previous.atMs;
      const continuous = sameProcess && elapsedMs >= 0 && elapsedMs <= 2_000;
      const previousUnanswered = previous !== null &&
        !previous.writeHeld && !previous.restarting && previous.hostHealthy &&
        previous.serverSilentMs >= 1_000;
      const resetCpu = !sameProcess || elapsedMs < 0 ||
        previous !== null && (
            sample.ticks < previous.ticks ||
            sample.ticksPerSecond !== previous.ticksPerSecond
          );

      // Silence before the first qualifying observation was not observed.
      if (!continuous || !unanswered || !previousUnanswered) {
        noAnswerMs = 0;
        noAnswerReported = false;
      } else {
        noAnswerMs += elapsedMs;
      }
      if (!continuous || resetCpu || !busyEligible) {
        busyMs = 0;
        busyReported = false;
      }

      if (resetCpu || cpuBase === null) {
        cpuBase = { ...sample };
        cpuWindowEligible = busyEligible;
        cpuPercent = null;
      } else {
        cpuWindowEligible = cpuWindowEligible && busyEligible && continuous;
        const windowMs = sample.atMs - cpuBase.atMs;
        if (windowMs >= 1_000) {
          cpuPercent = (sample.ticks - cpuBase.ticks) * 100_000 /
            (sample.ticksPerSecond * windowMs);
          if (cpuWindowEligible && cpuPercent >= 90) {
            busyMs += windowMs;
          } else {
            busyMs = 0;
            busyReported = false;
          }
          cpuBase = { ...sample };
          cpuWindowEligible = busyEligible;
        }
      }

      const alarms: BusyAlarm[] = [];
      if (busyMs >= 30_000 && !busyReported) {
        alarms.push('busy-loop');
        busyReported = true;
      }
      if (noAnswerMs >= 5_000 && !noAnswerReported) {
        alarms.push('unanswered-without-write-hold');
        noAnswerReported = true;
      }
      previous = { ...sample };
      return { cpuPercent, busyMs, noAnswerMs, alarms };
    },
  };
}

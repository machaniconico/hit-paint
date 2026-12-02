type ScheduleRelease = (release: () => void, delayMs: number) => () => void;

let scheduler: ScheduleRelease | undefined;

export function registerSnapshotTimer(schedule: ScheduleRelease): void {
  scheduler = schedule;
}

export function scheduleSnapshotRelease(release: () => void, delayMs: number): (() => void) | undefined {
  return scheduler?.(release, delayMs);
}

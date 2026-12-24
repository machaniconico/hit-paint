type ScheduleRelease = (release: () => void, delayMs: number) => () => void;

type CopyDestination = (source: Uint8ClampedArray) => Uint8ClampedArray | undefined;

let scheduler: ScheduleRelease | undefined;
let copyDestination: CopyDestination | undefined;
export let invalidateStrokeDestination: (() => void) | undefined;

export function registerStrokeDestination(copy?: CopyDestination, invalidate?: () => void): void {
  copyDestination = copy;
  invalidateStrokeDestination = invalidate && (() => {
    try {
      invalidate();
    } catch {
      registerStrokeDestination();
    }
  });
}

export function tryCopyStrokeDestination(source: Uint8ClampedArray): Uint8ClampedArray | undefined {
  try {
    return copyDestination?.(source);
  } catch {
    return undefined;
  }
}

export function registerSnapshotTimer(schedule: ScheduleRelease): void {
  scheduler = schedule;
}

export function scheduleSnapshotRelease(release: () => void, delayMs: number): (() => void) | undefined {
  return scheduler?.(release, delayMs);
}

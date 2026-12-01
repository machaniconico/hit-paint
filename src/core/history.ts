/**
 * Generic undo/redo stack. Each command carries its own undo()/redo() closures,
 * so callers (the store) decide how to capture state (pixel snapshots, structural
 * changes, etc.). Keeps a bounded history to cap memory.
 */
export interface Command {
  label: string;
  undo: () => void;
  redo: () => void;
}

export class History {
  private past: Command[] = [];
  private future: Command[] = [];
  constructor(private limit = 50) {}

  /** Record an already-applied command. Clears the redo stack. */
  push(cmd: Command): void {
    this.past.push(cmd);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }

  canUndo(): boolean { return this.past.length > 0; }
  canRedo(): boolean { return this.future.length > 0; }

  undo(): Command | undefined {
    const cmd = this.past.pop();
    if (!cmd) return undefined;
    cmd.undo();
    this.future.push(cmd);
    return cmd;
  }

  redo(): Command | undefined {
    const cmd = this.future.pop();
    if (!cmd) return undefined;
    cmd.redo();
    this.past.push(cmd);
    return cmd;
  }

  clear(): void { this.past = []; this.future = []; }
}

/** Helper: build a pixel-snapshot command for a single layer edit. */
export function pixelSnapshotCommand(
  label: string,
  getTarget: () => Uint8ClampedArray | undefined,
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
): Command {
  return {
    label,
    undo: () => { const t = getTarget(); if (t) t.set(before); },
    redo: () => { const t = getTarget(); if (t) t.set(after); },
  };
}

/**
 * Optional ownership-return hook. When supplied, the caller lends `before` to this
 * command; after the command has copied out every byte it needs (or determined the
 * edit was a no-op), the buffer is handed back so the caller can park and reuse it.
 */
export type BeforeBufferRelease = (before: Uint8ClampedArray) => void;

/**
 * Ownership contract: `before` must already be a snapshot the caller owns exclusively
 * (e.g. `layer.pixels.slice()` taken before the edit) — this function never mutates it
 * and may reuse it directly instead of re-slicing. `after` is expected to be the live,
 * still-mutable pixel buffer, so any part of it we keep must be sliced out immediately,
 * before the caller's next edit can overwrite it in place.
 *
 * `releaseBefore` is invoked only when this command no longer references `before`:
 * - a no-op (nothing retained), or
 * - a bounded diff after the changed ranges have been copied out.
 * It is never invoked for unequal lengths or a full snapshot, because those commands
 * keep `before` itself for undo.
 */
export function pixelDiffCommand(
  label: string,
  getTarget: () => Uint8ClampedArray | undefined,
  before: Uint8ClampedArray,
  after: Uint8ClampedArray,
  releaseBefore?: BeforeBufferRelease,
): Command {
  if (before.length !== after.length) {
    return pixelSnapshotCommand(label, getTarget, before, after.slice());
  }

  const length = before.length;
  // RGBA buffers are always a multiple of 4 bytes; comparing whole words instead of
  // individual bytes cuts the scan to a quarter of the iterations when both views are
  // 4-byte aligned. Misaligned buffers (slices with a non-multiple-of-4 byteOffset) fall
  // back to the byte-by-byte scan below.
  const canCompareWords =
    length % 4 === 0 && before.byteOffset % 4 === 0 && after.byteOffset % 4 === 0;

  let first = -1;
  let last = -1;

  if (canCompareWords) {
    const wordCount = length / 4;
    const beforeWords = new Uint32Array(before.buffer, before.byteOffset, wordCount);
    const afterWords = new Uint32Array(after.buffer, after.byteOffset, wordCount);
    let firstWord = -1;
    let lastWord = -1;
    for (let i = 0; i < wordCount; i++) {
      if (beforeWords[i] !== afterWords[i]) { firstWord = i; break; }
    }
    if (firstWord >= 0) {
      for (let i = wordCount - 1; i >= firstWord; i--) {
        if (beforeWords[i] !== afterWords[i]) { lastWord = i; break; }
      }
      first = firstWord * 4;
      last = lastWord * 4 + 3;
    }
  } else {
    for (let i = 0; i < length; i++) {
      if (before[i] !== after[i]) {
        if (first < 0) first = i;
        last = i;
      }
    }
  }

  if (first < 0) {
    releaseBefore?.(before);
    return { label, undo: () => {}, redo: () => {} };
  }

  const span = last - first + 1;
  if (span * 2 > length) {
    return pixelSnapshotCommand(label, getTarget, before, after.slice());
  }

  const beforeRange = before.slice(first, last + 1);
  const afterRange = after.slice(first, last + 1);
  releaseBefore?.(before);
  return {
    label,
    undo: () => {
      const t = getTarget();
      if (t && t.length >= first + beforeRange.length) t.set(beforeRange, first);
    },
    redo: () => {
      const t = getTarget();
      if (t && t.length >= first + afterRange.length) t.set(afterRange, first);
    },
  };
}

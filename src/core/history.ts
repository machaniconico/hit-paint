/**
 * Generic undo/redo stack. Each command carries its own undo()/redo() closures,
 * so callers (the store) decide how to capture state (pixel snapshots, structural
 * changes, etc.). Keeps a bounded history to cap memory.
 */
export const HISTORY_CONFLICT = Symbol('history-conflict');
export const SOURCE_DIMS_DECLINED = 'declined:sourceDims';
export const CAUSAL_ORDER_DECLINED = 'declined:causalOrder';
export type HistoryDecline = typeof SOURCE_DIMS_DECLINED | typeof CAUSAL_ORDER_DECLINED;

/** A prepared store change can distinguish a failed write from a failed observer. */
export class HistoryPublication {
  constructor(
    readonly publish: () => void,
    readonly wasPublished: () => boolean,
  ) {}
}

export interface Command {
  label: string;
  /** Consecutive commands with this key share the first undo and latest redo. */
  mergeKey?: string;
  ownerFrame?: string;
  pageWide?: boolean;
  /** 忘れた分を戻す関数を返せば、withRollback の例外時に戻される。 */
  forgetFrame?: (frameId: string) => void | (() => void);
  undo: () => unknown;
  redo: () => unknown;
}

interface HistoryEntry {
  command: Command;
  readonly seq: number;
  appliedKey: number;
  orphanedRedo?: boolean;
}

export class History {
  // Applied commands keep causal order. Undone commands are ordered
  // by their successful undo, so redo can pick the last undo across all frames.
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private clock = 0;
  private applying: true | HistoryPublication | undefined;
  /** 設定中は forgetFrame が返した復元関数を積む(withRollback 用)。 */
  static journal?: (() => void)[];
  constructor(private limit = 50) {}

  private get isApplying(): boolean {
    return this.applying === true || this.applying?.wasPublished() === false;
  }

  /** Record a command, optionally publishing its prepared initial change. */
  push(command: Command, publication?: HistoryPublication): void {
    if (this.isApplying) throw new Error('Cannot push during history replay');
    const oldPast = publication ? this.past.slice() : this.past;
    const oldFuture = this.future;
    const oldClock = this.clock;
    const tail = this.past[this.past.length - 1];
    if (command.mergeKey && tail?.command.mergeKey === command.mergeKey &&
        tail.command.ownerFrame === command.ownerFrame && tail.seq === this.clock) {
      this.past.pop();
      command = { ...command, undo: tail.command.undo };
    }
    const seq = ++this.clock;
    this.past.push({ command, seq, appliedKey: seq });
    this.future = command.ownerFrame === undefined
      ? []
      : this.future.filter((entry) => entry.orphanedRedo || entry.command.ownerFrame !== command.ownerFrame);
    this.trim();
    if (!publication) return;

    this.publish(publication, () => {
      this.past = oldPast;
      this.future = oldFuture;
      this.clock = oldClock;
    });
  }

  canUndo(ownerFrame?: string): boolean { return this.lastAppliedIndex(ownerFrame) >= 0; }
  canRedo(): boolean { return this.future.length > 0; }

  undo(ownerFrame?: string): Command | HistoryDecline | undefined {
    return this.apply(this.past, this.lastAppliedIndex(ownerFrame), this.future, 'undo');
  }

  redo(): Command | HistoryDecline | undefined {
    return this.apply(this.future, this.future.length - 1, this.past, 'redo');
  }

  private lastAppliedIndex(ownerFrame: string | undefined): number {
    if (ownerFrame === undefined) return this.past.length - 1;
    for (let index = this.past.length - 1; index >= 0; index -= 1) {
      if (this.past[index].command.ownerFrame === ownerFrame) return index;
    }
    return -1;
  }

  private trim(): void {
    if (this.past.length + this.future.length <= this.limit) return;
    // Evict applied geometry in application order to keep a contiguous suffix
    // that ends at the live canvas. Other entries retain their creation order.
    const appliedAge = (entry: HistoryEntry) => entry.command.pageWide ? entry.appliedKey : entry.seq;
    const oldestApplied = this.past.reduce((oldest, item, i) =>
      appliedAge(item) < appliedAge(this.past[oldest]) ? i : oldest, 0);
    let oldest = appliedAge(this.past[oldestApplied]);
    let futureIndex = -1;
    for (let index = 0; index < this.future.length; index += 1) {
      if (this.future[index].seq >= oldest) continue;
      oldest = this.future[index].seq;
      futureIndex = index;
    }
    if (futureIndex < 0) this.past.splice(oldestApplied, 1);
    else this.future.splice(futureIndex, 1);
  }

  private apply(
    from: HistoryEntry[],
    fromIndex: number,
    to: HistoryEntry[],
    direction: 'undo' | 'redo',
  ): Command | HistoryDecline | undefined {
    const entry = from[fromIndex];
    if (!entry || this.isApplying) return undefined;
    if (direction === 'undo' && entry.command.pageWide &&
      from.some((item, index) => index > fromIndex && item.command.pageWide)) {
      return CAUSAL_ORDER_DECLINED;
    }
    const applying = this.applying;
    this.applying = true;
    try {
      const result = entry.command[direction]();
      if (result === SOURCE_DIMS_DECLINED) {
        // Geometry redo can append only when its source matches the live canvas.
        return direction === 'redo' && entry.command.pageWide ? CAUSAL_ORDER_DECLINED : result;
      }
      if (result === HISTORY_CONFLICT) return undefined;
      const oldClock = this.clock;
      // Reapplying a page-wide change after a newer edit makes the resize the
      // next undo. A local replay can likewise follow a newer resize cycle.
      const fresh = direction === 'redo' && to.some((item) =>
        item.appliedKey > entry.appliedKey && (
          entry.command.pageWide || (entry.command.ownerFrame !== undefined && item.command.pageWide)
        ),
      );
      const applied = fresh || entry.orphanedRedo
        ? { ...entry, appliedKey: fresh ? ++this.clock : entry.appliedKey, orphanedRedo: false }
        : entry;
      const next = direction === 'redo' ? to.findIndex((item) => item.appliedKey > applied.appliedKey) : -1;
      const toIndex = next < 0 ? to.length : next;
      from.splice(fromIndex, 1);
      to.splice(toIndex, 0, applied);
      if (result instanceof HistoryPublication) {
        this.publish(result, () => {
          to.splice(toIndex, 1);
          from.splice(fromIndex, 0, entry);
          this.clock = oldClock;
        });
      }
      return entry.command;
    } finally {
      this.applying = applying;
    }
  }

  private publish(publication: HistoryPublication, rollback: () => void): void {
    const applying = this.applying;
    // The assigned state and stack are final before synchronous observers run.
    this.applying = publication;
    try {
      publication.publish();
    } catch (error) {
      if (!publication.wasPublished()) rollback();
      throw error;
    } finally {
      this.applying = applying;
    }
  }

  /** Retire local commands and transfer page-wide commands to a surviving frame. */
  retireFrame(frameId: string, publication: HistoryPublication, survivorId?: string): void {
    if (this.isApplying) throw new Error('Cannot retire a frame during history replay');
    const past = this.past;
    const future = this.future;
    const retained = (entry: HistoryEntry, undone: boolean): HistoryEntry[] => {
      const { command } = entry;
      if (command.ownerFrame !== frameId) return [entry];
      return command.pageWide && survivorId !== undefined
        ? [{ ...entry, orphanedRedo: undone, command: { ...command, ownerFrame: survivorId } }]
        : [];
    };
    this.past = past.flatMap((entry) => retained(entry, false));
    // The inherited owner makes the resize locally undoable after replay.
    // Until then, a new edit by that frame must preserve its global redo.
    this.future = future.flatMap((entry) => retained(entry, true));

    try {
      this.publish(publication, () => {
        this.past = past;
        this.future = future;
      });
    } finally {
      if (publication.wasPublished()) {
        for (const { command } of this.past.concat(this.future)) {
          const restore = command.forgetFrame?.(frameId);
          if (restore) History.journal?.push(restore);
        }
      }
    }
  }

  clear(): void {
    if (this.isApplying) throw new Error('Cannot clear during history replay');
    this.past = [];
    this.future = [];
    this.clock = 0;
  }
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

  const step = canCompareWords ? 4 : 1;
  const count = length / step;
  const units = (pixels: Uint8ClampedArray) => canCompareWords
    ? new Uint32Array(pixels.buffer, pixels.byteOffset, count)
    : pixels;
  const beforeUnits = units(before);
  const afterUnits = units(after);
  let first = 0;
  while (first < count && beforeUnits[first] === afterUnits[first]) first++;
  if (first === count) {
    releaseBefore?.(before);
    return { label, undo: () => {}, redo: () => {} };
  }

  let end = count;
  while (end > first + 1 && beforeUnits[end - 1] === afterUnits[end - 1]) end--;
  if ((end - first) * 2 > count) {
    return pixelSnapshotCommand(label, getTarget, before, after.slice());
  }

  const offset = first * step;
  const endOffset = end * step;
  const beforeRange = before.slice(offset, endOffset);
  const afterRange = after.slice(offset, endOffset);
  releaseBefore?.(before);
  const write = (range: Uint8ClampedArray) => {
    const target = getTarget();
    if (target && target.length >= endOffset) target.set(range, offset);
  };
  return {
    label,
    undo: () => write(beforeRange),
    redo: () => write(afterRange),
  };
}

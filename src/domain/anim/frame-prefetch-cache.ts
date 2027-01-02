import type { PlaybackMode } from '../../anim/playback';

export interface RgbaFrame {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}
interface Limits { maxBytes?: number; maxFrames?: number }

function inRange(n: number, max: number) {
  return Number.isInteger(n) && n >= 0 && n <= max;
}

function limit(n: number, max: number) {
  if (!inRange(n, max)) throw new RangeError('Invalid frame prefetch limit');
  return n;
}

function size(width: number, height: number) {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) return 0;
  const bytes = width * height * 4;
  return Number.isSafeInteger(bytes) ? bytes : 0;
}

export class FramePrefetchCache {
  private entries = new Map<number, RgbaFrame>();
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly maxFrames: number;

  constructor({ maxBytes = 67_108_864, maxFrames = 12 }: Limits = {}) {
    this.maxBytes = limit(maxBytes, 268_435_456);
    this.maxFrames = limit(maxFrames, 256);
  }

  get residentBytes() { return this.bytes; }
  get residentFrames() { return this.entries.size; }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }

  private remove(frame: number) {
    const value = this.entries.get(frame);
    if (value) {
      this.bytes -= size(value.width, value.height);
      this.entries.delete(frame);
    }
  }

  has(frame: number) {
    const value = this.entries.get(frame);
    if (!value) return false;
    if (value.rgba.byteLength === size(value.width, value.height)) return true;
    this.remove(frame);
    return false;
  }

  get(frame: number) {
    if (!this.has(frame)) return undefined;
    const value = this.entries.get(frame)!;
    this.entries.delete(frame);
    this.entries.set(frame, value);
    return value;
  }

  /** Plan the entire LRU prefix before evicting anything. */
  makeRoom(bytes: number, protectedFrames: readonly number[] = []) {
    if (!this.maxFrames || bytes > this.maxBytes) return false;
    const remove: number[] = [];
    let total = this.bytes + bytes;
    for (const [frame, value] of this.entries) {
      if (total <= this.maxBytes && this.entries.size - remove.length < this.maxFrames) break;
      if (protectedFrames.includes(frame)) return false;
      remove.push(frame);
      total -= size(value.width, value.height);
    }
    for (const frame of remove) this.remove(frame);
    return true;
  }

  put(frame: number, value: RgbaFrame): boolean {
    if (!inRange(frame, 999_999) || !value) return false;
    const { width, height, rgba } = value;
    const bytes = size(width, height);
    const tag = Object.prototype.toString;
    if (!bytes || bytes > this.maxBytes || !this.maxFrames || !ArrayBuffer.isView(rgba)
      || tag.call(rgba) !== '[object Uint8ClampedArray]' || rgba.byteOffset !== 0
      || rgba.byteLength !== bytes || tag.call(rgba.buffer) !== '[object ArrayBuffer]'
      || rgba.buffer.byteLength !== bytes || ('resizable' in rgba.buffer && rgba.buffer.resizable)) return false;
    for (const [index, existing] of this.entries) {
      if (existing.rgba.buffer === rgba.buffer) {
        return frame === index && width === existing.width && height === existing.height && !!this.get(frame);
      }
    }
    this.remove(frame);
    this.makeRoom(bytes);
    this.entries.set(frame, Object.freeze({ width, height, rgba }));
    this.bytes += bytes;
    return true;
  }
}

export interface PlaybackCursor {
  frameCount: number;
  currentFrame: number;
  direction: 1 | -1;
  mode: PlaybackMode;
}

function valid(cursor: PlaybackCursor) {
  return cursor && inRange(cursor.frameCount, 1_000_000)
    && inRange(cursor.currentFrame, cursor.frameCount - 1)
    && (cursor.direction === 1 || cursor.direction === -1)
    && ['once', 'loop', 'pingpong'].includes(cursor.mode);
}

export function planFrameLookahead(cursor: PlaybackCursor, lookaheadFrames: number): number[] {
  if (!valid(cursor) || !inRange(lookaheadFrames, 32)) return [];
  let { currentFrame: index, direction, frameCount, mode } = cursor;
  const seen = new Set([index]);
  const result: number[] = [];
  while (result.length < lookaheadFrames && seen.size < frameCount) {
    if (index + direction < 0 || index + direction >= frameCount) {
      if (mode === 'once') break;
      if (mode === 'pingpong') direction = direction === 1 ? -1 : 1;
    }
    index = (index + direction + frameCount) % frameCount;
    if (!seen.has(index)) result.push(index);
    seen.add(index);
  }
  return result;
}

export interface FrameJobRequest extends RgbaFrame {
  frame: number;
  generation: number;
  isCancelled(): boolean;
}
type Progress = 'yield' | 'done';
export interface FrameJob {
  step(budget: { deadlineMs: number; canContinue(): boolean }): Progress | PromiseLike<Progress>;
}
interface Options extends Limits {
  lookaheadFrames?: number;
  nowMs(): number;
  isEligible?(frame: number): boolean;
  createJob(request: FrameJobRequest): FrameJob | undefined;
}
export interface FramePrefetchStats {
  generation: number;
  residentBytes: number;
  residentFrames: number;
  reservedBytes: number;
  inFlight: number;
  pendingFrames: number[];
  hits: number;
  misses: number;
  hitRate: number;
}
interface Reservation {
  frame: number;
  bytes: number;
  cancelled: boolean;
  waiting: boolean;
  output?: RgbaFrame;
  job?: FrameJob;
}

export class FramePrefetchScheduler {
  private cache: FramePrefetchCache;
  private lookahead: number;
  private width = 0;
  private height = 0;
  private generation = 0;
  private window: number[] = [];
  private failed = new Set<number>();
  private active?: Reservation;
  private pumping = false;
  private blocked = false;
  private disposed = false;
  private hits = 0;
  private misses = 0;

  constructor(private options: Options) {
    this.cache = new FramePrefetchCache(options);
    const { lookaheadFrames = 6 } = options;
    this.lookahead = limit(lookaheadFrames, 32);
  }

  private pending() {
    return this.window.filter(i => !this.failed.has(i) && !this.cache.has(i)
      && (this.active?.cancelled || this.active?.frame !== i));
  }

  // Do not spin a timer on a full window, a protected LRU prefix or an unsettled step.
  get canPump() {
    return !this.disposed && !this.blocked && (this.active ? !this.active.waiting : this.pending().length > 0);
  }

  getStats(): FramePrefetchStats {
    const pendingFrames = this.pending();
    const { hits, misses, generation } = this;
    const { residentBytes, residentFrames } = this.cache;
    return { generation, residentBytes, residentFrames, pendingFrames, hits, misses,
      hitRate: hits / (hits + misses || 1), reservedBytes: this.active?.bytes ?? 0, inFlight: this.active ? 1 : 0 };
  }

  getForDisplay(frame: number) {
    if (this.disposed) return undefined;
    const before = this.cache.residentFrames;
    const result = this.cache.get(frame);
    if (result || before !== this.cache.residentFrames) this.blocked = false;
    if (result) this.hits++;
    else this.misses++;
    return result;
  }

  private cancel() {
    if (!this.active) return;
    this.active.cancelled = true;
    if (!this.active.waiting && !this.pumping) this.active = undefined;
  }

  invalidate() {
    if (this.disposed) return;
    this.generation++;
    this.cancel();
    this.window = [];
    this.blocked = false;
    this.width = this.height = 0;
    this.failed.clear();
    this.cache.clear();
  }

  dispose() {
    this.invalidate();
    this.disposed = true;
  }

  setWindow(cursor: PlaybackCursor, width: number, height: number) {
    if (this.disposed) return;
    const previous = this.window;
    if (size(width, height) && valid(cursor)) {
      if (this.width && (this.width !== width || this.height !== height)) this.invalidate();
      this.width = width;
      this.height = height;
      this.window = planFrameLookahead(cursor, this.lookahead);
    } else this.window = [];
    if (this.window.length !== previous.length || this.window.some((frame, i) => frame !== previous[i])) {
      this.blocked = false;
    }
    if (this.active && (this.pumping || !this.window.includes(this.active.frame))) this.cancel();
    for (const i of this.failed) if (!this.window.includes(i)) this.failed.delete(i);
  }

  private start(beforeDeadline: () => boolean) {
    const frame = this.pending()[0];
    if (frame === undefined) return;
    const { width, height, generation, window } = this;
    const bytes = size(width, height);
    let eligible = true;
    try { eligible = this.options.isEligible?.(frame) ?? true; }
    catch { eligible = false; }
    if (window !== this.window) return;
    if (!eligible) {
      this.failed.add(frame);
      return;
    }
    if (!beforeDeadline() || window !== this.window) return;
    if (!this.cache.makeRoom(bytes, window.slice(0, window.indexOf(frame)))) {
      this.blocked = true;
      return;
    }
    const slot: Reservation = { frame, bytes, cancelled: false, waiting: false };
    this.active = slot;
    slot.output = { width, height, rgba: new Uint8ClampedArray(bytes) };
    slot.job = this.options.createJob({ ...slot.output, generation, frame,
      isCancelled: () => slot.cancelled || this.active !== slot });
    if (!slot.job || slot.cancelled) this.finish(undefined);
  }

  private finish(result: unknown) {
    const slot = this.active;
    if (!slot) return;
    slot.waiting = false;
    if (!slot.cancelled && result === 'yield') return;
    this.active = undefined;
    if (!slot.cancelled && !(result === 'done' && slot.output && this.cache.put(slot.frame, slot.output))) {
      this.failed.add(slot.frame);
    }
  }

  pump(availableMs = 4) {
    if (this.pumping || !Number.isFinite(availableMs) || availableMs <= 0 || !this.canPump) return;
    this.pumping = true;
    try {
      const deadlineMs = this.options.nowMs() + Math.min(4, availableMs);
      const beforeDeadline = () => {
        const now = this.options.nowMs();
        return Number.isFinite(now) && now < deadlineMs;
      };
      if (!Number.isFinite(deadlineMs) || !beforeDeadline()) return;
      if (!this.active) this.start(beforeDeadline);
      const slot = this.active;
      if (!slot?.job) return;
      const canContinue = () => !slot.cancelled && this.active === slot && beforeDeadline();
      if (!canContinue()) return;
      const result = slot.job.step({ deadlineMs, canContinue });
      if (result && typeof result !== 'string' && typeof result.then === 'function') {
        slot.waiting = true;
        Promise.resolve(result).then(value => this.finish(value), () => this.finish(undefined));
      } else this.finish(result);
    } catch {
      this.finish(undefined);
    } finally {
      this.pumping = false;
      if (this.active?.cancelled && !this.active.waiting) this.active = undefined;
    }
  }
}

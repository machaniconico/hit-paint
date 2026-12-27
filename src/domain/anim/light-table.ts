export type LightTableTint = 'none' | 'cyan' | 'magenta' | 'amber';

export const MAX_LIGHT_TABLE_SLOTS = 8;

export interface LightTableSlot {
  readonly id: string;
  readonly label: string;
  readonly frameIndex: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scale: number;
  readonly rotationDeg: number;
  readonly flipX: boolean;
  readonly opacity: number;
  readonly tint: LightTableTint;
  readonly visible: boolean;
}

export interface LightTableState {
  readonly enabled: boolean;
  readonly slots: readonly LightTableSlot[];
}

export interface LightTableSlotOptions {
  readonly frameIndex: number;
  readonly label?: string;
  readonly tint?: LightTableTint;
  readonly opacity?: number;
}

export type LightTableSlotPatch = Partial<Pick<LightTableSlot,
  'label' | 'frameIndex' | 'offsetX' | 'offsetY' | 'scale' | 'rotationDeg'
  | 'flipX' | 'opacity' | 'tint' | 'visible'>>;

const TINT_COLORS: Record<Exclude<LightTableTint, 'none'>, readonly [number, number, number]> = {
  cyan: [0, 180, 255],
  magenta: [255, 64, 180],
  amber: [255, 176, 0],
};

const TINTS: readonly LightTableTint[] = ['none', 'cyan', 'magenta', 'amber'];

function isTint(value: unknown): value is LightTableTint {
  return typeof value === 'string' && (TINTS as readonly string[]).includes(value);
}

function normalizeFrameIndex(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function clampOpacity(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return clampFinite(value, 0, 1, fallback);
}

function normalizeRotation(deg: number, fallback = 0): number {
  return Number.isFinite(deg) ? ((deg % 360) + 360) % 360 : fallback;
}

function nextSlotId(slots: readonly LightTableSlot[]): string {
  let max = 0;
  for (const slot of slots) {
    const match = /^lt-slot-(\d+)$/.exec(slot.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `lt-slot-${max + 1}`;
}

export function createLightTableState(): LightTableState {
  return { enabled: false, slots: [] };
}

export function addLightTableSlot(
  state: LightTableState,
  opts: LightTableSlotOptions,
): LightTableState {
  if (state.slots.length >= MAX_LIGHT_TABLE_SLOTS) return state;
  const frameIndex = normalizeFrameIndex(opts.frameIndex);
  const slot: LightTableSlot = {
    id: nextSlotId(state.slots),
    label: opts.label ?? `Frame ${frameIndex + 1}`,
    frameIndex,
    offsetX: 0,
    offsetY: 0,
    scale: 1,
    rotationDeg: 0,
    flipX: false,
    opacity: clampOpacity(opts.opacity, 1),
    tint: isTint(opts.tint) ? opts.tint : 'none',
    visible: true,
  };
  return { ...state, slots: [...state.slots, slot] };
}

export function updateLightTableSlot(
  state: LightTableState,
  id: string,
  patch: LightTableSlotPatch,
): LightTableState {
  const index = state.slots.findIndex((slot) => slot.id === id);
  if (index < 0) return state;
  const current = state.slots[index];
  const updated: LightTableSlot = {
    ...current,
    ...(patch.label !== undefined ? { label: patch.label } : {}),
    ...(patch.frameIndex !== undefined ? { frameIndex: normalizeFrameIndex(patch.frameIndex) } : {}),
    ...(patch.offsetX !== undefined ? { offsetX: clampFinite(patch.offsetX, -Infinity, Infinity, current.offsetX) } : {}),
    ...(patch.offsetY !== undefined ? { offsetY: clampFinite(patch.offsetY, -Infinity, Infinity, current.offsetY) } : {}),
    ...(patch.scale !== undefined ? { scale: clampFinite(patch.scale, 0.1, 8, current.scale) } : {}),
    ...(patch.rotationDeg !== undefined ? {
      rotationDeg: normalizeRotation(patch.rotationDeg, current.rotationDeg),
    } : {}),
    ...(patch.flipX !== undefined ? { flipX: Boolean(patch.flipX) } : {}),
    ...(patch.opacity !== undefined ? { opacity: clampFinite(patch.opacity, 0, 1, current.opacity) } : {}),
    ...(patch.tint !== undefined && isTint(patch.tint) ? { tint: patch.tint } : {}),
    ...(patch.visible !== undefined ? { visible: Boolean(patch.visible) } : {}),
  };
  const slots = state.slots.slice();
  slots[index] = updated;
  return { ...state, slots };
}

export function removeLightTableSlot(state: LightTableState, id: string): LightTableState {
  if (!state.slots.some((slot) => slot.id === id)) return state;
  return { ...state, slots: state.slots.filter((slot) => slot.id !== id) };
}

export function resetLightTableSlotTransform(state: LightTableState, id: string): LightTableState {
  if (!state.slots.some((slot) => slot.id === id)) return state;
  return {
    ...state,
    slots: state.slots.map((slot) => slot.id === id
      ? { ...slot, offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false }
      : slot),
  };
}

export function setLightTableEnabled(state: LightTableState, enabled: boolean): LightTableState {
  return { ...state, enabled: Boolean(enabled) };
}

export function renderLightTableComposite(
  baseRgba: Uint8ClampedArray,
  width: number,
  height: number,
  state: LightTableState,
  resolveFrameRgba: (frameIndex: number) => Uint8ClampedArray | null,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(baseRgba);
  if (!state.enabled || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return out;
  }

  const expectedLength = width * height * 4;
  const cx = width / 2;
  const cy = height / 2;

  for (const slot of state.slots) {
    const opacity = clampOpacity(slot.opacity, 0);
    if (!slot.visible || opacity === 0) continue;
    const frame = resolveFrameRgba(normalizeFrameIndex(slot.frameIndex));
    if (!frame || frame.length !== expectedLength) continue;

    const rad = (-normalizeRotation(slot.rotationDeg) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const invScale = 1 / clampFinite(slot.scale, 0.1, 8, 1);
    const offsetX = Number.isFinite(slot.offsetX) ? slot.offsetX : 0;
    const offsetY = Number.isFinite(slot.offsetY) ? slot.offsetY : 0;
    const flip = slot.flipX ? -1 : 1;
    const tint = isTint(slot.tint) && slot.tint !== 'none' ? TINT_COLORS[slot.tint] : null;

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const dx = x + 0.5 - cx - offsetX;
        const dy = y + 0.5 - cy - offsetY;
        const rx = (dx * cos - dy * sin) * invScale * flip;
        const ry = (dx * sin + dy * cos) * invScale;
        const fx = cx + rx - 0.5;
        const fy = cy + ry - 0.5;
        if (!(fx > -1 && fx < width && fy > -1 && fy < height)) continue;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const tx = fx - x0;
        const ty = fy - y0;

        let pr = 0;
        let pg = 0;
        let pb = 0;
        let pa = 0;
        for (let j = 0; j < 2; j += 1) {
          const sy = y0 + j;
          if (sy < 0 || sy >= height) continue;
          const wy = j === 0 ? 1 - ty : ty;
          if (wy === 0) continue;
          for (let i = 0; i < 2; i += 1) {
            const sx = x0 + i;
            if (sx < 0 || sx >= width) continue;
            const wx = i === 0 ? 1 - tx : tx;
            const weight = wx * wy;
            if (weight === 0) continue;
            const from = (sy * width + sx) * 4;
            const weightedAlpha = (frame[from + 3] / 255) * weight;
            pr += frame[from] * weightedAlpha;
            pg += frame[from + 1] * weightedAlpha;
            pb += frame[from + 2] * weightedAlpha;
            pa += weightedAlpha;
          }
        }
        if (pa <= 0) continue;

        let tr = pr / pa;
        let tg = pg / pa;
        let tb = pb / pa;
        if (tint) {
          const luminance = (0.299 * tr + 0.587 * tg + 0.114 * tb) / 255;
          tr = tint[0] * luminance;
          tg = tint[1] * luminance;
          tb = tint[2] * luminance;
        }

        const sa = pa * opacity;
        if (sa <= 0) continue;
        const to = (y * width + x) * 4;
        const da = out[to + 3] / 255;
        const oa = sa + da * (1 - sa);
        if (oa <= 0) continue;
        const backdrop = da * (1 - sa);
        out[to] = (tr * sa + out[to] * backdrop) / oa;
        out[to + 1] = (tg * sa + out[to + 1] * backdrop) / oa;
        out[to + 2] = (tb * sa + out[to + 2] * backdrop) / oa;
        out[to + 3] = oa * 255;
      }
    }
  }
  return out;
}

import {
  adjustBrightnessContrast,
  adjustHueSaturation,
  adjustLevels,
  grayscale,
  invertColors,
} from './adjustments';
import type { AdjustmentSpec, BlendMode, Layer, LayerId, PaintDocument, PixelFrame } from '../types';

type ExtendedAdjustmentFn = (pixels: Uint8ClampedArray, w: number, h: number, adj: AdjustmentSpec) => void;
let extendedAdjustmentFn: ExtendedAdjustmentFn | null = null;
export function registerExtendedAdjustmentFilter(fn: ExtendedAdjustmentFn): void {
  extendedAdjustmentFn = fn;
}

/** Per-channel blend function on normalized 0..1 backdrop(b) and source(s). */
type BlendFn = (b: number, s: number) => number;

const BLENDS: Partial<Record<BlendMode, BlendFn>> = {
  normal: (_b, s) => s,
  multiply: (b, s) => b * s,
  screen: (b, s) => b + s - b * s,
  overlay: (b, s) => (b <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)),
  darken: (b, s) => Math.min(b, s),
  lighten: (b, s) => Math.max(b, s),
  'color-dodge': (b, s) => (b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s))),
  'glow-dodge': (b, s) => (b <= 0 ? 0 : s >= 1 ? 1 : Math.min(1, b / (1 - s))),
  'color-burn': (b, s) => (b >= 1 ? 1 : s <= 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
  'linear-burn': (b, s) => Math.max(0, b + s - 1),
  'hard-light': (b, s) => (s <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s)),
  'soft-light': (b, s) =>
    s <= 0.5
      ? b - (1 - 2 * s) * b * (1 - b)
      : b + (2 * s - 1) * ((b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b)) - b),
  'vivid-light': (b, s) =>
    s <= 0.5
      ? (s <= 0 ? 0 : Math.max(0, 1 - (1 - b) / (2 * s)))
      : (s >= 1 ? 1 : Math.min(1, b / (2 * (1 - s)))),
  'linear-light': (b, s) => Math.max(0, Math.min(1, b + 2 * s - 1)),
  'pin-light': (b, s) => (s <= 0.5 ? Math.min(b, 2 * s) : Math.max(b, 2 * s - 1)),
  'hard-mix': (b, s) => (b + s >= 1 ? 1 : 0),
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  add: (b, s) => Math.min(1, b + s),
  'add-glow': (b, s) => Math.min(1, b + s),
  subtract: (b, s) => Math.max(0, b - s),
  divide: (b, s) => (s <= 0 ? (b <= 0 ? 0 : 1) : Math.min(1, b / s)),
};

function lum(r: number, g: number, b: number): number {
  return 0.3 * r + 0.59 * g + 0.11 * b;
}

function clipColor(r: number, g: number, b: number): [number, number, number] {
  const l = lum(r, g, b);
  const n = Math.min(r, g, b);
  const x = Math.max(r, g, b);
  if (n < 0) {
    const d = l - n;
    r = l + ((r - l) * l) / d;
    g = l + ((g - l) * l) / d;
    b = l + ((b - l) * l) / d;
  }
  if (x > 1) {
    const d = x - l;
    r = l + ((r - l) * (1 - l)) / d;
    g = l + ((g - l) * (1 - l)) / d;
    b = l + ((b - l) * (1 - l)) / d;
  }
  return [r, g, b];
}

function setLum(r: number, g: number, b: number, l: number): [number, number, number] {
  const d = l - lum(r, g, b);
  return clipColor(r + d, g + d, b + d);
}

function sat(r: number, g: number, b: number): number {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function setSat(r: number, g: number, b: number, s: number): [number, number, number] {
  const arr = [r, g, b];
  const idx = [0, 1, 2].sort((a, c) => arr[a] - arr[c]);
  const [iMin, iMid, iMax] = idx;
  if (arr[iMax] > arr[iMin]) {
    arr[iMid] = ((arr[iMid] - arr[iMin]) * s) / (arr[iMax] - arr[iMin]);
    arr[iMax] = s;
  } else {
    arr[iMid] = 0;
    arr[iMax] = 0;
  }
  arr[iMin] = 0;
  return [arr[0], arr[1], arr[2]];
}

function blendNonSeparable(
  mode: BlendMode,
  dr: number, dg: number, db: number,
  sr: number, sg: number, sb: number,
): [number, number, number] | null {
  switch (mode) {
    case 'darker-color':
      return lum(sr, sg, sb) < lum(dr, dg, db) ? [sr, sg, sb] : [dr, dg, db];
    case 'lighter-color':
      return lum(sr, sg, sb) > lum(dr, dg, db) ? [sr, sg, sb] : [dr, dg, db];
    case 'hue': {
      const [r, g, b] = setSat(sr, sg, sb, sat(dr, dg, db));
      return setLum(r, g, b, lum(dr, dg, db));
    }
    case 'saturation': {
      const [r, g, b] = setSat(dr, dg, db, sat(sr, sg, sb));
      return setLum(r, g, b, lum(dr, dg, db));
    }
    case 'color':
      return setLum(sr, sg, sb, lum(dr, dg, db));
    case 'luminosity':
      return setLum(dr, dg, db, lum(sr, sg, sb));
    default:
      return null;
  }
}

const NON_SEPARABLE = new Set<BlendMode>([
  'darker-color', 'lighter-color', 'hue', 'saturation', 'color', 'luminosity',
]);

/**
 * Composite all visible layers of `doc` into a fresh DOM-free pixel frame
 * (straight alpha). Compositing order is bottom (layers[0]) to top. Clipping
 * layers are masked by the alpha of the first non-clipping layer beneath them.
 */
export function composite(doc: PaintDocument): PixelFrame {
  const { width, height } = doc;
  const out = new Uint8ClampedArray(width * height * 4); // starts transparent
  renderLayers(doc, out);
  return { data: out, width, height, colorSpace: 'srgb' };
}

/** Flatten a document into a single opaque-over-white RGBA buffer. */
export function flattenToRGBA(doc: PaintDocument): Uint8ClampedArray {
  const img = composite(doc);
  return img.data;
}

function groupReferences(doc: PaintDocument): { childIds: Set<LayerId>; sharedIds: Set<LayerId> } {
  const childIds = new Set<LayerId>();
  const sharedIds = new Set<LayerId>();
  for (const layer of doc.layers) {
    if (layer.kind !== 'group' || !layer.children) continue;
    for (const id of layer.children) {
      if (childIds.has(id)) sharedIds.add(id);
      childIds.add(id);
    }
  }
  return { childIds, sharedIds };
}

function renderLayers(doc: PaintDocument, out: Uint8ClampedArray): void {
  interface RenderFrame {
    layers: Layer[];
    index: number;
    skippedCycles: number;
    buffer?: Uint8ClampedArray;
    group?: Layer;
  }
  const { childIds, sharedIds } = groupReferences(doc);
  const stack: RenderFrame[] = [{ layers: doc.layers, index: 0, skippedCycles: 0, buffer: out }];
  const activeGroups = new Set<Layer>();
  const sharedBuffers = new Map<Layer, Uint8ClampedArray | null>();
  let skippedCycles = 0;
  let byId: Map<LayerId, Layer> | undefined;
  const allocateBuffer = () => new Uint8ClampedArray(out.length);
  const compositeGroup = (frame: RenderFrame, group: Layer, buffer: Uint8ClampedArray) => {
    compositeBuffer(frame.buffer ??= allocateBuffer(), buffer, group.opacity, group.blendMode, group.mask);
  };

  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.layers.length) {
      stack.pop();
      const { group, buffer } = frame;
      if (!group) break;
      activeGroups.delete(group);
      // Only cache results independent of the ancestor path.
      if (sharedIds.has(group.id) && skippedCycles === frame.skippedCycles) {
        sharedBuffers.set(group, buffer ?? null);
      }
      if (buffer) {
        const parent = stack[stack.length - 1];
        if (group.blendMode === 'pass-through') {
          const parentBuf = parent.buffer ??= allocateBuffer();
          if (buffer !== parentBuf) {
            blendAdjustment(parentBuf, buffer, group.opacity, group.mask);
          }
        } else {
          compositeGroup(parent, group, buffer);
        }
      }
      continue;
    }

    const index = frame.index++;
    const layer = frame.layers[index];
    if (!frame.group && childIds.has(layer.id)) continue;
    if (!layer.visible || layer.opacity <= 0) continue;

    if (layer.kind === 'group') {
      // Older callers can pass a cyclic document directly. Skip this back edge.
      if (!layer.children?.length) continue;
      if (activeGroups.has(layer)) {
        skippedCycles++;
        continue;
      }
      const cached = sharedBuffers.get(layer);
      if (cached !== undefined) {
        if (cached) compositeGroup(frame, layer, cached);
        continue;
      }
      byId ??= new Map(doc.layers.map((item) => [item.id, item]));
      const children: Layer[] = [];
      for (const id of layer.children) {
        const child = byId.get(id);
        if (child) children.push(child);
      }
      if (children.length) {
        activeGroups.add(layer);
        if (layer.blendMode === 'pass-through') {
          // Pass-through group: children composite directly onto a snapshot of the parent backdrop,
          // then lerp back by group opacity/mask so adjustment layers and blend modes see the parent backdrop.
          const parentBuf = frame.buffer ??= allocateBuffer();
          stack.push({
            layers: children,
            index: 0,
            group: layer,
            skippedCycles,
            buffer: layer.opacity === 1 && !layer.mask ? parentBuf : parentBuf.slice(),
          });
        } else {
          stack.push({ layers: children, index: 0, group: layer, skippedCycles });
        }
      }
      continue;
    }
    if (layer.kind === 'adjustment') {
      if (layer.adjustment) applyAdjustmentLayer(frame.buffer ??= allocateBuffer(), doc.width, doc.height, layer);
      continue;
    }

    if (!layer.pixels) continue;
    compositeBuffer(
      frame.buffer ??= allocateBuffer(),
      layer.pixels,
      layer.opacity,
      layer.blendMode,
      layer.mask,
      layer.clipping ? findClipMask(frame.layers, index) : null,
    );
  }
}

function applyAdjustmentLayer(
  out: Uint8ClampedArray,
  width: number,
  height: number,
  layer: Layer,
): void {
  if (!layer.adjustment) return;

  const filtered = new Uint8ClampedArray(out);
  applyAdjustmentFilter(filtered, width, height, layer.adjustment);
  blendAdjustment(out, filtered, layer.opacity, layer.mask);
}

function applyAdjustmentFilter(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  adjustment: AdjustmentSpec,
): void {
  const opts = adjustment.opts ?? {};
  switch (adjustment.type) {
    case 'brightness-contrast':
      adjustBrightnessContrast(pixels, width, height, {
        brightness: opts.brightness ?? 0,
        contrast: opts.contrast ?? 0,
      });
      break;
    case 'invert':
      invertColors(pixels, width, height);
      break;
    case 'grayscale':
      grayscale(pixels, width, height);
      break;
    case 'hue-saturation':
      adjustHueSaturation(pixels, width, height, {
        hue: opts.hue ?? 0,
        saturation: opts.saturation ?? 0,
      });
      break;
    case 'levels':
      adjustLevels(pixels, width, height, {
        inBlack: opts.inBlack ?? 0,
        inWhite: opts.inWhite ?? 255,
        gamma: opts.gamma ?? 1,
        outBlack: opts.outBlack ?? 0,
        outWhite: opts.outWhite ?? 255,
      });
      break;
    default:
      extendedAdjustmentFn?.(pixels, width, height, adjustment);
      break;
  }
}

function blendAdjustment(
  out: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  opacity: number,
  mask?: Uint8ClampedArray,
): void {
  for (let i = 0, p = 0; i < out.length; i += 4, p++) {
    const coverage = opacity * (mask ? mask[p] / 255 : 1);
    if (coverage <= 0) continue;

    for (let channel = 0; channel < 4; channel++) {
      const original = out[i + channel];
      out[i + channel] = original + (filtered[i + channel] - original) * coverage;
    }
  }
}

function findClipMask(layers: Layer[], layerIndex: number): Uint8ClampedArray | null {
  for (let k = layerIndex - 1; k >= 0; k--) {
    const base = layers[k];
    if (!base.clipping && base.pixels) return base.pixels;
  }
  return null;
}

function compositeBuffer(
  out: Uint8ClampedArray,
  src: Uint8ClampedArray,
  opacity: number,
  blendMode: BlendMode,
  mask?: Uint8ClampedArray,
  clipMask?: Uint8ClampedArray | null,
): void {
  if (
    blendMode === 'normal' &&
    opacity === 1 &&
    !mask &&
    !clipMask &&
    src.length % 4 === 0
  ) {
    compositeNormalFullOpacity(out, src);
    return;
  }

  blendBuffer(out, src, opacity, blendMode, mask, clipMask);
}

// Merge uses the same arithmetic as the general compositor.
export function blendBuffer(
  out: Uint8ClampedArray,
  src: Uint8ClampedArray,
  opacity: number,
  blendMode: BlendMode,
  mask?: Uint8ClampedArray,
  clipMask?: Uint8ClampedArray | null,
): void {
  const isNonSep = NON_SEPARABLE.has(blendMode);
  const blend = BLENDS[blendMode] ?? BLENDS.normal!;
  for (let i = 0, p = 0; i < src.length; i += 4, p++) {
    let sa = (src[i + 3] / 255) * opacity;
    if (sa <= 0) continue;
    if (mask) sa *= mask[p] / 255;
    if (clipMask) sa *= clipMask[i + 3] / 255;
    if (sa <= 0) continue;
    const da = out[i + 3] / 255;
    const sr = src[i] / 255, sg = src[i + 1] / 255, sb = src[i + 2] / 255;
    const dr = out[i] / 255, dg = out[i + 1] / 255, db = out[i + 2] / 255;
    // Blended source color (only meaningful where backdrop is opaque).
    let br: number, bg2: number, bb: number;
    if (da > 0) {
      if (isNonSep) {
        const res = blendNonSeparable(blendMode, dr, dg, db, sr, sg, sb)!;
        br = res[0]; bg2 = res[1]; bb = res[2];
      } else {
        br = blend(dr, sr);
        bg2 = blend(dg, sg);
        bb = blend(db, sb);
      }
    } else {
      br = sr; bg2 = sg; bb = sb;
    }
    // Mix blended vs raw source by backdrop alpha (per W3C compositing).
    const mr = (1 - da) * sr + da * br;
    const mg = (1 - da) * sg + da * bg2;
    const mb = (1 - da) * sb + da * bb;
    const oa = sa + da * (1 - sa);
    if (oa <= 0) continue;
    out[i] = ((mr * sa + dr * da * (1 - sa)) / oa) * 255;
    out[i + 1] = ((mg * sa + dg * da * (1 - sa)) / oa) * 255;
    out[i + 2] = ((mb * sa + db * da * (1 - sa)) / oa) * 255;
    out[i + 3] = oa * 255;
  }
}

/**
 * Byte-exact source-over fast path for normal blend at full opacity without a
 * layer/clip mask. Opaque source pixels and pixels over a transparent backdrop
 * reduce to a straight copy; sparse (alpha 0) pixels keep their hidden RGB.
 * Remaining partial-alpha pixels use the same arithmetic as compositeBuffer so
 * rounding stays identical.
 */
export function compositeNormalFullOpacity(
  out: Uint8ClampedArray,
  src: Uint8ClampedArray,
): void {
  for (let i = 0; i < src.length; i += 4) {
    const sa255 = src[i + 3];
    if (sa255 === 0) continue;

    const da255 = out[i + 3];
    if (da255 === 0 || sa255 === 255) {
      out[i] = src[i];
      out[i + 1] = src[i + 1];
      out[i + 2] = src[i + 2];
      out[i + 3] = sa255;
      continue;
    }

    if (da255 === 255) {
      const ia = 255 - sa255;
      out[i] = (src[i] * sa255 + out[i] * ia) / 255;
      out[i + 1] = (src[i + 1] * sa255 + out[i + 1] * ia) / 255;
      out[i + 2] = (src[i + 2] * sa255 + out[i + 2] * ia) / 255;
      out[i + 3] = 255;
      continue;
    }

    const sa = sa255 / 255;
    const da = da255 / 255;
    const invSa = 1 - sa;
    const sr = src[i] / 255, sg = src[i + 1] / 255, sb = src[i + 2] / 255;
    const dr = out[i] / 255, dg = out[i + 1] / 255, db = out[i + 2] / 255;
    const br = sr, bg2 = sg, bb = sb;
    const mr = (1 - da) * sr + da * br;
    const mg = (1 - da) * sg + da * bg2;
    const mb = (1 - da) * sb + da * bb;
    const oa = sa + da * invSa;
    out[i] = ((mr * sa + dr * da * invSa) / oa) * 255;
    out[i + 1] = ((mg * sa + dg * da * invSa) / oa) * 255;
    out[i + 2] = ((mb * sa + db * da * invSa) / oa) * 255;
    out[i + 3] = oa * 255;
  }
}

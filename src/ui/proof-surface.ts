import { createSoftProofTransform, renderSoftProofRgba, type SoftProofTransform } from '../color/soft-proof';
import { composite } from '../core/compositor';
import { copyMappedBuffer } from '../core/doc-ops';
import { createCanvasImageData } from '../platform/browser/image-data';
import type { AppState, SoftProofFrameKey, SoftProofPreview } from '../state/app-state';
import { getDirtyRectHint, type DirtyRect } from '../state/dirty-rect-hint';
import { proofKey, sameProofKey } from '../state/slices/soft-proof-slice';
import { getActiveStrokeForPreview } from '../state/store';
import type { PaintDocument, SoftProofSummary } from '../types';

const tile = 64;
function crop(doc: PaintDocument, x: number, y: number, width: number, height: number) {
  if (width === doc.width && height === doc.height) return doc;
  const copy = (data: Uint8ClampedArray, channels: number) =>
    copyMappedBuffer(data, doc.width, doc.height, width, height, channels, -x, -y);
  return { ...doc, width, height, layers: doc.layers.map(layer => ({
    ...layer, pixels: layer.pixels && copy(layer.pixels, 4), mask: layer.mask && copy(layer.mask, 1),
  })) };
}

function aggregate(parts: SoftProofSummary[]): SoftProofSummary {
  let outOfGamutPixels = 0, tacExceedingPixels = 0, totalOpaquePixels = 0, maxObservedTac = 0;
  for (const part of parts) {
    outOfGamutPixels += part.outOfGamutPixels;
    tacExceedingPixels += part.tacExceedingPixels;
    totalOpaquePixels += part.totalOpaquePixels;
    maxObservedTac = Math.max(maxObservedTac, part.maxObservedTac);
  }
  return { outOfGamutPixels, tacExceedingPixels, totalOpaquePixels, maxObservedTac,
    outOfGamutRatio: totalOpaquePixels ? outOfGamutPixels / totalOpaquePixels : 0 };
}

// Only the finished opaque surface and per-tile statistics survive a paint.
// An interrupted generation retains its outstanding tiles until replaced.
export class ProofSurface {
  readonly canvas = document.createElement('canvas');
  private scratch?: Uint8ClampedArray;
  private transform?: SoftProofTransform;
  private key?: SoftProofFrameKey;
  private layers?: PaintDocument['layers'];
  private previous?: DirtyRect;
  private work = new Set<number>();
  private parts: SoftProofSummary[] = [];
  private source?: PaintDocument;
  private result?: SoftProofPreview;
  private global = false;

  dispose() {
    this.canvas.width = this.canvas.height = 0;
    this.scratch = this.source = this.layers = this.transform = this.key = this.result = undefined;
    this.parts = [];
    this.work.clear();
  }

  private begin(state: AppState, key: SoftProofFrameKey) {
    const { doc, softProof } = state;
    const { width, height } = doc;
    const old = this.key;
    const reset = !old || old.pageSession !== key.pageSession || old.docId !== key.docId
      || old.frameId !== key.frameId || old.proofRevision !== key.proofRevision
      || this.canvas.width !== width || this.canvas.height !== height;
    const hint = old && old.rev + 1 === key.rev ? getDirtyRectHint(key.rev, doc) : null;
    const full = reset || (!hint && (old.rev !== key.rev || this.layers !== doc.layers));
    if (reset) {
      this.dispose();
      this.canvas.width = width;
      this.canvas.height = height;
      this.transform = createSoftProofTransform(softProof, softProof.customIcc);
    }
    const columns = Math.ceil(width / tile);
    const mark = (rect?: DirtyRect | null) => {
      if (!rect) return;
      for (const box of rect.tiles ?? [rect]) {
        for (let y = Math.floor(box.y/tile); y*tile < Math.min(height, box.y+box.height); y++) {
          for (let x = Math.floor(box.x/tile); x*tile < Math.min(width, box.x+box.width); x++) {
            if (x >= 0 && y >= 0) this.work.add(y*columns+x);
          }
        }
      }
    };
    this.global = doc.layers.some(l => l.visible && l.kind === 'adjustment' && l.adjustment
      && !['brightness-contrast','invert','grayscale','hue-saturation','levels'].includes(l.adjustment.type));
    const whole = { x: 0, y: 0, width, height };
    if (full) mark(whole);
    else { mark(hint); mark(this.previous); }
    this.previous = undefined;
    this.source = doc;
    const stroke = getActiveStrokeForPreview();
    const bounds = stroke?.engine.getBounds();
    if (stroke && bounds) {
      const layer = doc.layers.find(l => l.id === stroke.layerId);
      if (layer?.pixels) {
        const bounded = !stroke.coverageExposed && stroke.engine.width === width && stroke.engine.height === height;
        const box = bounded ? { x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h } : whole;
        mark(box);
        this.previous = box;
        // The engine indexes by document stride. Refresh just the affected rows
        // on a private destination, including pixels exposed by a shrinking stroke.
        const pixels = this.scratch ??= new Uint8ClampedArray(layer.pixels.length);
        if (full || this.global) pixels.set(layer.pixels);
        else for (const index of this.work) {
          const x = (index % columns)*tile, y = Math.floor(index/columns)*tile;
          for (let row = y; row < Math.min(y+tile, height); row++) {
            const offset = (row*width + x)*4;
            pixels.set(layer.pixels.subarray(offset, offset + Math.min(tile, width-x)*4), offset);
          }
        }
        stroke.engine.commit(pixels, stroke.color, doc.selection?.mask, bounded);
        this.source = { ...doc, layers: doc.layers.map(l => l === layer ? { ...l, pixels } : l) };
      }
    } else this.scratch = undefined;
    if (this.global && this.work.size) {
      // Spatial adjustments require their original document neighbourhood.
      const data = composite(this.source).data;
      if (data.length !== width*height*4) throw new RangeError('Incomplete composite');
      this.source = { ...doc, layers: [{ ...doc.layers[0], kind: 'raster', pixels: data, visible: true,
        mask: undefined, opacity: 1, blendMode: 'normal', clipping: false }] };
      mark(whole);
    }
    this.layers = doc.layers;
    this.key = key;
    this.result = { kind: 'pending', key };
  }

  paint(state: AppState): SoftProofPreview {
    const key = proofKey(state);
    if (!this.key || !sameProofKey(key, this.key) || state.doc.layers !== this.layers) this.begin(state, key);
    if (this.result?.kind === 'ready') return this.result;
    const doc = this.source!;
    const ctx = this.canvas.getContext('2d')!;
    const columns = Math.ceil(doc.width/tile);
    const deadline = performance.now() + 18;
    for (const index of this.work) {
      const x = (index % columns)*tile, y = Math.floor(index/columns)*tile;
      const width = Math.min(tile, doc.width-x), height = Math.min(tile, doc.height-y);
      const part = crop(doc, x, y, width, height);
      const raw = this.global ? part.layers[0].pixels! : composite(part).data;
      if (raw.length !== width*height*4) throw new RangeError('Incomplete composite');
      const frame = renderSoftProofRgba(raw, this.transform!, state.softProof);
      ctx.putImageData(createCanvasImageData({ data: frame.displayRgba, width, height, colorSpace: 'srgb' }), x, y);
      this.parts[index] = frame.summary;
      this.work.delete(index);
      if (this.work.size && performance.now() >= deadline) return this.result!;
    }
    this.source = undefined;
    return this.result = { kind: 'ready', key, target: this.transform!.target, summary: aggregate(this.parts) };
  }
}

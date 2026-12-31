import { copyMappedBuffer } from '../core/doc-ops';
import { composite } from '../core/compositor';
import type { PaintDocument } from '../types';
import type { PaintRect, StrokePatch } from '../types/watercolor';
import type { ZeroReadbackViewportPresenter } from './canvas-overlays';
import { getActiveStrokeForPreview, useStore } from '../state/store';
import { createCanvasImageData } from '../platform/browser/image-data';

type WatercolorSession = import('../platform/browser/gpu-watercolor').WatercolorSession;
type Stroke = NonNullable<ReturnType<typeof getActiveStrokeForPreview>>;
type Presenter = ZeroReadbackViewportPresenter;
type Reply = Awaited<ReturnType<WatercolorSession['render']>>;

export function drawReplacement(ctx: CanvasRenderingContext2D, doc: PaintDocument, id: string, patch: StrokePatch) {
  const { width, height, x, y } = patch;
  const crop = (bytes: Uint8ClampedArray, channels: number) =>
    copyMappedBuffer(bytes, doc.width, doc.height, width, height, channels, -x, -y);
  const layers = doc.layers.map(layer => ({
    ...layer,
    pixels: layer.id === id ? patch.data : layer.pixels && crop(layer.pixels, 4),
    mask: layer.mask && crop(layer.mask, 1),
  }));
  const image = createCanvasImageData(composite({ ...doc, width, height, layers }));
  const transform = ctx.getTransform?.();
  if (!transform) {
    ctx.putImageData(image, x, y);
    return;
  }
  const scratch = document.createElement('canvas');
  scratch.width = width;
  scratch.height = height;
  scratch.getContext('2d')!.putImageData(image, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(x, y, width, height);
  ctx.drawImage(scratch, x, y);
}

export class WatercolorPreview {
  private factory?: typeof import('../platform/browser/gpu-watercolor')['createGpuWatercolorSession'];
  private loading = false;
  private session?: WatercolorSession | null;
  private engine?: Stroke['engine'];
  private fallback = new WeakSet<Stroke['engine']>();
  private documentId?: string;
  private layerId?: string;
  private strokeId = 0;
  private cpu = false;
  private generation = 0;
  private previous: PaintRect[] = [];

  useCpu(engine: Stroke['engine']) {
    this.fallback.add(engine);
    if (this.engine === engine) this.cpu = true;
  }

  reset() {
    this.generation++;
    this.cpu = true;
    this.session?.dispose();
    this.session = undefined;
    this.previous = [];
  }

  private uncovered(regions: PaintRect[]) {
    return this.previous.filter(old => !regions.some(r =>
      r.x <= old.x && r.y <= old.y && r.x + r.width >= old.x + old.width &&
      r.y + r.height >= old.y + old.height));
  }

  // Restore partial overlaps before publishing so we cannot erase new pixels.
  private clearPrevious(presenter: Presenter, pixels: Uint8ClampedArray, next?: PaintRect[]) {
    const pending = next ? this.uncovered(next) : this.previous;
    if (!pending.every(rect => presenter.updateActivePreview(pixels, rect))) return false;
    this.previous = [];
    return true;
  }

  // setDocument has already uploaded the final dirty regions.
  committed(regions?: PaintRect[]) {
    this.previous = regions ? this.uncovered(regions) : [];
  }

  // Restore the previous live footprints independently of the corrected commit bounds.
  restore(presenter: Presenter, doc: PaintDocument) {
    this.engine = undefined;
    this.generation++;
    if (!this.previous.length) return true;
    const pixels = doc.layers.find(l => l.id === this.layerId)?.pixels;
    if (this.documentId === doc.id && pixels) return this.clearPrevious(presenter, pixels);
    this.previous = [];
    return true;
  }

  present(st: Stroke, presenter: Presenter, doc: PaintDocument): boolean {
    const { engine, color } = st;
    const pixels = doc.layers.find(l => l.id === st.layerId)?.pixels;
    if (!pixels) return true;
    if (this.engine && this.engine !== engine && !this.restore(presenter, doc)) return false;
    if (engine !== this.engine) {
      this.documentId = doc.id;
      this.layerId = st.layerId;
      this.engine = engine;
      this.strokeId++;
      this.cpu = !this.factory || !presenter.gl || this.fallback.has(engine);
      if (!this.factory && !this.loading && presenter.gl) {
        this.loading = true;
        void import('../platform/browser/gpu-watercolor').then(mod => {
          this.factory = mod.createGpuWatercolorSession;
        }).catch(() => {}).finally(() => { this.loading = false; });
      }
    }
    const generation = ++this.generation;
    const { rev: docRev, previewRev } = useStore.getState();
    const strokeId = this.strokeId;
    const selection = doc.selection?.mask;
    const publish = (patch: StrokePatch) => {
      const { x, y, width, height } = patch;
      const rect = { x, y, width, height };
      this.previous.push(rect);
      return presenter.updateActivePreview(patch.data, rect);
    };
    const current = () => generation === this.generation && getActiveStrokeForPreview()?.engine === engine
      && useStore.getState().doc === doc && useStore.getState().previewRev === previewRev && useStore.getState().rev === docRev;
    const accept = (reply: Reply) => {
      if (!current() || !reply?.ok || reply.strokeId !== strokeId || reply.previewRev !== previewRev || reply.docRev !== docRev) return false;
      // A pending GPU request may already have a CPU preview on screen.
      const { patch, textures } = reply;
      if (patch) return this.clearPrevious(presenter, pixels, [patch]) && publish(patch);
      if (!textures || !presenter.updateActiveTextures || !this.clearPrevious(presenter, pixels, textures)) return false;
      this.previous = textures;
      return presenter.updateActiveTextures(textures);
    };
    if (!this.cpu) {
      try {
        const session = this.session ??= this.factory!(presenter.gl!);
        const tiles = session && engine.gpuTiles?.(pixels, color, selection);
        const reply = tiles && session?.render({ strokeId, previewRev, docRev, tiles });
        if (reply instanceof Promise) {
          void reply.then(accept).catch(() => false).then(ok => { if (!ok && current()) this.cpu = true; });
        } else if (accept(reply ?? null)) return true;
        else this.cpu = true;
      } catch {
        this.cpu = true;
      }
    }
    if (!this.clearPrevious(presenter, pixels)) return false;
    let ok = true;
    engine.eachReplacement!(pixels, color, selection, patch => { if (ok) ok = publish(patch); });
    return ok;
  }
}

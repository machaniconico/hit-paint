/**
 * 3-Layer Split-Backdrop & Zero-Readback ViewportPresenter (Phase 2 / Phase 6).
 * Caches BelowCache / ActivePreview / AboveChain on the GPU and presents
 * directly to the display canvas with gl.scissor — zero readPixels calls.
 */
import type { PaintRect } from '../../types/watercolor';
import type { Layer, PaintDocument } from '../../types';
import { markPixelsChanged, pixelRevision } from '../../core/pixel-revisions';
import {
  FRAGMENT_SHADER,
  VERTEX_SHADER,
  blendModeId,
  canUseGpuPath,
} from './gpu-compositor';

type DirtyRect = PaintRect & { tiles?: PaintRect[] };

export interface ZeroReadbackViewportPresenter {
  readonly gl?: WebGL2RenderingContext;
  updateActiveTextures?(tiles: (DirtyRect & { texture: WebGLTexture })[]): boolean;
  readonly readbackCount: number;
  readonly canvas: HTMLCanvasElement;
  /**
   * A full setDocument always refreshes the active layer's pixels.
   * Non-active layers cache pixels by array reference and `pixelRevision(pixels)`.
   * After an in-place edit to a non-active layer, replace its `pixels` array
   * or call `markPixelsChanged(pixels)` before the next setDocument.
   */
  setDocument(doc: PaintDocument, activeLayerId: string | null, dirtyRect?: DirtyRect | null): boolean;
  updateActivePreview(
    pixels: Uint8ClampedArray,
    dirtyRect?: DirtyRect,
  ): boolean;
  dispose(): void;
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type);
  if (!s) throw new Error('shader alloc failed');
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const msg = gl.getShaderInfoLog(s) ?? 'compile failed';
    gl.deleteShader(s);
    throw new Error(msg);
  }
  return s;
}

function bindNearest(
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

function uploadRGBA(
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
  w: number,
  h: number,
  data: ArrayBufferView | null,
): void {
  bindNearest(gl, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
}

export function createZeroReadbackPresenter(
  displayCanvas: HTMLCanvasElement,
  { layerTextureBudgetBytes = 512 * 1024 * 1024 }: { layerTextureBudgetBytes?: number } = {},
): (ZeroReadbackViewportPresenter & {
  suspend(): void;
  resume(): void;
}) | null {
  const gl = displayCanvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
    stencil: false,
  });
  if (!gl) return null;

  let program: WebGLProgram | null = null;
  let fbo: WebGLFramebuffer | null = null;
  let vbo: WebGLBuffer | null = null;
  let posLoc = 0;
  let uBackdrop: WebGLUniformLocation | null = null;
  let uSource: WebGLUniformLocation | null = null;
  let uOpacity: WebGLUniformLocation | null = null;
  let uBlend: WebGLUniformLocation | null = null;
  let uHasMask: WebGLUniformLocation | null = null;
  let uHasClip: WebGLUniformLocation | null = null;
  let uMask: WebGLUniformLocation | null = null;
  let uClipMask: WebGLUniformLocation | null = null;

  let belowTex: WebGLTexture | null = null;
  let activeTex: WebGLTexture | null = null;
  let tempTex: WebGLTexture | null = null;
  let srcTex: WebGLTexture | null = null;
  let pingTex: WebGLTexture | null = null;
  let pongTex: WebGLTexture | null = null;

  let width = 0;
  let height = 0;
  let cachedDoc: PaintDocument | null = null;
  let cachedActiveIndex = -1;

  let allocatedWidth = 0;
  let allocatedHeight = 0;
  let clipTex: WebGLTexture | null = null;
  let sourceAllocated = false;
  let hasActivePixels = false;
  let presentedLayers: Array<Layer & { revision: number }> = [];

  const layerTexMap = new Map<string, {
    tex: WebGLTexture; pixels: Uint8ClampedArray; revision: number;
  }>();
  const masks = new Map<Uint8ClampedArray, { tex: WebGLTexture; revision: number }>();
  const clips = new Map<Uint8ClampedArray, { tex: WebGLTexture; revision: number }>();

  // Both caches hold full-size RGBA textures and share one budget.
  const hasCacheSpace = () =>
    (layerTexMap.size + clips.size + 1) * width * height * 4 <= layerTextureBudgetBytes;

  const deleteLayerTexture = (id: string): void => {
    const entry = layerTexMap.get(id);
    if (!entry) return;
    gl.deleteTexture(entry.tex);
    layerTexMap.delete(id);
  };

  const pruneTextures = (doc?: PaintDocument, active?: Layer, refresh = false): void => {
    const layers = new Map(doc?.layers.map(layer => [layer.id, layer.pixels]));
    for (const [id, entry] of layerTexMap) {
      if (refresh || layers.get(id) !== entry.pixels || pixelRevision(entry.pixels) !== entry.revision) {
        deleteLayerTexture(id);
      }
    }
    const maskRefs = new Set(doc?.layers.map(layer => layer.mask));
    const clipRefs = new Set<Uint8ClampedArray>();
    doc?.layers.forEach((layer, i) => {
      if (!layer.clipping || !isDrawable(layer)) return;
      const base = findClipBase(doc, i);
      if (base?.pixels && base.id !== active?.id) clipRefs.add(base.pixels);
    });
    if (!clipRefs.size && clipTex) {
      gl.deleteTexture(clipTex);
      clipTex = null;
    }
    for (const [data, entry] of masks) {
      if (maskRefs.has(data)) continue;
      gl.deleteTexture(entry.tex);
      masks.delete(data);
    }
    for (const [data, entry] of clips) {
      if (clipRefs.has(data)) {
        if (refresh) entry.revision = -1;
        continue;
      }
      gl.deleteTexture(entry.tex);
      clips.delete(data);
    }
  };

  let contextLost = false;

  // GL ハンドルを破棄せず null に戻す(コンテキスト喪失後は旧ハンドルが無効なため)
  const resetHandles = (): void => {
    layerTexMap.clear();
    allocatedWidth = allocatedHeight = 0;
    sourceAllocated = false;
    hasActivePixels = false;
    presentedLayers = [];
    masks.clear();
    clips.clear();
    clipTex = null;
    program = null;
    fbo = null;
    vbo = null;
    belowTex = activeTex = tempTex = srcTex = pingTex = pongTex = null;
    uBackdrop = uSource = uOpacity = uBlend = uHasMask = uHasClip = uMask = uClipMask = null;
    posLoc = 0;
    cachedDoc = null;
    cachedActiveIndex = -1;
  };

  // 確保済みリソースを解放して初期状態へ戻す(失敗時の 2D フォールバック用)
  const releaseResources = (): void => {
    if (!gl.isContextLost()) {
      try {
        pruneTextures();
        for (const t of [belowTex, activeTex, tempTex, srcTex, pingTex, pongTex]) {
          if (t) gl.deleteTexture(t);
        }
        if (fbo) gl.deleteFramebuffer(fbo);
        if (vbo) gl.deleteBuffer(vbo);
        if (program) gl.deleteProgram(program);
      } catch {
        // 解放失敗は無視してハンドルだけ捨てる
      }
    }
    resetHandles();
  };

  const onContextLost = (event: Event): void => {
    // preventDefault しないと webglcontextrestored が発火しない
    event.preventDefault();
    contextLost = true;
    resetHandles();
  };
  const onContextRestored = (): void => {
    // 旧ハンドルは全て無効。次の setDocument で ensureInit が作り直す
    resetHandles();
    contextLost = false;
  };
  const resume = (): void => {
    if (gl.isContextLost()) {
      contextLost = true;
      resetHandles();
    }
  };
  displayCanvas.addEventListener('webglcontextlost', onContextLost, false);
  displayCanvas.addEventListener('webglcontextrestored', onContextRestored, false);

  // 保留中の GL エラーを全て吸い出し、1 つでもあれば true
  const drainGlError = (): boolean => {
    let failed = false;
    for (let n = 0; n < 16; n += 1) {
      if (gl.getError() === gl.NO_ERROR) break;
      failed = true;
    }
    return failed;
  };

  const ensureInit = (): boolean => {
    if (contextLost || gl.isContextLost()) return false;
    if (program) return true;
    try {
      const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
      const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      const prog = gl.createProgram();
      if (!prog) return false;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return false;
      }
      program = prog;
      fbo = gl.createFramebuffer();
      vbo = gl.createBuffer();
      belowTex = gl.createTexture();
      activeTex = gl.createTexture();
      tempTex = gl.createTexture();
      srcTex = gl.createTexture();
      pingTex = gl.createTexture();
      pongTex = gl.createTexture();
      if (!fbo || !vbo || !belowTex || !activeTex || !tempTex || !srcTex || !pingTex || !pongTex) return false;

      posLoc = gl.getAttribLocation(prog, 'a_position');
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      uBackdrop = gl.getUniformLocation(prog, 'u_backdrop');
      uSource = gl.getUniformLocation(prog, 'u_source');
      uOpacity = gl.getUniformLocation(prog, 'u_opacity');
      uBlend = gl.getUniformLocation(prog, 'u_blendMode');
      uHasMask = gl.getUniformLocation(prog, 'u_hasMask');
      uHasClip = gl.getUniformLocation(prog, 'u_hasClipMask');
      uMask = gl.getUniformLocation(prog, 'u_mask');
      uClipMask = gl.getUniformLocation(prog, 'u_clipMask');
      return true;
    } catch {
      return false;
    }
  };

  const attach = (tex: WebGLTexture): void => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  };

  const clearTexture = (tex: WebGLTexture): void => {
    attach(tex);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  };

  const cachedLayerTexture = (layer: Layer): WebGLTexture | undefined => {
    const entry = layerTexMap.get(layer.id);
    if (!entry || entry.pixels !== layer.pixels || entry.revision !== pixelRevision(entry.pixels)) return;
    // Insertion order tracks the least recently used entry first.
    layerTexMap.delete(layer.id);
    layerTexMap.set(layer.id, entry);
    return entry.tex;
  };

  const cacheLayer = (layer: Layer, pending: Set<string>): WebGLTexture | undefined => {
    const pixels = layer.pixels!;
    deleteLayerTexture(layer.id);
    while (!hasCacheSpace()) {
      const oldest = layerTexMap.keys().next().value;
      // Stream this miss if admitting it would evict a source still needed in this render.
      if (oldest === undefined || pending.has(oldest)) return;
      deleteLayerTexture(oldest);
    }
    const tex = gl.createTexture();
    if (!tex) throw new Error('layer allocation failed');
    layerTexMap.set(layer.id, { tex, pixels, revision: pixelRevision(pixels) });
    uploadRGBA(gl, tex, width, height, pixels);
    return tex;
  };

  const sourceTexture = (layer: Layer, pending: Set<string>): WebGLTexture => {
    pending.delete(layer.id);
    const tex = cachedLayerTexture(layer) ?? cacheLayer(layer, pending);
    if (tex) return tex;
    if (sourceAllocated) {
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, layer.pixels!);
    } else {
      uploadRGBA(gl, srcTex!, width, height, layer.pixels!);
      sourceAllocated = true;
    }
    return srcTex!;
  };

  const auxiliary = (
    cache: typeof masks, data: Uint8ClampedArray,
  ): WebGLTexture => {
    const isMask = cache === masks;
    const revision = isMask ? 0 : pixelRevision(data);
    const cached = cache.get(data);
    if (cached) {
      if (cached.revision !== revision) {
        gl.bindTexture(gl.TEXTURE_2D, cached.tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, isMask ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, data);
        cached.revision = revision;
      }
      return cached.tex;
    }
    if (!isMask && !hasCacheSpace()) {
      // The layer source may already be streaming through srcTex in this pass.
      if (clipTex) {
        gl.bindTexture(gl.TEXTURE_2D, clipTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
      } else {
        clipTex = gl.createTexture();
        if (!clipTex) throw new Error('clip allocation failed');
        uploadRGBA(gl, clipTex, width, height, data);
      }
      return clipTex;
    }
    const tex = gl.createTexture();
    if (!tex) throw new Error('mask or clip allocation failed');
    cache.set(data, { tex, revision });
    if (isMask) {
      bindNearest(gl, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, data);
    } else {
      uploadRGBA(gl, tex, width, height, data);
    }
    return tex;
  };

  const findClipBase = (doc: PaintDocument, idx: number) => {
    for (let k = idx - 1; k >= 0; k -= 1) {
      const base = doc.layers[k];
      if (!base.clipping && base.pixels) return base;
    }
    return null;
  };

  const drawPass = (
    targetFbo: WebGLFramebuffer | null,
    targetTex: WebGLTexture | null,
    backdrop: WebGLTexture,
    source: WebGLTexture,
    opacity: number,
    blend: number,
    mask?: Uint8ClampedArray | null,
    clipBase?: PaintDocument['layers'][number] | null,
  ): void => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    if (targetFbo && targetTex) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, targetTex, 0);
    }
    // マスク/クリップのアップロードはその時点のアクティブユニットへ bind するため、
    // ユニット 0..3 のバインドより前に済ませる(後から上書きされるのを防ぐ。gpu-compositor.ts と同順)。
    gl.activeTexture(gl.TEXTURE0);
    const maskSource = mask && auxiliary(masks, mask);
    const clipSource = clipBase && (clipBase.id === cachedDoc?.layers[cachedActiveIndex]?.id
      ? activeTex
      : cachedLayerTexture(clipBase) ?? auxiliary(clips, clipBase.pixels!));
    gl.bindTexture(gl.TEXTURE_2D, backdrop);
    gl.uniform1i(uBackdrop, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(uSource, 1);
    gl.uniform1f(uOpacity, opacity);
    gl.uniform1i(uBlend, blend);
    if (maskSource) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, maskSource);
      gl.uniform1i(uMask, 2);
      gl.uniform1i(uHasMask, 1);
    } else {
      gl.uniform1i(uHasMask, 0);
    }
    if (clipSource) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, clipSource);
      gl.uniform1i(uClipMask, 3);
      gl.uniform1i(uHasClip, 1);
    } else {
      gl.uniform1i(uHasClip, 0);
    }
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  // 合成対象になるレイヤーか(非表示 / opacity<=0 / pixels なしは飛ばす)
  const isDrawable = (layer: PaintDocument['layers'][number]): boolean =>
    layer.visible && layer.opacity > 0 && !!layer.pixels;

  // [from, to] の範囲で最後に描画されるレイヤーの添字(なければ -1)
  const lastDrawableIndex = (doc: PaintDocument, from: number, to: number): number => {
    for (let i = to; i >= from; i -= 1) {
      if (isDrawable(doc.layers[i])) return i;
    }
    return -1;
  };

  const presentChain = (dirtyRect?: DirtyRect, pending?: Set<string>): void => {
    if (!program || !fbo || !vbo || !cachedDoc || !belowTex || !activeTex || !tempTex || !srcTex || !pingTex || !pongTex) return;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    if (dirtyRect) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(dirtyRect.x, dirtyRect.y, dirtyRect.width, dirtyRect.height);
    }

    const activeLayer = cachedActiveIndex >= 0 ? cachedDoc.layers[cachedActiveIndex] : null;
    // 上側に実際に描画されるレイヤーがなければ、active パスが最終出力(画面)になる
    const lastAbove = cachedActiveIndex >= 0
      ? lastDrawableIndex(cachedDoc, cachedActiveIndex + 1, cachedDoc.layers.length - 1)
      : -1;
    const hasAbove = lastAbove >= 0;

    drawPass(
      hasAbove ? fbo : null,
      hasAbove ? tempTex : null,
      belowTex,
      activeTex,
      hasActivePixels && activeLayer?.visible ? activeLayer.opacity : 0,
      activeLayer ? blendModeId(activeLayer.blendMode) : 0,
      activeLayer?.mask,
      activeLayer?.clipping && isDrawable(activeLayer) ? findClipBase(cachedDoc, cachedActiveIndex) : null,
    );

    if (hasAbove) {
      const upperSources = pending ?? new Set(cachedDoc.layers.slice(cachedActiveIndex + 1)
        .filter(isDrawable).map(layer => layer.id));
      let cur = tempTex;
      let toggle = false;
      for (let i = cachedActiveIndex + 1; i <= lastAbove; i += 1) {
        const layer = cachedDoc.layers[i];
        if (!isDrawable(layer)) continue;
        const isLast = i === lastAbove;
        const outTex = toggle ? pongTex : pingTex;
        drawPass(
          isLast ? null : fbo,
          isLast ? null : outTex,
          cur,
          sourceTexture(layer, upperSources),
          layer.opacity,
          blendModeId(layer.blendMode),
          layer.mask,
          layer.clipping ? findClipBase(cachedDoc, i) : null,
        );
        if (!isLast) {
          cur = outTex;
          toggle = !toggle;
        }
      }
    }

    if (dirtyRect) gl.disable(gl.SCISSOR_TEST);
  };

  const clampDirtyRect = (rect?: DirtyRect | null): DirtyRect | undefined => {
    if (!rect || !(rect.width > 0 && rect.height > 0)) return;
    const x = Math.max(0, Math.floor(rect.x));
    const y = Math.max(0, Math.floor(rect.y));
    const w = Math.min(width, Math.ceil(rect.x + rect.width)) - x;
    const h = Math.min(height, Math.ceil(rect.y + rect.height)) - y;
    if (w > 0 && h > 0) return { x, y, width: w, height: h };
  };

  const updateActive = (pixels: Uint8ClampedArray, dirty?: DirtyRect): boolean => {
    if (contextLost || gl.isContextLost() || !program || !activeTex || !cachedDoc) return false;
    try {
      const active = cachedDoc.layers[cachedActiveIndex];
      // A full buffer still needs cache invalidation, even with an explicit full rect.
      const local = dirty && pixels.length !== width * height * 4
        && pixels.length === dirty.width * dirty.height * 4;
      if (active?.pixels && !local) {
        markPixelsChanged(active.pixels);
        deleteLayerTexture(active.id);
      }
      hasActivePixels = true;
      gl.bindTexture(gl.TEXTURE_2D, activeTex);
      if (dirty && !local) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, width);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, dirty.x);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, dirty.y);
      }
      try {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, dirty?.x ?? 0, dirty?.y ?? 0,
          dirty?.width ?? width, dirty?.height ?? height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      } finally {
        if (dirty) {
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
          gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        }
      }
      const presented = presentedLayers[cachedActiveIndex];
      if (presented?.pixels) presented.revision = pixelRevision(presented.pixels);
      presentChain(dirty);
      if (!drainGlError() && !gl.isContextLost()) return true;
    } catch {
      if (dirty) gl.disable(gl.SCISSOR_TEST);
    }
    releaseResources();
    return false;
  };

  return {
    get readbackCount() {
      return 0;
    },
    canvas: displayCanvas,
    gl,
    updateActiveTextures(tiles) {
      if (!activeTex || !fbo || gl.isContextLost()) return false;
      try {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
        gl.bindTexture(gl.TEXTURE_2D, activeTex);
        for (const tile of tiles) {
          gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tile.texture, 0);
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, tile.x, tile.y, 0, 0, tile.width, tile.height);
        }
        gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
        if (drainGlError()) return false;
        for (const tile of tiles) presentChain(tile);
        return !drainGlError() && !gl.isContextLost();
      } catch {
        gl.disable(gl.SCISSOR_TEST);
        return false;
      }
    },
    setDocument(doc, activeLayerId, dirtyRect) {
      if (contextLost || gl.isContextLost()) {
        resetHandles();
        return false;
      }
      if (!Number.isInteger(doc.width) || !Number.isInteger(doc.height)
        || doc.width <= 0 || doc.height <= 0 || !canUseGpuPath(doc)) {
        releaseResources();
        return false;
      }
      try {
        drainGlError(); // 以前のエラーを今回の判定へ持ち込まない
        const index = doc.layers.findIndex(l => l.id === activeLayerId);
        const active = doc.layers[index];
        const pixels = active?.pixels;
        const sameSize = doc.width === allocatedWidth && doc.height === allocatedHeight;
        const sameLayout = cachedDoc?.id === doc.id && index === cachedActiveIndex
          && doc.layers.length === presentedLayers.length && doc.layers.every((layer, i) => {
            const old = presentedLayers[i];
            return layer.id === old.id && layer.visible === old.visible && layer.opacity === old.opacity
              && layer.blendMode === old.blendMode && layer.clipping === old.clipping && layer.mask === old.mask;
          });
        const matchesPixels = (layer: Layer, i: number): boolean => {
          const old = presentedLayers[i];
          return layer.pixels === old.pixels && (!layer.pixels || pixelRevision(layer.pixels) === old.revision);
        };
        const dirty = clampDirtyRect(dirtyRect);
        if (dirty && sameSize && sameLayout && pixels
          && doc.layers.every((layer, i) => i === index || matchesPixels(layer, i))) {
          if (pixels !== presentedLayers[index].pixels) pruneTextures(doc, active);
          cachedDoc = doc;
          presentedLayers[index] = { ...active, revision: pixelRevision(pixels) };
          if (dirtyRect?.tiles?.length) {
            return dirtyRect.tiles.every(tile => updateActive(pixels, tile));
          }
          return updateActive(pixels, dirty);
        }

        if (!sameSize) {
          const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
          if (typeof maxTex === 'number' && maxTex > 0 && (doc.width > maxTex || doc.height > maxTex)) {
            releaseResources();
            return false;
          }
          const maxVp = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null;
          if (maxVp && maxVp.length >= 2
            && ((maxVp[0] > 0 && doc.width > maxVp[0]) || (maxVp[1] > 0 && doc.height > maxVp[1]))) {
            releaseResources();
            return false;
          }
        }
        if (!ensureInit() || !fbo || !belowTex || !activeTex || !tempTex || !srcTex || !pingTex || !pongTex) {
          releaseResources();
          return false;
        }
        // A full refresh with unchanged inputs can be an unannounced in-place edit.
        const refresh = sameLayout && doc.layers.every(matchesPixels) && !dirtyRect;
        if (dirtyRect && pixels) markPixelsChanged(pixels);
        if (!sameSize) {
          pruneTextures();
          allocatedWidth = allocatedHeight = 0;
          if (sourceAllocated) uploadRGBA(gl, srcTex, 1, 1, null);
          sourceAllocated = false;
          width = doc.width;
          height = doc.height;
          if (displayCanvas.width !== width) displayCanvas.width = width;
          if (displayCanvas.height !== height) displayCanvas.height = height;
          for (const tex of [belowTex, activeTex, tempTex, pingTex, pongTex]) {
            uploadRGBA(gl, tex, width, height, tex === activeTex ? pixels ?? null : null);
          }
          allocatedWidth = width;
          allocatedHeight = height;
        } else {
          pruneTextures(doc, active, refresh);
          // Full renders may receive masks edited in place. Refresh their bytes on first use.
          for (const entry of masks.values()) entry.revision = -1;
        }

        const pending = new Set(doc.layers.filter(isDrawable).map(layer => layer.id));
        const previousActive = presentedLayers[cachedActiveIndex];
        if (previousActive?.pixels && previousActive.id !== active?.id) {
          // Active pixels may have changed in place since either texture was uploaded.
          const clip = clips.get(previousActive.pixels);
          if (clip) clip.revision = -1;
        }
        hasActivePixels = !!pixels;
        if (active) {
          pending.delete(active.id);
          deleteLayerTexture(active.id);
        }
        // A full render must see in-place edits even when the revision is unchanged.
        if (sameSize && pixels) {
          gl.bindTexture(gl.TEXTURE_2D, activeTex);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        }

        cachedDoc = doc;
        cachedActiveIndex = index;
        presentedLayers = doc.layers.map(layer => ({
          ...layer, revision: layer.pixels ? pixelRevision(layer.pixels) : 0,
        }));
        gl.disable(gl.SCISSOR_TEST);

        // active より下で最後に描画されるレイヤー。結果は必ず belowTex へ書く。
        // active が無い(activeIndex < 0)文書は全レイヤーを below に合成し、presentChain がそのまま画面へ出す
        const lastBelow = lastDrawableIndex(doc, 0, (cachedActiveIndex < 0 ? doc.layers.length : cachedActiveIndex) - 1);
        if (lastBelow >= 0) {
          gl.useProgram(program);
          gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
          gl.enableVertexAttribArray(posLoc);
          gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
          gl.disable(gl.BLEND);
          gl.disable(gl.DEPTH_TEST);
          clearTexture(pingTex);
          let cur = pingTex;
          let toggle = false;
          for (let i = 0; i <= lastBelow; i += 1) {
            const layer = doc.layers[i];
            if (!isDrawable(layer)) continue;
            const isLast = i === lastBelow;
            const outTex = isLast ? belowTex : (toggle ? pingTex : pongTex);
            drawPass(
              fbo,
              outTex,
              cur,
              sourceTexture(layer, pending),
              layer.opacity,
              blendModeId(layer.blendMode),
              layer.mask,
              layer.clipping ? findClipBase(doc, i) : null,
            );
            cur = outTex;
            toggle = !toggle;
          }
        } else {
          clearTexture(belowTex);
        }

        // 表示レイヤーが 0 枚でも presentChain が必ず最終出力(空の backdrop の描画 = 画面クリア)を行う
        presentChain(undefined, pending);
        if (drainGlError() || gl.isContextLost()) {
          releaseResources();
          return false;
        }
        return true;
      } catch {
        releaseResources();
        return false;
      }
    },
    updateActivePreview(pixels, dirtyRect) {
      return updateActive(pixels, clampDirtyRect(dirtyRect));
    },
    suspend: releaseResources,
    resume,
    dispose() {
      displayCanvas.removeEventListener('webglcontextlost', onContextLost, false);
      displayCanvas.removeEventListener('webglcontextrestored', onContextRestored, false);
      releaseResources();
    },
  };
}

/**
 * 3-Layer Split-Backdrop & Zero-Readback ViewportPresenter (Phase 2 / Phase 6).
 * Caches BelowCache / ActivePreview / AboveChain on the GPU and presents
 * directly to the display canvas with gl.scissor — zero readPixels calls.
 */
import type { PaintDocument } from '../../types';
import {
  FRAGMENT_SHADER,
  VERTEX_SHADER,
  blendModeId,
  canUseGpuPath,
} from './gpu-compositor';

export interface ZeroReadbackViewportPresenter {
  readonly readbackCount: number;
  readonly canvas: HTMLCanvasElement;
  setDocument(doc: PaintDocument, activeLayerId: string | null): boolean;
  updateActivePreview(
    pixels: Uint8ClampedArray,
    dirtyRect?: { x: number; y: number; width: number; height: number },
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

function uploadRGBA(
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
  w: number,
  h: number,
  data: ArrayBufferView | null,
): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
}

export function createZeroReadbackPresenter(displayCanvas: HTMLCanvasElement): ZeroReadbackViewportPresenter | null {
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
  let maskTex: WebGLTexture | null = null;
  let clipTex: WebGLTexture | null = null;

  let width = 0;
  let height = 0;
  let cachedDoc: PaintDocument | null = null;
  let cachedActiveIndex = -1;

  let contextLost = false;

  // GL ハンドルを破棄せず null に戻す(コンテキスト喪失後は旧ハンドルが無効なため)
  const resetHandles = (): void => {
    program = null;
    fbo = null;
    vbo = null;
    belowTex = activeTex = tempTex = srcTex = pingTex = pongTex = maskTex = clipTex = null;
    uBackdrop = uSource = uOpacity = uBlend = uHasMask = uHasClip = uMask = uClipMask = null;
    posLoc = 0;
    cachedDoc = null;
    cachedActiveIndex = -1;
  };

  // 確保済みリソースを解放して初期状態へ戻す(失敗時の 2D フォールバック用)
  const releaseResources = (): void => {
    if (!gl.isContextLost()) {
      try {
        for (const t of [belowTex, activeTex, tempTex, srcTex, pingTex, pongTex, maskTex, clipTex]) {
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
      maskTex = gl.createTexture();
      clipTex = gl.createTexture();
      if (!fbo || !vbo || !belowTex || !activeTex || !tempTex || !srcTex || !pingTex || !pongTex || !maskTex || !clipTex) return false;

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

  const uploadR8 = (tex: WebGLTexture, data: Uint8ClampedArray): void => {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, data);
  };

  const findClipBase = (doc: PaintDocument, idx: number): Uint8ClampedArray | null => {
    for (let k = idx - 1; k >= 0; k -= 1) {
      const base = doc.layers[k];
      if (!base.clipping && base.pixels) return base.pixels;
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
    clipBase?: Uint8ClampedArray | null,
  ): void => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    if (targetFbo && targetTex) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, targetTex, 0);
    }
    // マスク/クリップのアップロードはその時点のアクティブユニットへ bind するため、
    // ユニット 0..3 のバインドより前に済ませる(後から上書きされるのを防ぐ。gpu-compositor.ts と同順)。
    const useMask = !!(mask && maskTex);
    const useClip = !!(clipBase && clipTex);
    gl.activeTexture(gl.TEXTURE0);
    if (useMask) uploadR8(maskTex!, mask!);
    if (useClip) uploadRGBA(gl, clipTex!, width, height, clipBase!);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, backdrop);
    gl.uniform1i(uBackdrop, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(uSource, 1);
    gl.uniform1f(uOpacity, opacity);
    gl.uniform1i(uBlend, blend);
    if (useMask) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, maskTex);
      gl.uniform1i(uMask, 2);
      gl.uniform1i(uHasMask, 1);
    } else {
      gl.uniform1i(uHasMask, 0);
    }
    if (useClip) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, clipTex);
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

  const presentChain = (dirtyRect?: { x: number; y: number; width: number; height: number }): void => {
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
      activeLayer?.visible ? activeLayer.opacity : 0,
      activeLayer ? blendModeId(activeLayer.blendMode) : 0,
      activeLayer?.mask,
      activeLayer?.clipping ? findClipBase(cachedDoc, cachedActiveIndex) : null,
    );

    if (hasAbove) {
      let cur = tempTex;
      let toggle = false;
      for (let i = cachedActiveIndex + 1; i <= lastAbove; i += 1) {
        const layer = cachedDoc.layers[i];
        if (!isDrawable(layer)) continue;
        uploadRGBA(gl, srcTex, width, height, layer.pixels ?? null);
        const isLast = i === lastAbove;
        const outTex = toggle ? pongTex : pingTex;
        drawPass(
          isLast ? null : fbo,
          isLast ? null : outTex,
          cur,
          srcTex,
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

  return {
    get readbackCount() {
      return 0;
    },
    canvas: displayCanvas,
    setDocument(doc, activeLayerId) {
      if (contextLost || gl.isContextLost() || !canUseGpuPath(doc)) return false;
      if (!Number.isInteger(doc.width) || !Number.isInteger(doc.height)) return false;
      // テクスチャ/ビューポート上限を超える文書は GPU に載せず 2D フォールバックへ
      const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      if (typeof maxTex === 'number' && maxTex > 0 && (doc.width > maxTex || doc.height > maxTex)) {
        releaseResources();
        return false;
      }
      const maxVp = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null;
      if (maxVp && typeof maxVp.length === 'number' && maxVp.length >= 2) {
        const vw = Number(maxVp[0]);
        const vh = Number(maxVp[1]);
        if ((vw > 0 && doc.width > vw) || (vh > 0 && doc.height > vh)) {
          releaseResources();
          return false;
        }
      }
      if (!ensureInit() || !fbo || !belowTex || !activeTex || !tempTex || !srcTex || !pingTex || !pongTex) {
        releaseResources();
        return false;
      }
      try {
        drainGlError(); // 以前のエラーを今回の判定へ持ち込まない
        width = doc.width;
        height = doc.height;
        if (displayCanvas.width !== width) displayCanvas.width = width;
        if (displayCanvas.height !== height) displayCanvas.height = height;
        cachedDoc = doc;
        cachedActiveIndex = doc.layers.findIndex((l) => l.id === activeLayerId);
        uploadRGBA(gl, belowTex, width, height, null);
        uploadRGBA(gl, activeTex, width, height, null);
        uploadRGBA(gl, tempTex, width, height, null);
        uploadRGBA(gl, pingTex, width, height, null);
        uploadRGBA(gl, pongTex, width, height, null);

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
          gl.disable(gl.SCISSOR_TEST);
          let cur = pingTex;
          let toggle = false;
          for (let i = 0; i <= lastBelow; i += 1) {
            const layer = doc.layers[i];
            if (!isDrawable(layer)) continue;
            uploadRGBA(gl, srcTex, width, height, layer.pixels ?? null);
            const isLast = i === lastBelow;
            const outTex = isLast ? belowTex : (toggle ? pingTex : pongTex);
            drawPass(
              fbo,
              outTex,
              cur,
              srcTex,
              layer.opacity,
              blendModeId(layer.blendMode),
              layer.mask,
              layer.clipping ? findClipBase(doc, i) : null,
            );
            cur = outTex;
            toggle = !toggle;
          }
        }

        const active = cachedActiveIndex >= 0 ? doc.layers[cachedActiveIndex] : null;
        if (active?.pixels) uploadRGBA(gl, activeTex, width, height, active.pixels);
        // 表示レイヤーが 0 枚でも presentChain が必ず最終出力(空の backdrop の描画 = 画面クリア)を行う
        presentChain();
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
      if (contextLost || gl.isContextLost() || !program || !activeTex || !cachedDoc) return false;
      if (dirtyRect) {
        gl.bindTexture(gl.TEXTURE_2D, activeTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, width);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, dirtyRect.x);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, dirtyRect.y);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, dirtyRect.x, dirtyRect.y, dirtyRect.width, dirtyRect.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      } else {
        uploadRGBA(gl, activeTex, width, height, pixels);
      }
      presentChain(dirtyRect);
      return true;
    },
    dispose() {
      displayCanvas.removeEventListener('webglcontextlost', onContextLost, false);
      displayCanvas.removeEventListener('webglcontextrestored', onContextRestored, false);
      releaseResources();
    },
  };
}

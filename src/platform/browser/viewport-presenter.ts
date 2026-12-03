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
    preserveDrawingBuffer: false,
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

  const ensureInit = (): boolean => {
    if (gl.isContextLost()) return false;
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
      return true;
    } catch {
      return false;
    }
  };

  const drawPass = (
    targetFbo: WebGLFramebuffer | null,
    targetTex: WebGLTexture | null,
    backdrop: WebGLTexture,
    source: WebGLTexture,
    opacity: number,
    blend: number,
  ): void => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    if (targetFbo && targetTex) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, targetTex, 0);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, backdrop);
    gl.uniform1i(uBackdrop, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.uniform1i(uSource, 1);
    gl.uniform1f(uOpacity, opacity);
    gl.uniform1i(uBlend, blend);
    gl.uniform1i(uHasMask, 0);
    gl.uniform1i(uHasClip, 0);
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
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
    const hasAbove = cachedActiveIndex >= 0 && cachedActiveIndex < cachedDoc.layers.length - 1;

    drawPass(
      hasAbove ? fbo : null,
      hasAbove ? tempTex : null,
      belowTex,
      activeTex,
      activeLayer?.visible ? activeLayer.opacity : 0,
      activeLayer ? blendModeId(activeLayer.blendMode) : 0,
    );

    if (hasAbove) {
      let cur = tempTex;
      let toggle = false;
      const last = cachedDoc.layers.length - 1;
      for (let i = cachedActiveIndex + 1; i <= last; i += 1) {
        const layer = cachedDoc.layers[i];
        if (!layer.visible || layer.opacity <= 0 || !layer.pixels) continue;
        uploadRGBA(gl, srcTex, width, height, layer.pixels);
        const isLast = i === last;
        const outTex = toggle ? pongTex : pingTex;
        drawPass(isLast ? null : fbo, isLast ? null : outTex, cur, srcTex, layer.opacity, blendModeId(layer.blendMode));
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
      if (!canUseGpuPath(doc) || !ensureInit() || !fbo || !belowTex || !activeTex || !tempTex || !srcTex || !pingTex || !pongTex) return false;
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

      if (cachedActiveIndex > 0) {
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
        let cur = pingTex;
        let toggle = false;
        for (let i = 0; i < cachedActiveIndex; i += 1) {
          const layer = doc.layers[i];
          if (!layer.visible || layer.opacity <= 0 || !layer.pixels) continue;
          uploadRGBA(gl, srcTex, width, height, layer.pixels);
          const isLast = i === cachedActiveIndex - 1;
          const outTex = isLast ? belowTex : (toggle ? pingTex : pongTex);
          drawPass(fbo, outTex, cur, srcTex, layer.opacity, blendModeId(layer.blendMode));
          cur = outTex;
          toggle = !toggle;
        }
      }

      const active = cachedActiveIndex >= 0 ? doc.layers[cachedActiveIndex] : null;
      if (active?.pixels) uploadRGBA(gl, activeTex, width, height, active.pixels);
      presentChain();
      return true;
    },
    updateActivePreview(pixels, dirtyRect) {
      if (!program || !activeTex || !cachedDoc) return false;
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
      for (const t of [belowTex, activeTex, tempTex, srcTex, pingTex, pongTex]) {
        if (t) gl.deleteTexture(t);
      }
      if (fbo) gl.deleteFramebuffer(fbo);
      if (vbo) gl.deleteBuffer(vbo);
      if (program) gl.deleteProgram(program);
      program = null;
      fbo = null;
      vbo = null;
      belowTex = activeTex = tempTex = srcTex = pingTex = pongTex = null;
      cachedDoc = null;
    },
  };
}

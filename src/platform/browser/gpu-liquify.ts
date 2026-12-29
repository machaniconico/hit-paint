import { applyLiquifyDab, type LiquifyDabRequest, type LiquifyMode } from '../../core/liquify-ex';

const modes: LiquifyMode[] = ['push', 'bloat', 'pinch', 'twirl-cw', 'twirl-ccw', 'reconstruct'];

export const LIQUIFY_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(corner, 0.0, 1.0);
}`;

export const LIQUIFY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform highp sampler2D source, original;
uniform vec2 center, delta;
uniform float radius, strength;
uniform int mode;
out vec4 color;

void main() {
  // Texture row zero is document row zero. Only the display pass flips Y.
  vec2 p = gl_FragCoord.xy - 0.5;
  vec2 v = p - center;
  float d = length(v);
  float falloff = max(0.0, 1.0 - d / radius);
  float amount = strength * falloff;
  ivec2 pixel = ivec2(p);
  if (amount == 0.0) {
    color = texelFetch(source, pixel, 0);
    return;
  }
  if (mode == 5) {
    color = mix(texelFetch(source, pixel, 0), texelFetch(original, pixel, 0), amount);
    return;
  }
  if (mode == 0) {
    p -= delta * amount;
  } else if (mode <= 2) {
    if (d > 0.0) p += (mode == 1 ? -1.0 : 1.0) * radius * amount * (v / d);
  } else {
    float angle = (mode == 3 ? -1.0 : 1.0) * 1.57079632679 * amount * falloff;
    float c = cos(angle), s = sin(angle);
    p = center + mat2(c, s, -s, c) * v;
  }
  color = textureLod(source, (p + 0.5) / vec2(textureSize(source, 0)), 0.0);
}`;

function required<T>(resource: T | null): T {
  if (resource === null) throw new Error('Liquify WebGL allocation failed');
  return resource;
}

function clearGlErrors(gl: WebGL2RenderingContext): void {
  for (let i = 0; i < 8; i++) {
    if (gl.getError() === gl.NO_ERROR) break;
  }
}

function setup(gl: WebGL2RenderingContext, width: number, height: number, pixels: Uint8ClampedArray) {
  const cleanup: (() => void)[] = [];
  const dispose = () => {
    gl.useProgram(null);
    while (cleanup.length) cleanup.pop()!();
  };
  try {
    if (gl.isContextLost()) throw new Error('WebGL2 context lost during liquify setup');
    clearGlErrors(gl);
    const program = required(gl.createProgram());
    cleanup.push(() => gl.deleteProgram(program));
    for (const [type, source] of [[gl.VERTEX_SHADER, LIQUIFY_VERTEX_SHADER], [gl.FRAGMENT_SHADER, LIQUIFY_FRAGMENT_SHADER]] as const) {
      const shader = required(gl.createShader(type));
      try {
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Liquify shader failed');
        gl.attachShader(program, shader);
      } finally {
        gl.deleteShader(shader);
      }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Liquify link failed');
    const uniform = (name: string) => required(gl.getUniformLocation(program, name));
    gl.useProgram(program);
    gl.uniform1i(uniform('source'), 0);
    gl.uniform1i(uniform('original'), 1);
    const mode = uniform('mode'), center = uniform('center'), delta = uniform('delta');
    const radius = uniform('radius'), strength = uniform('strength');
    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length);
    const texture = (data: Uint8Array | null) => {
      const tex = required(gl.createTexture());
      cleanup.push(() => gl.deleteTexture(tex));
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('Liquify texture upload failed');
      return tex;
    };
    const target = (data: Uint8Array | null) => {
      const tex = texture(data);
      const fbo = required(gl.createFramebuffer());
      cleanup.push(() => gl.deleteFramebuffer(fbo));
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete target');
      return { tex, fbo };
    };
    gl.activeTexture(gl.TEXTURE1);
    const original = texture(bytes);
    gl.activeTexture(gl.TEXTURE0);
    let front = target(bytes), back = target(null);
    gl.disable(gl.DITHER);
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('Liquify WebGL setup failed');
    return {
      dispose,
      reset() {
        if (gl.isContextLost()) return false;
        clearGlErrors(gl);
        gl.bindTexture(gl.TEXTURE_2D, front.tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        return !gl.isContextLost() && gl.getError() === gl.NO_ERROR;
      },
      dab(req: LiquifyDabRequest) {
        if (gl.isContextLost()) return false;
        // Clear stale errors before binding targets so setup errors also invalidate the draw.
        clearGlErrors(gl);
        gl.bindFramebuffer(gl.FRAMEBUFFER, back.fbo);
        gl.viewport(0, 0, width, height);
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, original);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, front.tex);
        gl.uniform1i(mode, modes.indexOf(req.mode));
        gl.uniform2f(center, req.x, req.y);
        gl.uniform2f(delta, req.dx ?? 0, req.dy ?? 0);
        gl.uniform1f(radius, req.radius);
        gl.uniform1f(strength, req.strength);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) return false;
        [front, back] = [back, front];
        return true;
      },
      commit() {
        if (gl.isContextLost()) throw new Error('WebGL2 context lost during liquify commit');
        const result = new Uint8ClampedArray(bytes.length);
        gl.bindFramebuffer(gl.FRAMEBUFFER, front.fbo);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(result.buffer));
        if (gl.isContextLost()) throw new Error('WebGL2 context lost during liquify commit');
        if (typeof gl.getError === 'function' && gl.getError() !== gl.NO_ERROR) {
          throw new Error('WebGL2 readback failed during liquify commit');
        }
        return result;
      },
      preview(canvas: HTMLCanvasElement) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, front.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
        gl.blitFramebuffer(0, 0, width, height, 0, gl.drawingBufferHeight, gl.drawingBufferWidth, 0, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        if (canvas === gl.canvas) return;
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
        ctx?.drawImage(gl.canvas, 0, 0, canvas.width, canvas.height);
      },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Use the preview canvas directly so strokes never need a 2D canvas transfer. */
export function createLiquifyContext(canvas: HTMLCanvasElement): WebGL2RenderingContext | null {
  if (typeof WebGL2RenderingContext === 'undefined') return null;
  try {
    return canvas.getContext('webgl2', {
      antialias: false, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: true,
    });
  } catch {
    return null;
  }
}

interface SessionOptions {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  /** Dedicated context, or null to force CPU. */
  gl?: WebGL2RenderingContext | null;
}

export class GpuLiquifySession {
  private readonly width: number;
  private readonly height: number;
  private readonly original: Uint8ClampedArray;
  private gpu?: ReturnType<typeof setup>;
  private cpu?: Uint8ClampedArray<ArrayBuffer>;

  get backend(): 'webgl2' | 'cpu' {
    return this.gpu ? 'webgl2' : 'cpu';
  }

  constructor({ width, height, pixels, gl }: SessionOptions) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
      || pixels.length !== width * height * 4) throw new RangeError('Invalid Liquify dimensions');
    this.width = width;
    this.height = height;
    this.original = pixels.slice();
    try {
      if (gl === undefined && typeof WebGL2RenderingContext !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        gl = createLiquifyContext(canvas);
      }
      if (gl) this.gpu = setup(gl, width, height, this.original);
    } catch { /* Unsupported context, shader or texture size. */ }
    if (!this.gpu) this.cpu = this.original.slice();
  }

  applyDab(req: LiquifyDabRequest): boolean {
    const { mode, x, y, radius, strength, dx = 0, dy = 0 } = req;
    const values = [x, y, radius, strength, dx, dy];
    if (!values.every(v => typeof v === 'number' && Number.isFinite(v))) return false;
    if (!values.every(v => Number.isFinite(Math.fround(v)))
      || Math.fround(radius) <= 0 || Math.fround(strength) <= 0
      || x < 0 || y < 0 || x > this.width - 1 || y > this.height - 1
      || !modes.includes(mode)) return false;
    const dab = { mode, x, y, radius, dx, dy, strength: Math.min(1, strength), originalSnapshot: this.original };
    if (this.gpu) return this.gpu.dab(dab);
    if (!this.cpu) return false;
    applyLiquifyDab(this.cpu, this.width, this.height, dab);
    return true;
  }

  reset(): void {
    if (this.gpu) {
      if (this.gpu.reset()) return;
      this.gpu.dispose();
      this.gpu = undefined;
      this.cpu = this.original.slice();
      return;
    }
    this.cpu?.set(this.original);
  }

  commit(): Uint8ClampedArray {
    if (this.gpu) return this.gpu.commit();
    if (!this.cpu) throw new Error('Disposed Liquify session');
    return this.cpu.slice();
  }

  renderPreviewToCanvas(canvas: HTMLCanvasElement): void {
    if (this.gpu) return this.gpu.preview(canvas);
    if (!this.cpu) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (canvas.width !== this.width) canvas.width = this.width;
    if (canvas.height !== this.height) canvas.height = this.height;
    ctx.putImageData(new ImageData(this.cpu, this.width, this.height), 0, 0);
  }

  dispose(): void {
    this.gpu?.dispose();
    this.gpu = undefined;
    this.cpu = undefined;
  }
}

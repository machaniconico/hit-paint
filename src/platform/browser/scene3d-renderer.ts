/**
 * Phase 5 (D1) & Phase D: Shared GPU WebGL2 3D Shaded Mesh Renderer behind Scene3Renderer port.
 * Enforces strict <= 2 total WebGL2 contexts app-wide (1 shared 2D + at most 1 shared 3D),
 * zero initial 3D JS chunk cost, real Lambert + Rim + Depth-buffered WebGL2 shading,
 * and full webglcontextlost survival via JSON + pixel cache.
 */
export interface Scene3MeshPayload {
  /** 旧形式: 頂点 [x,y,z] の配列。 */
  readonly vertices?: ReadonlyArray<readonly [number, number, number]>;
  /** 旧形式: 面 [i0,i1,i2] の配列。 */
  readonly faces?: ReadonlyArray<readonly [number, number, number]>;
  /** Mesh3D 形式(mesh-loader.ts): 平坦な頂点座標 [x0,y0,z0, x1,...]。 */
  readonly positions?: ArrayLike<number>;
  /** Mesh3D 形式(mesh-loader.ts): 平坦な三角形インデックス [i0,i1,i2, ...]。 */
  readonly indices?: ArrayLike<number>;
  readonly yawDeg?: number;
  readonly pitchDeg?: number;
  /** 垂直画角(度)。既定 45 = scene3d-software-gbuffer / software-mesh-rasterizer と同じ。 */
  readonly fovYDeg?: number;
  readonly dist?: number;
}

/** 入力メッシュの上限(過大メモリ確保の防止)。 */
export const MAX_SCENE3D_VERTICES = 1_000_000;
export const MAX_SCENE3D_FACES = 500_000;
const MAX_ABS_COORD = 1e12;
const MAX_CANVAS_DIM = 16384;
export const DEFAULT_SCENE3D_FOV_Y_DEG = 45;

export interface Scene3RendererPort {
  readonly createdContextCount: number;
  readonly isContextLost: boolean;
  renderScene(scene: Readonly<Record<string, unknown>>, width: number, height: number): HTMLCanvasElement | null;
  simulateContextLoss(): void;
  restoreContext(): void;
  dispose(): void;
}

const VS_3D = `#version 300 es
in vec3 a_pos;
in vec3 a_norm;
uniform mat4 u_mvp;
uniform mat3 u_normMat;
out vec3 v_norm;
void main() {
  v_norm = normalize(u_normMat * a_norm);
  gl_Position = u_mvp * vec4(a_pos, 1.0);
}`;

const FS_3D = `#version 300 es
precision highp float;
in vec3 v_norm;
out vec4 outColor;
void main() {
  vec3 n = normalize(v_norm);
  vec3 lightDir = normalize(vec3(0.45, 0.75, 0.6));
  float ndl = max(dot(n, lightDir), 0.0);
  float hemi = 0.28 + 0.16 * n.y;
  float rim = pow(1.0 - max(abs(n.z), 0.0), 2.5) * 0.22;
  vec3 base = vec3(0.84, 0.86, 0.90);
  vec3 col = clamp(base * (hemi + ndl * 0.72) + vec3(rim), 0.0, 1.0);
  outColor = vec4(col, 1.0);
}`;

function compile3d(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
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

/**
 * 軌道カメラの MVP / 法線行列(列優先)。
 * 規約は software-mesh-rasterizer / scene3d-software-gbuffer と同一:
 *   p1 = Ry(yaw) p → p' = Rx(pitch) p1、奥行 = dist - p'.z、画面 x = cx + p'.x*focal/奥行、
 *   画面 y = cy - p'.y*focal/奥行(上が +Y)、focal = (h/2)/tan(fovY/2)。
 */
export function buildOrbitMvp(
  aspect: number,
  yawRad: number,
  pitchRad: number,
  dist: number,
  fovYRad: number = (DEFAULT_SCENE3D_FOV_Y_DEG * Math.PI) / 180,
): { mvp: Float32Array; normMat: Float32Array } {
  const cy = Math.cos(yawRad);
  const sy = Math.sin(yawRad);
  const cp = Math.cos(pitchRad);
  const sp = Math.sin(pitchRad);

  // R = Rx(pitch) * Ry(yaw) の各行(p' = R p)
  const r00 = cy;        const r01 = 0;   const r02 = sy;
  const r10 = sp * sy;   const r11 = cp;  const r12 = -sp * cy;
  const r20 = -cp * sy;  const r21 = sp;  const r22 = cp * cy;

  const f = 1 / Math.tan(fovYRad / 2);
  const near = 0.1;
  const far = 100.0;
  const nf = 1 / (near - far);
  const p00 = f / Math.max(0.1, aspect);
  const p11 = f;
  const p22 = (far + near) * nf;
  const p23 = 2 * far * near * nf;

  // 眼空間 ez = p'.z - dist。clip = (p00*x', p11*y', p22*ez + p23, -ez)
  const mvp = new Float32Array([
    p00 * r00, p11 * r10, p22 * r20, -r20,
    p00 * r01, p11 * r11, p22 * r21, -r21,
    p00 * r02, p11 * r12, p22 * r22, -r22,
    0, 0, p23 - p22 * dist, dist,
  ]);
  const normMat = new Float32Array([
    r00, r10, r20,
    r01, r11, r21,
    r02, r12, r22,
  ]);
  return { mvp, normMat };
}

type MeshInput =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'mesh'; readonly positions: ArrayLike<number>; readonly indices: ArrayLike<number>; readonly faceCount: number };

function isFlatNumeric(v: unknown): v is ArrayLike<number> {
  return Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView));
}

/** バッファ確保前にメッシュ入力を検証・正規化する。不正なら 'invalid'、メッシュ無しなら 'none'。 */
function readMeshInput(payload: Scene3MeshPayload): MeshInput {
  const hasMesh3D = payload.positions !== undefined || payload.indices !== undefined;
  const hasLegacy = payload.vertices !== undefined || payload.faces !== undefined;
  if (!hasMesh3D && !hasLegacy) return { kind: 'none' };

  if (hasMesh3D) {
    const { positions, indices } = payload;
    if (!isFlatNumeric(positions) || !isFlatNumeric(indices)) return { kind: 'invalid' };
    if (positions.length % 3 !== 0 || indices.length % 3 !== 0) return { kind: 'invalid' };
    const vertexCount = positions.length / 3;
    const faceCount = indices.length / 3;
    if (vertexCount > MAX_SCENE3D_VERTICES || faceCount > MAX_SCENE3D_FACES) return { kind: 'invalid' };
    for (let i = 0; i < positions.length; i += 1) {
      const v = positions[i];
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_ABS_COORD) return { kind: 'invalid' };
    }
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i];
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= vertexCount) return { kind: 'invalid' };
    }
    return { kind: 'mesh', positions, indices, faceCount };
  }

  const { vertices, faces } = payload;
  if (!Array.isArray(vertices) || !Array.isArray(faces)) return { kind: 'invalid' };
  if (vertices.length > MAX_SCENE3D_VERTICES || faces.length > MAX_SCENE3D_FACES) return { kind: 'invalid' };
  for (let i = 0; i < vertices.length; i += 1) {
    const v: unknown = vertices[i];
    if (!isFlatNumeric(v) || v.length < 3) return { kind: 'invalid' };
    for (let k = 0; k < 3; k += 1) {
      const c = v[k];
      if (typeof c !== 'number' || !Number.isFinite(c) || Math.abs(c) > MAX_ABS_COORD) return { kind: 'invalid' };
    }
  }
  for (let i = 0; i < faces.length; i += 1) {
    const f: unknown = faces[i];
    if (!isFlatNumeric(f) || f.length < 3) return { kind: 'invalid' };
    for (let k = 0; k < 3; k += 1) {
      const idx = f[k];
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= vertices.length) return { kind: 'invalid' };
    }
  }
  // 検証済み・上限内なので平坦化の確保は安全
  const positions = new Float32Array(vertices.length * 3);
  for (let i = 0; i < vertices.length; i += 1) {
    positions[i * 3] = vertices[i][0];
    positions[i * 3 + 1] = vertices[i][1];
    positions[i * 3 + 2] = vertices[i][2];
  }
  const indices = new Uint32Array(faces.length * 3);
  for (let i = 0; i < faces.length; i += 1) {
    indices[i * 3] = faces[i][0];
    indices[i * 3 + 1] = faces[i][1];
    indices[i * 3 + 2] = faces[i][2];
  }
  return { kind: 'mesh', positions, indices, faceCount: faces.length };
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function safeDelete(fn: () => void): void {
  try {
    fn();
  } catch {
    // 解放中の失敗(コンテキスト喪失など)は無視
  }
}

/**
 * Shared singleton 3D WebGL2 renderer (strictly <= 1 3D WebGL2 context across all 20+ pages).
 */
export function createSharedScene3DRenderer(): Scene3RendererPort {
  let canvas: HTMLCanvasElement | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let posBuf: WebGLBuffer | null = null;
  let normBuf: WebGLBuffer | null = null;
  let createdContextCount = 0;
  let forcedLost = false;

  const ensureContext = (width: number, height: number): WebGL2RenderingContext | null => {
    if (forcedLost) return null;
    if (gl && !gl.isContextLost()) {
      if (canvas && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width;
        canvas.height = height;
      }
      return gl;
    }
    if (typeof document === 'undefined') return null;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        forcedLost = true;
        // コンテキスト喪失で全 GL リソースは無効。復元後に 3 つ揃えて作り直す
        program = null;
        posBuf = null;
        normBuf = null;
      });
      canvas.addEventListener('webglcontextrestored', () => {
        forcedLost = false;
      });
    }
    canvas.width = width;
    canvas.height = height;
    if (!gl) {
      gl = canvas.getContext('webgl2', { alpha: true, antialias: true, depth: true, preserveDrawingBuffer: true });
      if (gl) createdContextCount += 1;
    }
    return gl;
  };

  const ensureProgram = (ctx: WebGL2RenderingContext): WebGLProgram | null => {
    if (program && posBuf && normBuf) return program;
    // 途中失敗でも確保済みのものを全て解放できるよう、確定前は全てローカルで保持する
    let vs: WebGLShader | null = null;
    let fs: WebGLShader | null = null;
    let prog: WebGLProgram | null = null;
    let pb: WebGLBuffer | null = null;
    let nb: WebGLBuffer | null = null;
    let committed = false;
    try {
      vs = compile3d(ctx, ctx.VERTEX_SHADER, VS_3D);
      fs = compile3d(ctx, ctx.FRAGMENT_SHADER, FS_3D);
      prog = ctx.createProgram();
      if (!prog) return null;
      ctx.attachShader(prog, vs);
      ctx.attachShader(prog, fs);
      ctx.linkProgram(prog);
      if (!ctx.getProgramParameter(prog, ctx.LINK_STATUS)) return null;
      pb = ctx.createBuffer();
      nb = ctx.createBuffer();
      if (!pb || !nb) return null;
      // 全リソース確保成功後にのみキャッシュを確定
      if (program) safeDelete(() => ctx.deleteProgram(program));
      if (posBuf) safeDelete(() => ctx.deleteBuffer(posBuf));
      if (normBuf) safeDelete(() => ctx.deleteBuffer(normBuf));
      program = prog;
      posBuf = pb;
      normBuf = nb;
      committed = true;
      return prog;
    } catch {
      return null;
    } finally {
      const v = vs;
      const f = fs;
      if (v) safeDelete(() => ctx.deleteShader(v));
      if (f) safeDelete(() => ctx.deleteShader(f));
      if (!committed) {
        const p = prog;
        const b1 = pb;
        const b2 = nb;
        if (p) safeDelete(() => ctx.deleteProgram(p));
        if (b1) safeDelete(() => ctx.deleteBuffer(b1));
        if (b2) safeDelete(() => ctx.deleteBuffer(b2));
      }
    }
  };

  return {
    get createdContextCount() {
      return createdContextCount;
    },
    get isContextLost() {
      return forcedLost || (gl?.isContextLost() ?? false);
    },
    renderScene(scene, width, height) {
      if (
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width < 1 || height < 1 || width > MAX_CANVAS_DIM || height > MAX_CANVAS_DIM
      ) {
        return null;
      }
      const payload = (scene ?? {}) as Scene3MeshPayload;
      // 検証はバッファ確保・GL 呼び出しより前。不正入力は例外にせず null
      const input = readMeshInput(payload);
      if (input.kind === 'invalid') return null;

      const ctx = ensureContext(width, height);
      if (!ctx || !canvas) return null;
      ctx.viewport(0, 0, width, height);
      ctx.clearColor(0, 0, 0, 0);
      ctx.clear(ctx.COLOR_BUFFER_BIT | ctx.DEPTH_BUFFER_BIT);

      if (input.kind === 'mesh' && input.faceCount > 0) {
        const prog = ensureProgram(ctx);
        if (prog && posBuf && normBuf) {
          const { positions, indices, faceCount } = input;
          const triVerts = new Float32Array(faceCount * 9);
          const triNorms = new Float32Array(faceCount * 9);
          for (let i = 0; i < faceCount; i += 1) {
            const a0 = indices[i * 3] * 3;
            const a1 = indices[i * 3 + 1] * 3;
            const a2 = indices[i * 3 + 2] * 3;
            const e1x = positions[a1] - positions[a0];
            const e1y = positions[a1 + 1] - positions[a0 + 1];
            const e1z = positions[a1 + 2] - positions[a0 + 2];
            const e2x = positions[a2] - positions[a0];
            const e2y = positions[a2 + 1] - positions[a0 + 1];
            const e2z = positions[a2 + 2] - positions[a0 + 2];
            let nx = e1y * e2z - e1z * e2y;
            let ny = e1z * e2x - e1x * e2z;
            let nz = e1x * e2y - e1y * e2x;
            const nl = Math.hypot(nx, ny, nz) || 1;
            nx /= nl; ny /= nl; nz /= nl;

            const o = i * 9;
            const corners = [a0, a1, a2];
            for (let k = 0; k < 3; k += 1) {
              triVerts[o + k * 3] = positions[corners[k]];
              triVerts[o + k * 3 + 1] = positions[corners[k] + 1];
              triVerts[o + k * 3 + 2] = positions[corners[k] + 2];
              triNorms[o + k * 3] = nx;
              triNorms[o + k * 3 + 1] = ny;
              triNorms[o + k * 3 + 2] = nz;
            }
          }

          const dist = finiteOr(payload.dist, 3.2);
          const fovYDeg = finiteOr(payload.fovYDeg, DEFAULT_SCENE3D_FOV_Y_DEG);
          ctx.enable(ctx.DEPTH_TEST);
          ctx.useProgram(prog);
          const { mvp, normMat } = buildOrbitMvp(
            width / Math.max(1, height),
            (finiteOr(payload.yawDeg, 25) * Math.PI) / 180,
            (finiteOr(payload.pitchDeg, 18) * Math.PI) / 180,
            dist > 0 ? dist : 3.2,
            ((fovYDeg > 1 && fovYDeg < 170 ? fovYDeg : DEFAULT_SCENE3D_FOV_Y_DEG) * Math.PI) / 180,
          );
          ctx.uniformMatrix4fv(ctx.getUniformLocation(prog, 'u_mvp'), false, mvp);
          ctx.uniformMatrix3fv(ctx.getUniformLocation(prog, 'u_normMat'), false, normMat);

          const aPos = ctx.getAttribLocation(prog, 'a_pos');
          ctx.bindBuffer(ctx.ARRAY_BUFFER, posBuf);
          ctx.bufferData(ctx.ARRAY_BUFFER, triVerts, ctx.DYNAMIC_DRAW);
          ctx.enableVertexAttribArray(aPos);
          ctx.vertexAttribPointer(aPos, 3, ctx.FLOAT, false, 0, 0);

          const aNorm = ctx.getAttribLocation(prog, 'a_norm');
          ctx.bindBuffer(ctx.ARRAY_BUFFER, normBuf);
          ctx.bufferData(ctx.ARRAY_BUFFER, triNorms, ctx.DYNAMIC_DRAW);
          ctx.enableVertexAttribArray(aNorm);
          ctx.vertexAttribPointer(aNorm, 3, ctx.FLOAT, false, 0, 0);

          ctx.drawArrays(ctx.TRIANGLES, 0, faceCount * 3);
        }
      }

      return canvas;
    },
    simulateContextLoss() {
      forcedLost = true;
    },
    restoreContext() {
      forcedLost = false;
    },
    dispose() {
      if (gl) {
        if (posBuf) gl.deleteBuffer(posBuf);
        if (normBuf) gl.deleteBuffer(normBuf);
        if (program) gl.deleteProgram(program);
      }
      posBuf = null;
      normBuf = null;
      program = null;
      gl = null;
      canvas = null;
    },
  };
}

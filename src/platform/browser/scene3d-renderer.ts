import type { Scene3dPbrOptions, PbrVec3, ShadowGeometry } from '../../core/scene3d-pbr';
import { directionFromLight, resolvePbr, shadowFrame, validGeometry, validatePbrCamera, visitFaces } from '../../core/scene3d-pbr';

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
  readonly pbr?: Scene3dPbrOptions;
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
function readMeshInput(payload: Scene3MeshPayload, strict = false): MeshInput {
  const hasMesh3D = strict ? "positions" in payload || "indices" in payload : payload.positions !== undefined || payload.indices !== undefined;
  const hasLegacy = strict ? "vertices" in payload || "faces" in payload : payload.vertices !== undefined || payload.faces !== undefined;
  if (!hasMesh3D && !hasLegacy) return { kind: 'none' };

  if (hasMesh3D) {
    const { positions, indices } = payload;
    if (!isFlatNumeric(positions) || !isFlatNumeric(indices)) return { kind: 'invalid' };
    if (strict) return validGeometry({ positions, indices }) ? {kind:"mesh", positions, indices, faceCount:indices.length/3} : {kind:"invalid"};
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
  const positions = new (strict ? Float64Array : Float32Array)(vertices.length * 3);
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
  let simulatedLost = false, eventLost = false, generation = 0;
  let pipeline: Pipeline | undefined;
  const lost = () => simulatedLost || eventLost || (gl?.isContextLost() ?? false);
  function invalidate() {
    generation++;
    pipeline = undefined;
    program = posBuf = normBuf = null;
  }
  function release() {
    const ctx = gl;
    if (ctx && !lost()) {
      pipeline?.release();
      if (posBuf) ctx.deleteBuffer(posBuf);
      if (normBuf) ctx.deleteBuffer(normBuf);
      if (program) ctx.deleteProgram(program);
    }
    invalidate();
  }
  function onLost(event: Event) {
    event.preventDefault();
    eventLost = true;
    invalidate();
  }
  function onRestored() { eventLost = false; }


  const ensureContext = (width: number, height: number): WebGL2RenderingContext | null => {
    if (lost()) return null;
    if (gl) {
      if (canvas && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width;
        canvas.height = height;
      }
      return gl;
    }
    if (typeof document === 'undefined') return null;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.addEventListener('webglcontextlost', onLost);
      canvas.addEventListener('webglcontextrestored', onRestored);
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


  function renderPhysical(payload: Scene3MeshPayload, options: Scene3dPbrOptions, width: number, height: number) {
    const settings = resolvePbr(options);
    const { yawDeg = 25, pitchDeg = 18, dist = 3.2, fovYDeg = 45 } = payload;
    const cam = validatePbrCamera(width,height,yawDeg,pitchDeg,dist,fovYDeg);
    const mesh = readMeshInput(payload,true);
    if (mesh.kind === 'invalid') return null;
    const ctx = ensureContext(width,height);
    if (!ctx || !canvas || lost()) return null;
    const viewport = ctx.getParameter(ctx.MAX_VIEWPORT_DIMS);
    const size = settings.rig.shadowMapSize;
    if (width>viewport[0] || height>viewport[1] || size>ctx.getParameter(ctx.MAX_TEXTURE_SIZE) ||
        ctx.drawingBufferWidth!==width || ctx.drawingBufferHeight!==height) return null;
    const frame = mesh.kind==='mesh' && shadowFrame(mesh,settings.rig);
    if (mesh.kind!=='mesh' || !frame || !frame.count) {
      clearOutput(ctx,width,height);
      return ctx.getError()===ctx.NO_ERROR ? canvas : null;
    }
    const epoch = generation;
    const alive = () => epoch===generation && !lost();
    let candidate: Pipeline | undefined;
    try {
      candidate = pipeline && (!frame.matrix || pipeline.size===size) ? pipeline :
        createPipeline(ctx,frame.matrix ? size : 0,alive);
      drawPbr(ctx,candidate,mesh,frame,cam,settings,width,height);
      if (!alive() || ctx.getError()!==ctx.NO_ERROR) return null;
      if (candidate!==pipeline) {
        pipeline?.release();
        pipeline=candidate;
      }
      return canvas;
    } finally {
      if (alive()) {
        ctx.bindFramebuffer(ctx.FRAMEBUFFER,null);
        ctx.bindVertexArray(null);
        ctx.depthFunc(ctx.LESS);
        ctx.depthMask(true);
        if (candidate!==pipeline) candidate?.release();
      }
    }
  }

  const port: Scene3RendererPort = {
    get createdContextCount() {
      return createdContextCount;
    },
    get isContextLost() {
      return lost();
    },
    renderScene(scene, width, height) {
      if (
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width < 1 || height < 1 || width > MAX_CANVAS_DIM || height > MAX_CANVAS_DIM
      ) {
        return null;
      }
      const payload = (scene ?? {}) as Scene3MeshPayload;
      const options = payload.pbr;
      if (options !== undefined) {
        try { return renderPhysical(payload, options, width, height); }
        catch { return null; }
      }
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
      release();
      simulatedLost = true;
    },
    restoreContext() {
      simulatedLost = false;
    },
    dispose() {
      canvas?.removeEventListener('webglcontextlost', onLost);
      canvas?.removeEventListener('webglcontextrestored', onRestored);
      release();
      if (gl && !lost() && typeof gl.getExtension === 'function') gl.getExtension('WEBGL_lose_context')?.loseContext();
      gl = null;
      canvas = null;
      eventLost = false;
      if (appRenderer === port) appRenderer = undefined;
    },
  };
  return port;
}

const DEPTH_VS = `#version 300 es
layout(location=0) in vec3 position;
uniform mat4 lightSpace;
void main() { gl_Position = lightSpace * vec4(position,1.0); }`;
const DEPTH_FS = `#version 300 es
precision highp float;
void main() {}`;

const PBR_VS = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
uniform mat4 mvp;
uniform bool ground;
out vec3 point, face;
void main() {
  point = position;
  face = normal;
  if (ground) {
    vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    gl_Position = vec4(p,1.0,1.0);
  } else gl_Position = mvp * vec4(position,1.0);
}`;

const PBR_FS = `#version 300 es
precision highp float;
precision highp int;
in vec3 point, face;
uniform vec3 eye, base, keyDir, keyColor, fillDir, fillColor;
uniform float metallic, roughness, ambient, bias, strength, softness;
uniform mat4 lightSpace;
uniform highp sampler2D depths;
uniform bool ground;
uniform mat3 rotation;
uniform vec2 halfSize;
uniform float focal, floorY;
out vec4 outputColor;

float tap(ivec2 p, int size, float z) {
  if (min(p.x,p.y)<0 || max(p.x,p.y)>=size) return 1.0;
  return step(z,texelFetch(depths,p,0).r);
}
float visibility(vec3 world) {
  if (strength==0.0) return 1.0;
  vec3 s=(lightSpace*vec4(world,1.0)).xyz*0.5+0.5;
  if (any(lessThan(s,vec3(0))) || any(greaterThan(s,vec3(1)))) return 1.0;
  int size=textureSize(depths,0).x;
  ivec2 p=min(ivec2(size-1),ivec2(floor(s.xy*float(size))));
  float center=tap(p,size,s.z-bias);
  if (softness==0.0) return center;
  int stride=int(ceil(3.0*softness));
  float sum=0.0;
  for (int i=-1;i<=1;i++) for (int j=-1;j<=1;j++)
    sum+=tap(p+ivec2(i,j)*stride,size,s.z-bias);
  return mix(center,sum/9.0,softness);
}
vec3 direct(vec3 n,vec3 v,vec3 l,vec3 color) {
  float nl=clamp(dot(n,l),0.0,1.0), nv=clamp(dot(n,v),0.0,1.0);
  if (nl<=0.0 || nv<=0.0 || length(l+v)<=1e-12) return vec3(0);
  vec3 h=normalize(l+v);
  float nh=clamp(dot(n,h),0.0,1.0), vh=clamp(dot(v,h),0.0,1.0);
  float a2=pow(roughness,4.0), k=pow(roughness+1.0,2.0)/8.0;
  float term=nh*nh*(a2-1.0)+1.0;
  float d=a2/(3.14159265*term*term);
  float g=nl/(nl*(1.0-k)+k)*nv/(nv*(1.0-k)+k);
  vec3 f0=mix(vec3(0.04),base,metallic);
  vec3 f=f0+(1.0-f0)*pow(1.0-vh,5.0);
  return ((1.0-f)*(1.0-metallic)*base/3.14159265+d*g*f/max(4.0*nl*nv,1e-6))*color*nl;
}
void main() {
  if (ground) {
    vec3 ray=transpose(rotation)*vec3((gl_FragCoord.xy-halfSize)/focal,-1.0);
    if (ray.y==0.0) discard;
    float z=(floorY-eye.y)/ray.y;
    if (!(z>=0.1 && z<=100.0)) discard;
    outputColor=vec4(0,0,0,strength*(1.0-visibility(eye+ray*z)));
    return;
  }
  vec3 v=normalize(eye-point), n=normalize(face);
  if (dot(v,n)<0.0) n=-n;
  vec3 x=base*ambient+direct(n,v,keyDir,keyColor)*(1.0-strength*(1.0-visibility(point)))
    +direct(n,v,fillDir,fillColor);
  x=clamp(x,0.0,1e6);
  x=clamp(x*(2.51*x+0.03)/(x*(2.43*x+0.59)+0.14),0.0,1.0);
  outputColor=vec4(mix(12.92*x,1.055*pow(x,vec3(1.0/2.4))-0.055,greaterThan(x,vec3(0.0031308))),1);
}`;

type GL = WebGL2RenderingContext;
type Release = () => void;
function required<T>(value: T | null) {
  if (value === null) throw new Error('PBR resource unavailable');
  return value;
}

// A candidate owns every handle until its first successful frame.
function createPipeline(gl: GL, size: number, alive: () => boolean) {
  const releases: Release[] = [];
  function own<T>(value: T | null, remove: (v: T) => void) {
    const handle = required(value);
    releases.push(() => remove(handle));
    return handle;
  }
  function release() {
    if (alive()) releases.splice(0).reverse().forEach(safeDelete);
  }
  function link(vs: string, fs: string, names: string) {
    const shaders: WebGLShader[] = [];
    try {
      shaders.push(compile3d(gl, gl.VERTEX_SHADER, vs));
      shaders.push(compile3d(gl, gl.FRAGMENT_SHADER, fs));
      const program = own(gl.createProgram(), p => gl.deleteProgram(p));
      for (const shader of shaders) gl.attachShader(program, shader);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('PBR link failed');
      const uniforms: Record<string, WebGLUniformLocation> = {};
      for (const name of names.split(' ')) uniforms[name] = required(gl.getUniformLocation(program, name));
      return { program, uniforms };
    } finally {
      if (alive()) for (const shader of shaders) gl.deleteShader(shader);
    }
  }
  try {
    for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++) {
      /* drain prior errors */
    }
    const color = link(
      PBR_VS,
      PBR_FS,
      'mvp ground eye base keyDir keyColor fillDir fillColor metallic roughness ambient bias strength softness lightSpace depths rotation halfSize focal floorY',
    );
    const depth = size ? link(DEPTH_VS, DEPTH_FS, 'lightSpace') : null;
    const vao = own(gl.createVertexArray(), v => gl.deleteVertexArray(v));
    gl.bindVertexArray(vao);
    const buffers = [0, 1].map(i => {
      const buffer = own(gl.createBuffer(), b => gl.deleteBuffer(b));
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 0, 0);
      return buffer;
    });
    let texture: WebGLTexture | null = null,
      fbo: WebGLFramebuffer | null = null;
    if (size) {
      texture = own(gl.createTexture(), t => gl.deleteTexture(t));
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.NONE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, size, size, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('Depth storage failed');
      fbo = own(gl.createFramebuffer(), f => gl.deleteFramebuffer(f));
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texture, 0);
      gl.drawBuffers([gl.NONE]);
      gl.readBuffer(gl.NONE);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
        throw new Error('Incomplete shadow map');
    }
    if (!alive() || gl.getError() !== gl.NO_ERROR) throw new Error('PBR setup failed');
    return { color, depth, vao, buffers, texture, fbo, size, release };
  } catch (error) {
    release();
    throw error;
  }
}

type Pipeline = ReturnType<typeof createPipeline>;
type Camera = ReturnType<typeof validatePbrCamera>;
function orbitPbr(cam: Camera, width: number, height: number, center: PbrVec3) {
  const { yaw, pitch, dist, focal } = cam;
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch);
  const rotation = [cy, sp * sy, -cp * sy, 0, cp, sp, sy, -sp * cy, cp * cy];
  const eye = [-cp * sy * dist - center.x, sp * dist - center.y, cp * cy * dist - center.z];
  const mvp = new Float32Array(16);
  const zScale = 100.1 / 99.9;
  for (let i = 0; i < 4; i++) {
    const row = (r: number) =>
      i < 3 ? rotation[3 * i + r] : -eye.reduce((sum, e, j) => sum + rotation[j * 3 + r] * e, 0);
    mvp[i * 4] = (row(0) * 2 * focal) / width;
    mvp[i * 4 + 1] = (row(1) * 2 * focal) / height;
    mvp[i * 4 + 2] = -row(2) * zScale - (i === 3 ? 20 / 99.9 : 0);
    mvp[i * 4 + 3] = -row(2);
  }
  return { rotation, eye, mvp };
}

function drawPbr(
  gl: GL,
  pipeline: Pipeline,
  mesh: ShadowGeometry,
  frame: ReturnType<typeof shadowFrame>,
  cam: Camera,
  { material, rig }: ReturnType<typeof resolvePbr>,
  width: number,
  height: number,
) {
  const { center, count, ground, matrix } = frame;
  const { vao, buffers, depth, color, texture, fbo, size } = pipeline;
  const positions = new Float32Array(count * 3),
    normals = new Float32Array(count * 3);
  let offset = 0;
  visitFaces(mesh, (a, b, c, n) => {
    for (const p of [a, b, c]) {
      positions.set([p.x - center.x, p.y - center.y, p.z - center.z], offset);
      normals.set([n.x, n.y, n.z], offset);
      offset += 3;
    }
  });
  gl.bindVertexArray(vao);
  buffers.forEach((b, i) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, i ? normals : positions, gl.DYNAMIC_DRAW);
  });
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.depthFunc(gl.LESS);
  gl.depthMask(true);
  gl.clearDepth(1);
  gl.activeTexture(gl.TEXTURE0);
  if (matrix && depth) {
    for (let i = 0; i < 3; i++)
      matrix[i + 12] += matrix[i] * center.x + matrix[i + 4] * center.y + matrix[i + 8] * center.z;
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, size, size);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(depth.program);
    gl.uniformMatrix4fv(depth.uniforms.lightSpace, false, new Float32Array(matrix));
    gl.drawArrays(gl.TRIANGLES, 0, count);
  }
  clearOutput(gl, width, height);
  gl.useProgram(color.program);
  const u = color.uniforms;
  const { eye, rotation, mvp } = orbitPbr(cam, width, height, center);
  gl.uniformMatrix4fv(u.mvp, false, mvp);
  gl.uniformMatrix3fv(u.rotation, false, rotation);
  gl.uniform3fv(u.eye, eye);
  gl.uniform2f(u.halfSize, width / 2, height / 2);
  gl.uniform1f(u.focal, cam.focal);
  gl.uniform1f(u.floorY, -center.y);
  gl.uniform3fv(u.base, [...material.baseColor]);
  gl.uniform1f(u.metallic, material.metallic);
  gl.uniform1f(u.roughness, material.roughness);
  gl.uniform1f(u.ambient, rig.ambient);
  gl.uniform1f(u.bias, rig.shadowBias);
  gl.uniform1f(u.strength, matrix ? rig.shadowStrength : 0);
  gl.uniform1f(u.softness, rig.shadowSoftness);
  for (const name of ['key', 'fill'] as const) {
    const source = rig[name];
    const { x, y, z } = directionFromLight(source ?? rig.key);
    gl.uniform3f(u[name + 'Dir'], x, y, z);
    gl.uniform3fv(u[name + 'Color'], source ? source.color.map(c => c * source.intensity) : [0, 0, 0]);
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.uniform1i(u.depths, 0);
  if (matrix) gl.uniformMatrix4fv(u.lightSpace, false, new Float32Array(matrix));
  gl.uniform1i(u.ground, 0);
  gl.drawArrays(gl.TRIANGLES, 0, count);
  if (ground) {
    gl.depthMask(false);
    gl.depthFunc(gl.EQUAL);
    gl.uniform1i(u.ground, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
function clearOutput(gl: GL, width: number, height: number) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, width, height);
  gl.clearColor(0, 0, 0, 0);
  gl.clearDepth(1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
}

let appRenderer: Scene3RendererPort | undefined;
export function getAppScene3dRenderer(): Scene3RendererPort {
  return (appRenderer ??= createSharedScene3DRenderer());
}

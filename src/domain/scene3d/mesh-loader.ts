/**
 * Pillar 2: Zero-Dependency Wavefront .OBJ & glTF 2.0 JSON 3D Mesh Loader.
 * Enables importing custom 3D backgrounds, props, and character meshes for
 * real-time shaded preview and LT (Line & Tone) conversion with zero third-party deps.
 */

export interface Mesh3D {
  readonly name: string;
  /** Flat vertex positions [x0,y0,z0, x1,y1,z1, ...] */
  readonly positions: Float32Array;
  /** Flat triangle indices [i0,i1,i2, ...] */
  readonly indices: Uint32Array;
  /** Per-triangle object/group ID for LT crease & boundary extraction. */
  readonly triangleObjectIds: Uint32Array;
}

/**
 * Parse a Wavefront `.obj` text string into a triangulated `Mesh3D`.
 * Supports `v`, `f` (triangles, quads, and convex n-gons with `v`, `v/vt`, `v//vn`, `v/vt/vn`),
 * negative relative indices, and `o` / `g` object groups.
 */
export function parseObjMesh(objText: string, defaultName = 'OBJ Mesh'): Mesh3D {
  const verts: number[] = [];
  const indices: number[] = [];
  const triObjIds: number[] = [];
  let name = defaultName;
  let currentObjId = 1;

  const lines = objText.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];

    if (cmd === 'o' || cmd === 'g') {
      if (parts[1]) name = parts.slice(1).join(' ');
      currentObjId += 1;
    } else if (cmd === 'v' && parts.length >= 4) {
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const z = Number(parts[3]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        verts.push(x, y, z);
      }
    } else if (cmd === 'f' && parts.length >= 4) {
      const vCount = verts.length / 3;
      const faceVerts: number[] = [];
      for (let i = 1; i < parts.length; i += 1) {
        const token = parts[i].split('/')[0];
        let idx = parseInt(token, 10);
        if (!Number.isFinite(idx)) continue;
        idx = idx < 0 ? vCount + idx : idx - 1;
        if (idx >= 0 && idx < vCount) faceVerts.push(idx);
      }
      // Fan triangulation for quads / n-gons
      for (let i = 1; i + 1 < faceVerts.length; i += 1) {
        indices.push(faceVerts[0], faceVerts[i], faceVerts[i + 1]);
        triObjIds.push(currentObjId);
      }
    }
  }

  return {
    name,
    positions: new Float32Array(verts),
    indices: new Uint32Array(indices),
    triangleObjectIds: new Uint32Array(triObjIds),
  };
}

/**
 * Create a built-in architectural 3D room/box prop mesh for instant background LT testing.
 */
export function createBuiltinCubeProp(size = 1.0, name = '3D Cube Prop'): Mesh3D {
  const h = size * 0.5;
  const positions = new Float32Array([
    -h, -h,  h,   h, -h,  h,   h,  h,  h,  -h,  h,  h, // front
    -h, -h, -h,  -h,  h, -h,   h,  h, -h,   h, -h, -h, // back
  ]);
  const indices = new Uint32Array([
    0, 1, 2,  0, 2, 3, // front
    4, 5, 6,  4, 6, 7, // back
    3, 2, 6,  3, 6, 5, // top
    4, 7, 1,  4, 1, 0, // bottom
    1, 7, 6,  1, 6, 2, // right
    4, 0, 3,  4, 3, 5, // left
  ]);
  const triangleObjectIds = new Uint32Array(indices.length / 3).fill(1);
  return { name, positions, indices, triangleObjectIds };
}

const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i += 1) {
    table[chars.charCodeAt(i)] = i;
  }
  return table;
})();

function decodeBase64Bytes(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;
  const outLen = Math.max(0, ((clean.length * 3) >> 2) - pad);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] & 63;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] & 63;
    const c2 = i + 2 < clean.length && clean[i + 2] !== '=' ? B64_LOOKUP[clean.charCodeAt(i + 2)] & 63 : 0;
    const c3 = i + 3 < clean.length && clean[i + 3] !== '=' ? B64_LOOKUP[clean.charCodeAt(i + 3)] & 63 : 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

/**
 * Parse a glTF 2.0 JSON file (`.gltf` with embedded base64 data URI buffers)
 * into a triangulated `Mesh3D` (zero external dependencies).
 */
export function parseGltfMesh(gltfJson: string, defaultName = 'glTF Mesh'): Mesh3D {
  const root = JSON.parse(gltfJson) as {
    buffers?: Array<{ uri?: string }>;
    bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number }>;
    accessors?: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }>;
    meshes?: Array<{ name?: string; primitives: Array<{ attributes: { POSITION?: number }; indices?: number }> }>;
  };

  const rawBuffers: Uint8Array[] = (root.buffers ?? []).map((b) => {
    if (!b.uri || !b.uri.includes('base64,')) {
      throw new Error('GLTF_EXTERNAL_BUFFER_UNSUPPORTED: embed buffer as data URI');
    }
    return decodeBase64Bytes(b.uri.split('base64,')[1]);
  });

  const positions: number[] = [];
  const indices: number[] = [];
  const triObjIds: number[] = [];
  let objId = 0;
  let name = defaultName;

  for (const mesh of root.meshes ?? []) {
    if (mesh.name) name = mesh.name;
    for (const prim of mesh.primitives) {
      objId += 1;
      const posAccIdx = prim.attributes.POSITION;
      if (posAccIdx === undefined || !root.accessors || !root.bufferViews) continue;
      const posAcc = root.accessors[posAccIdx];
      const posView = root.bufferViews[posAcc.bufferView];
      const buf = rawBuffers[posView.buffer];
      const baseOff = (posView.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const vertexBase = positions.length / 3;

      for (let i = 0; i < posAcc.count; i += 1) {
        const o = baseOff + i * 12;
        positions.push(dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true));
      }

      if (prim.indices !== undefined) {
        const idxAcc = root.accessors[prim.indices];
        const idxView = root.bufferViews[idxAcc.bufferView];
        const ibuf = rawBuffers[idxView.buffer];
        const ioff = (idxView.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
        const idv = new DataView(ibuf.buffer, ibuf.byteOffset, ibuf.byteLength);
        const triCount = Math.floor(idxAcc.count / 3);
        for (let t = 0; t < triCount; t += 1) {
          for (let k = 0; k < 3; k += 1) {
            const n = t * 3 + k;
            const vIdx = idxAcc.componentType === 5125
              ? idv.getUint32(ioff + n * 4, true)
              : idxAcc.componentType === 5123
                ? idv.getUint16(ioff + n * 2, true)
                : idv.getUint8(ioff + n);
            indices.push(vertexBase + vIdx);
          }
          triObjIds.push(objId);
        }
      } else {
        const triCount = Math.floor(posAcc.count / 3);
        for (let t = 0; t < triCount; t += 1) {
          indices.push(vertexBase + t * 3, vertexBase + t * 3 + 1, vertexBase + t * 3 + 2);
          triObjIds.push(objId);
        }
      }
    }
  }

  return {
    name,
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    triangleObjectIds: new Uint32Array(triObjIds),
  };
}

/**
 * Parse a binary glTF 2.0 (`.glb`) or VRM (`.vrm` — glTF 2.0 GLB container) file
 * into a triangulated `Mesh3D` with zero third-party dependencies.
 */
export function parseGlbMesh(glbBytes: Uint8Array, defaultName = 'GLB/VRM Mesh'): Mesh3D {
  if (glbBytes.byteLength < 20) {
    throw new Error('GLB_INVALID_HEADER: file too small');
  }
  const dv = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== 0x46546c67) {
    throw new Error('GLB_INVALID_MAGIC: expected glTF binary header');
  }

  let jsonText = '';
  let binChunk: Uint8Array | null = null;
  let offset = 12;

  while (offset + 8 <= glbBytes.byteLength) {
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = Math.min(glbBytes.byteLength, start + chunkLen);
    if (chunkType === 0x4e4f534a) {
      // 'JSON'
      const slice = glbBytes.subarray(start, end);
      let s = '';
      for (let i = 0; i < slice.length; i++) s += String.fromCharCode(slice[i]);
      jsonText = s;
    } else if (chunkType === 0x004e4942) {
      // 'BIN\0'
      binChunk = glbBytes.subarray(start, end);
    }
    offset = start + chunkLen;
  }

  if (!jsonText || !binChunk) {
    throw new Error('GLB_MISSING_CHUNKS: both JSON and BIN chunks are required');
  }

  const root = JSON.parse(jsonText) as {
    bufferViews?: Array<{ buffer: number; byteOffset?: number; byteLength: number }>;
    accessors?: Array<{ bufferView: number; byteOffset?: number; componentType: number; count: number; type: string }>;
    meshes?: Array<{ name?: string; primitives: Array<{ attributes: { POSITION?: number }; indices?: number }> }>;
  };

  const positions: number[] = [];
  const indices: number[] = [];
  const triObjIds: number[] = [];
  let objId = 0;
  let name = defaultName;

  for (const mesh of root.meshes ?? []) {
    if (mesh.name) name = mesh.name;
    for (const prim of mesh.primitives) {
      objId += 1;
      const posAccIdx = prim.attributes.POSITION;
      if (posAccIdx === undefined || !root.accessors || !root.bufferViews) continue;
      const posAcc = root.accessors[posAccIdx];
      const posView = root.bufferViews[posAcc.bufferView];
      const baseOff = (posView.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
      const bdv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
      const vertexBase = positions.length / 3;

      for (let i = 0; i < posAcc.count; i += 1) {
        const o = baseOff + i * 12;
        positions.push(bdv.getFloat32(o, true), bdv.getFloat32(o + 4, true), bdv.getFloat32(o + 8, true));
      }

      if (prim.indices !== undefined) {
        const idxAcc = root.accessors[prim.indices];
        const idxView = root.bufferViews[idxAcc.bufferView];
        const ioff = (idxView.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
        const triCount = Math.floor(idxAcc.count / 3);
        for (let t = 0; t < triCount; t += 1) {
          for (let k = 0; k < 3; k += 1) {
            const n = t * 3 + k;
            const vIdx = idxAcc.componentType === 5125
              ? bdv.getUint32(ioff + n * 4, true)
              : idxAcc.componentType === 5123
                ? bdv.getUint16(ioff + n * 2, true)
                : bdv.getUint8(ioff + n);
            indices.push(vertexBase + vIdx);
          }
          triObjIds.push(objId);
        }
      } else {
        const triCount = Math.floor(posAcc.count / 3);
        for (let t = 0; t < triCount; t += 1) {
          indices.push(vertexBase + t * 3, vertexBase + t * 3 + 1, vertexBase + t * 3 + 2);
          triObjIds.push(objId);
        }
      }
    }
  }

  return {
    name,
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    triangleObjectIds: new Uint32Array(triObjIds),
  };
}

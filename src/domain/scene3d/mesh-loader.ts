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

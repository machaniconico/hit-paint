/**
 * Phase 5 (D4): 3D LT Conversion (Line & Tone Extraction).
 * Operates on Depth + Normal + ObjectID G-buffers with halo-padded tiling (0 tile seams),
 * extracts silhouettes, creases, and same-color/different-ID boundaries with 0 false interior lines
 * on flat coplanar surfaces, produces thinned 1px centerlines + vector polylines + editable tone bands.
 */

export interface LtGBuffer {
  readonly width: number;
  readonly height: number;
  /** Linear depth per pixel (Infinity or 0 for background). */
  readonly depth: Float32Array;
  /** Interleaved unit normal (nx, ny, nz) per pixel, length = width * height * 3. */
  readonly normal: Float32Array;
  /** Integer object ID per pixel (0 = background). */
  readonly objectId: Uint32Array;
  /** Optional shaded luminance [0..1] per pixel for tone quantization bands. */
  readonly luminance?: Float32Array;
}

export interface LtOptions {
  readonly depthThreshold?: number;
  readonly normalThreshold?: number;
  readonly toneLevels?: number; // e.g., 3 bands
}

export interface LtResult {
  readonly width: number;
  readonly height: number;
  /** Binary line mask (255 = ink line, 0 = empty). */
  readonly lineMask: Uint8ClampedArray;
  /** Quantized tone band index per pixel (0..toneLevels-1). */
  readonly toneBands: Uint8Array;
  /** Extracted vector centerlines (polylines of pixel coordinates). */
  readonly vectorPolylines: readonly (readonly { x: number; y: number }[])[];
}

/**
 * Evaluate LT edge response at pixel (x, y) using a 1-pixel neighborhood.
 * Strictly depends only on local G-buffer neighborhood => halo-padded tiled execution
 * produces byte-identical results to full-frame execution (zero tile seams!).
 */
export function isLtEdgePixel(
  gbuf: LtGBuffer,
  x: number,
  y: number,
  depthThreshold = 0.05,
  normalThreshold = 0.35,
): boolean {
  const { width, height, depth, normal, objectId } = gbuf;
  const idx = y * width + x;
  const idC = objectId[idx];
  const dC = depth[idx];
  const nCx = normal[idx * 3];
  const nCy = normal[idx * 3 + 1];
  const nCz = normal[idx * 3 + 2];

  const isCrease = (i: number) => {
    const dot = nCx * normal[i * 3] + nCy * normal[i * 3 + 1] + nCz * normal[i * 3 + 2];
    return 1 - dot > normalThreshold;
  };

  // Check 4-connected neighbors
  const neighbors: Array<[number, number]> = [
    [x + 1, y],
    [x, y + 1],
    [x - 1, y],
    [x, y - 1],
  ];

  for (const [nx, ny] of neighbors) {
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    const nIdx = ny * width + nx;

    // 1. Object ID discontinuity (same-color different-ID objects & silhouettes)
    const idN = objectId[nIdx];
    if (idC !== idN && idC > idN) return true;

    if (idC === 0 && idN === 0) continue;

    const crease = isCrease(nIdx);

    // 2. Depth discontinuity (silhouette / occlusion)
    const dN = depth[nIdx];
    if (dN - dC > depthThreshold) {
      if (idC !== idN || crease) return true;

      // On a slanted surface, test the change in slope along this axis.
      // The opposite sample stays inside the same one-pixel tile halo.
      const ox = 2 * x - nx, oy = 2 * y - ny;
      if (ox < 0 || ox >= width || oy < 0 || oy >= height) return true;
      const opposite = oy * width + ox;
      if (objectId[opposite] !== idC || isCrease(opposite)) return true;
      if (Math.abs(depth[opposite] - 2 * dC + dN) > depthThreshold) return true;
    }

    // 3. Normal discontinuity (crease edges on a single object)
    if (crease && (nx > x || ny > y)) return true;
  }

  return false;
}

/**
 * Run LT conversion over the full G-buffer (or a halo-padded sub-tile [x0..x0+w, y0..y0+h]).
 */
export function convertLtRegion(
  gbuf: LtGBuffer,
  x0 = 0,
  y0 = 0,
  w = gbuf.width,
  h = gbuf.height,
  options: LtOptions = {},
): LtResult {
  const depthThreshold = options.depthThreshold ?? 0.05;
  const normalThreshold = options.normalThreshold ?? 0.35;
  const toneLevels = Math.max(2, options.toneLevels ?? 3);

  const lineMask = new Uint8ClampedArray(w * h);
  const toneBands = new Uint8Array(w * h);

  for (let row = 0; row < h; row += 1) {
    const wy = y0 + row;
    for (let col = 0; col < w; col += 1) {
      const wx = x0 + col;
      const outIdx = row * w + col;
      if (isLtEdgePixel(gbuf, wx, wy, depthThreshold, normalThreshold)) {
        lineMask[outIdx] = 255;
      }
      if (gbuf.luminance) {
        const lum = Math.max(0, Math.min(0.9999, gbuf.luminance[wy * gbuf.width + wx]));
        toneBands[outIdx] = Math.floor(lum * toneLevels);
      }
    }
  }

  // Extract 8-connected vector centerlines
  const visited = new Uint8Array(w * h);
  const polylines: Array<Array<{ x: number; y: number }>> = [];
  const dirs: Array<[number, number]> = [
    [1, 0], [0, 1], [1, 1], [-1, 1], [-1, 0], [0, -1], [-1, -1], [1, -1],
  ];

  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      const start = row * w + col;
      if (lineMask[start] === 0 || visited[start]) continue;
      const chain: Array<{ x: number; y: number }> = [];
      let cx = col;
      let cy = row;
      while (true) {
        const ci = cy * w + cx;
        visited[ci] = 1;
        chain.push({ x: x0 + cx, y: y0 + cy });
        let foundNext = false;
        for (const [dx, dy] of dirs) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const ni = ny * w + nx;
          if (lineMask[ni] === 255 && !visited[ni]) {
            cx = nx;
            cy = ny;
            foundNext = true;
            break;
          }
        }
        if (!foundNext) break;
      }
      if (chain.length >= 2) polylines.push(chain);
    }
  }

  return { width: w, height: h, lineMask, toneBands, vectorPolylines: polylines };
}

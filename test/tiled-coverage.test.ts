import { describe, expect, it } from 'vitest';
import { TiledCoverageBuffer } from '../src/engine/tiled-coverage';

describe('TiledCoverageBuffer', () => {
  it('keeps blank buffers and untouched planes unallocated', () => {
    const buffer = new TiledCoverageBuffer(4096, 3072, 5);

    expect(buffer.width).toBe(4096);
    expect(buffer.height).toBe(3072);
    expect(buffer.length).toBe(4096 * 3072);
    expect(buffer.get(0)).toBe(0);
    expect(buffer.get(buffer.length - 1, 4)).toBe(0);
    expect(buffer.retainedBytes()).toBe(0);
    expect(buffer.isDense(0)).toBe(false);

    buffer.set(123456, 0);
    buffer.set(buffer.length - 1, 0, 4);
    expect(buffer.retainedBytes()).toBe(0);

    const index = 65 * buffer.width + 65;
    buffer.set(index, 0.75, 2);
    expect(buffer.get(index, 2)).toBe(Math.fround(0.75));
    expect(buffer.retainedBytes(0)).toBe(0);
    expect(buffer.retainedBytes(1)).toBe(0);
    expect(buffer.retainedBytes(2)).toBe(64 * 64 * 4);
    expect(buffer.retainedBytes(3)).toBe(0);
    expect(buffer.retainedBytes(4)).toBe(0);
  });

  it('clips edge tiles on a narrow canvas to one dense buffer', () => {
    const width = 1;
    const height = 4096;
    const buffer = new TiledCoverageBuffer(width, height, 1);

    for (let y = 0; y < height; y += 64) {
      buffer.set(y, 0.25);
      expect(buffer.get(y)).toBe(Math.fround(0.25));
    }

    expect(buffer.isDense(0)).toBe(false);
    expect(buffer.retainedBytes()).toBe(width * height * 4);
  });

  it('clips width and height on edge tiles together', () => {
    const width = 65;
    const height = 65;
    const buffer = new TiledCoverageBuffer(width, height, 1);
    const indices = [0, 64, 64 * width, 64 * width + 64];

    for (let k = 0; k < indices.length; k += 1) {
      buffer.set(indices[k], 0.1 + k * 0.2);
    }

    for (let k = 0; k < indices.length; k += 1) {
      expect(buffer.get(indices[k])).toBe(Math.fround(0.1 + k * 0.2));
    }
    expect(buffer.get(1)).toBe(0);
    expect(buffer.isDense(0)).toBe(false);
    expect(buffer.retainedBytes()).toBe(width * height * 4);
  });

  it('matches Float32Array writes at tile boundaries and partial edges', () => {
    const width = 130;
    const height = 70;
    const buffer = new TiledCoverageBuffer(width, height);
    const reference = new Float32Array(width * height);
    const coords = [
      [0, 0], [63, 0], [64, 0], [127, 0], [128, 0], [129, 0],
      [0, 63], [63, 63], [64, 63], [129, 63],
      [0, 64], [63, 64], [64, 64], [129, 64],
      [0, 69], [63, 69], [64, 69], [129, 69],
    ];

    for (let k = 0; k < coords.length; k += 1) {
      const [x, y] = coords[k];
      const index = y * width + x;
      const value = Math.sin((x + 1) * (y + 3)) * 3.25 + k / 7 - 1.5;
      buffer.set(index, value);
      reference[index] = value;
      expect(buffer.get(index)).toBe(reference[index]);
    }

    expect(buffer.get(1)).toBe(0);
    expect(buffer.get(buffer.length - 2)).toBe(0);
    expect(buffer.isDense(0)).toBe(false);
  });

  it('keeps a short 4096x3072 five-plane stroke below 2 MiB', () => {
    const width = 4096;
    const height = 3072;
    const buffer = new TiledCoverageBuffer(width, height, 5);

    for (let step = 0; step <= 200; step += 2) {
      const cx = 100 + step;
      const cy = 100 + step;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const index = (cy + dy) * width + (cx + dx);
          for (let plane = 0; plane < 5; plane += 1) {
            buffer.set(index, (plane + 1) / 8 + step / 1000, plane);
          }
        }
      }
    }

    for (let plane = 0; plane < 5; plane += 1) {
      expect(buffer.isDense(plane)).toBe(false);
    }
    expect(buffer.retainedBytes()).toBeLessThan(2 * 1024 * 1024);
    expect(buffer.get(100 * width + 100, 3)).toBe(Math.fround(0.5));
  });

  it('keeps a short centered five-plane stroke sparse on a square 4K canvas', () => {
    const width = 4096;
    const height = 4096;
    const buffer = new TiledCoverageBuffer(width, height, 5);

    for (let step = 0; step <= 200; step += 2) {
      const cx = 1948 + step;
      const cy = 1948 + step;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const index = (cy + dy) * width + (cx + dx);
          for (let plane = 0; plane < 5; plane += 1) {
            buffer.set(index, (plane + 1) / 10 + step / 1000, plane);
          }
        }
      }
    }

    for (let plane = 0; plane < 5; plane += 1) {
      expect(buffer.isDense(plane)).toBe(false);
    }
    expect(buffer.retainedBytes()).toBeLessThan(2 * 1024 * 1024);
    expect(buffer.get(1948 * width + 1948, 3)).toBe(Math.fround(0.4));
  });

  it('densifies interior full tiles with the global row stride', () => {
    const width = 137;
    const height = 109;
    const buffer = new TiledCoverageBuffer(width, height, 5);
    const references = Array.from({ length: 5 }, () => new Float32Array(width * height));

    for (let plane = 0; plane < 5; plane += 1) {
      const reference = references[plane];
      for (let index = 0; index < buffer.length; index += 1) {
        if (index % 5 === 0) continue;
        const x = index % width;
        const y = (index / width) | 0;
        const value = 0.02 + ((x * 7 + y * 11 + plane * 13) % 211) / 300 + plane / 20;
        buffer.set(index, value, plane);
        reference[index] = value;
      }
    }

    for (let plane = 0; plane < 5; plane += 1) {
      expect(buffer.isDense(plane)).toBe(true);
      for (let index = 0; index < buffer.length; index += 1) {
        expect(buffer.get(index, plane)).toBe(references[plane][index]);
      }
    }
    expect(buffer.get(1 * width, 0)).toBe(references[0][1 * width]);
    expect(buffer.get(1 * width, 0)).toBeGreaterThan(0);
  });

  it('switches to dense storage without changing values or blank pixels', () => {
    const width = 96;
    const height = 96;
    const buffer = new TiledCoverageBuffer(width, height);
    const reference = new Float32Array(width * height);

    for (let index = 0; index < buffer.length; index += 1) {
      if (index % 5 === 0) continue;
      const value = Math.sin(index * 0.37) * 7.25 + (index % 13) / 3;
      buffer.set(index, value);
      reference[index] = value;
    }

    expect(buffer.isDense(0)).toBe(true);
    expect(buffer.retainedBytes()).toBe(width * height * 4);
    for (let index = 0; index < buffer.length; index += 1) {
      expect(buffer.get(index)).toBe(reference[index]);
    }

    const edgeIndices = [width - 1, width * height - width, width * height - 1];
    for (let k = 0; k < edgeIndices.length; k += 1) {
      const value = 0.125 + k * 0.5;
      buffer.set(edgeIndices[k], value);
      reference[edgeIndices[k]] = value;
      expect(buffer.get(edgeIndices[k])).toBe(reference[edgeIndices[k]]);
    }
  });
});

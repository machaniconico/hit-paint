import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CALIBRATED_RGB_PROFILES,
  convertColorWithIcc,
  parseIccProfile,
  softProofRGBA,
  softProofWithIccBuffer,
} from '../../src/color/icc-profile';
import { renderMeshToGBuffer } from '../../src/domain/scene3d/software-mesh-rasterizer';
import {
  MAX_SCENE3D_FACES,
  buildOrbitMvp,
  createSharedScene3DRenderer,
} from '../../src/platform/browser/scene3d-renderer';
import {
  DEFAULT_JAPANESE_MANGA_FONTS,
  listAvailableJapaneseFonts,
} from '../../src/platform/browser/font-catalog';
import { listNativeSystemFonts } from '../../src/platform/browser/tauri-bridge';

function buildMinimalIccV2(description: string): Uint8Array {
  const descPayloadLen = 12 + description.length + 1;
  const descOffset = 144;
  const totalSize = descOffset + descPayloadLen;
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);

  view.setUint32(0, totalSize, false);
  buf[8] = 2; // major v2
  buf[9] = 0x40; // minor 4
  const writeAscii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) buf[off + i] = s.charCodeAt(i);
  };
  writeAscii(12, 'mntr');
  writeAscii(16, 'RGB ');
  writeAscii(20, 'XYZ ');
  writeAscii(36, 'acsp');
  view.setUint32(64, 1, false); // relative-colorimetric
  view.setUint32(128, 1, false); // 1 tag
  writeAscii(132, 'desc');
  view.setUint32(136, descOffset, false);
  view.setUint32(140, descPayloadLen, false);

  writeAscii(descOffset, 'desc');
  view.setUint32(descOffset + 8, description.length + 1, false);
  writeAscii(descOffset + 12, description);
  return buf;
}

describe('Phase D: ICC Color Management, GPU 3D Renderer & Tauri Native Fonts', () => {
  it('parses binary ICC v2 header, rendering intent, and desc tag', () => {
    const raw = buildMinimalIccV2('Japan Color 2001 Coated');
    const parsed = parseIccProfile(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.versionMajor).toBe(2);
    expect(parsed!.versionMinor).toBe(4);
    expect(parsed!.deviceClass).toBe('mntr');
    expect(parsed!.colorSpace).toBe('RGB');
    expect(parsed!.pcs).toBe('XYZ');
    expect(parsed!.renderingIntent).toBe('relative-colorimetric');
    expect(parsed!.description).toBe('Japan Color 2001 Coated');
    expect(parseIccProfile(new Uint8Array(10))).toBeNull();
  });

  it('converts colors accurately across sRGB, Display P3, Adobe RGB & Japan Color CMYK', () => {
    const pureRed = { r: 255, g: 0, b: 0, a: 255 };
    const inP3 = convertColorWithIcc(pureRed, 'srgb', 'display-p3');
    // sRGB red inside wider Display P3 gamut has slightly lower R and small G component
    expect(inP3.r).toBeLessThan(255);
    expect(inP3.r).toBeGreaterThan(220);
    expect(inP3.a).toBe(255);

    // Roundtrip P3 -> sRGB stays close to original
    const back = convertColorWithIcc(inP3, 'display-p3', 'srgb');
    expect(Math.abs(back.r - 255)).toBeLessThanOrEqual(3);

    // Soft-proofing buffer to Japan Color 2001 Coated preserves alpha and compresses neon gamut
    const buf = new Uint8ClampedArray([0, 255, 255, 200]);
    const proofed = softProofWithIccBuffer(buf, 'japan-color-2001-coated', 'perceptual');
    expect(proofed[3]).toBe(200);
    expect(proofed[1]).toBeLessThan(255);
  });

  it('maintains strict <= 1 3D WebGL2 context and survives context loss', () => {
    const r = createSharedScene3DRenderer();
    expect(r.createdContextCount).toBeLessThanOrEqual(1);
    r.simulateContextLoss();
    expect(r.isContextLost).toBe(true);
    expect(r.renderScene({}, 64, 64)).toBeNull();
    r.restoreContext();
    expect(r.isContextLost).toBe(false);
    r.dispose();
  });

  it('returns null for listNativeSystemFonts in browser without Tauri internals', async () => {
    expect(await listNativeSystemFonts()).toBeNull();
  });
});

// ───────────────────────── バッチ3 回帰テスト ─────────────────────────

interface TagSpec {
  sig: string;
  data: Uint8Array;
  /** 不正タグ検証用の上書き */
  offset?: number;
  size?: number;
}

function ascii(s: string): number[] {
  return Array.from(s, (c) => c.charCodeAt(0));
}
function u32(n: number): number[] {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function descTag(text: string, declaredCount?: number): Uint8Array {
  return Uint8Array.from([
    ...ascii('desc'), 0, 0, 0, 0,
    ...u32(declaredCount ?? text.length + 1),
    ...ascii(text), 0,
  ]);
}

function mlucTag(
  records: ReadonlyArray<{ text: string; lenOverride?: number; offOverride?: number }>,
  countOverride?: number,
): Uint8Array {
  const head = 16 + records.length * 12;
  const strings: number[] = [];
  const recs: number[] = [];
  for (const r of records) {
    const off = head + strings.length;
    const utf16: number[] = [];
    for (const ch of r.text) {
      const cp = ch.charCodeAt(0);
      utf16.push((cp >> 8) & 255, cp & 255);
    }
    recs.push(...ascii('en'), ...ascii('US'), ...u32(r.lenOverride ?? utf16.length), ...u32(r.offOverride ?? off));
    strings.push(...utf16);
  }
  return Uint8Array.from([
    ...ascii('mluc'), 0, 0, 0, 0,
    ...u32(countOverride ?? records.length), ...u32(12),
    ...recs, ...strings,
  ]);
}

function buildIcc(
  tags: TagSpec[],
  opts: { intent?: number; declaredSize?: number; trailing?: number; tagCount?: number } = {},
): Uint8Array {
  const tableEnd = 132 + tags.length * 12;
  let cursor = tableEnd;
  const placed = tags.map((t) => {
    const offset = cursor;
    cursor += Math.ceil(t.data.length / 4) * 4;
    return { ...t, placedOffset: offset };
  });
  const total = cursor;
  const buf = new Uint8Array(total + (opts.trailing ?? 0));
  const view = new DataView(buf.buffer);
  view.setUint32(0, opts.declaredSize ?? total, false);
  buf[8] = 4;
  buf[9] = 0x20;
  buf.set(ascii('mntr'), 12);
  buf.set(ascii('RGB '), 16);
  buf.set(ascii('XYZ '), 20);
  buf.set(ascii('acsp'), 36);
  view.setUint32(64, opts.intent ?? 0, false);
  view.setUint32(128, opts.tagCount ?? tags.length, false);
  placed.forEach((t, i) => {
    const base = 132 + i * 12;
    buf.set(ascii(t.sig), base);
    view.setUint32(base + 4, t.offset ?? t.placedOffset, false);
    view.setUint32(base + 8, t.size ?? t.data.length, false);
    buf.set(t.data, t.placedOffset);
  });
  return buf;
}

describe('Batch3: ICC parser boundary validation', () => {
  it('accepts a well-formed profile and honours every rendering intent 0..3', () => {
    for (let i = 0; i < 4; i += 1) {
      const p = parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('Test') }], { intent: i }));
      expect(p).not.toBeNull();
      expect(p!.renderingIntent).toBe(['perceptual', 'relative-colorimetric', 'saturation', 'absolute-colorimetric'][i]);
    }
  });

  it('rejects out-of-range rendering intent instead of masking with & 3', () => {
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { intent: 4 }))).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { intent: 5 }))).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { intent: 0xffffffff }))).toBeNull();
  });

  it('validates declared profileSize against header size and the actual buffer length', () => {
    const ok = buildIcc([{ sig: 'desc', data: descTag('x') }]);
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { declaredSize: 64 }))).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { declaredSize: ok.length + 1 }))).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { declaredSize: 0 }))).toBeNull();
  });

  it('uses the declared size (not the buffer length) as the real boundary', () => {
    // タグが宣言サイズの外(末尾の余剰バイト領域)を指す → 不正
    const base = buildIcc([{ sig: 'desc', data: descTag('x') }], { trailing: 64 });
    const declared = new DataView(base.buffer).getUint32(0, false);
    expect(parseIccProfile(base)).not.toBeNull();
    const view = new DataView(base.buffer);
    view.setUint32(132 + 4, declared, false); // offset = 宣言サイズ末尾
    view.setUint32(132 + 8, 16, false);
    expect(parseIccProfile(base)).toBeNull();
  });

  it('does not silently truncate a tag table that exceeds the declared size', () => {
    const tagsClaimed = buildIcc([{ sig: 'desc', data: descTag('x') }], { tagCount: 50 });
    expect(parseIccProfile(tagsClaimed)).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: descTag('x') }], { tagCount: 0xffffffff }))).toBeNull();
  });

  it('rejects tags whose offset + size escape the declared size or overlap the tag table', () => {
    const d = descTag('x');
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: d, size: d.length + 100 }]))).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: d, offset: 0xfffffff0, size: 0x20 }]))).toBeNull();
    expect(parseIccProfile(buildIcc([{ sig: 'desc', data: d, offset: 100 }]))).toBeNull();
  });

  it('keeps ASCII desc reads inside the tag (never reads into the next tag)', () => {
    const raw = buildIcc([
      { sig: 'desc', data: descTag('Hello', 500), size: 12 + 6 },
      { sig: 'cprt', data: Uint8Array.from(ascii('SECRETSECRETSECRET')) },
    ]);
    const p = parseIccProfile(raw);
    expect(p).not.toBeNull();
    expect(p!.description).toBe('Hello');
    expect(p!.description).not.toContain('SECRET');
  });

  it('decodes ICC v4 mluc (UTF-16BE) descriptions', () => {
    const p = parseIccProfile(buildIcc([{ sig: 'desc', data: mlucTag([{ text: '日本語プロファイル' }]) }]));
    expect(p).not.toBeNull();
    expect(p!.description).toBe('日本語プロファイル');
  });

  it('validates mluc record count / length / offset instead of over-reading', () => {
    const cases: Uint8Array[] = [
      mlucTag([{ text: 'abc' }], 1000), // 件数が実データより多い
      mlucTag([{ text: 'abc', lenOverride: 4000 }]), // 長さがタグ外
      mlucTag([{ text: 'abc', offOverride: 4000 }]), // オフセットがタグ外
      mlucTag([{ text: 'abc', lenOverride: 5 }]), // UTF-16 の奇数長
    ];
    for (const data of cases) {
      const p = parseIccProfile(buildIcc([{ sig: 'desc', data }]));
      expect(p).not.toBeNull(); // プロファイル自体は有効
      expect(p!.description).toBeUndefined(); // 壊れた記述は採用しない
    }
  });
});

describe('Batch3: ICC transfer curves and soft-proof round trip', () => {
  const srgbToLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

  it('uses the IEC 61966-2-1 piecewise curve for sRGB / Display P3 and the 563/256 gamma for Adobe RGB', () => {
    expect(CALIBRATED_RGB_PROFILES.srgb.trc).toBe('srgb-piecewise');
    expect(CALIBRATED_RGB_PROFILES['display-p3'].trc).toBe('srgb-piecewise');
    expect(CALIBRATED_RGB_PROFILES['adobe-rgb'].trc).toBe('gamma');
    expect(CALIBRATED_RGB_PROFILES['adobe-rgb'].gamma).toBe(563 / 256);
    expect(CALIBRATED_RGB_PROFILES['adobe-rgb'].gamma).toBe(2.19921875);

    // sRGB → Adobe RGB のグレー: 暗部(線形区間)と中間部の双方が独立計算値に一致
    for (const v of [4, 10, 40, 128, 220]) {
      const expected = Math.round(255 * Math.pow(srgbToLinear(v / 255), 256 / 563));
      const out = convertColorWithIcc({ r: v, g: v, b: v, a: 255 }, 'srgb', 'adobe-rgb');
      expect(Math.abs(out.g - expected)).toBeLessThanOrEqual(1);
    }
    // sRGB ↔ Display P3 のグレーは同一 TRC なので不変
    for (const v of [3, 20, 128, 250]) {
      const out = convertColorWithIcc({ r: v, g: v, b: v, a: 255 }, 'srgb', 'display-p3');
      expect(Math.abs(out.r - v)).toBeLessThanOrEqual(1);
      expect(Math.abs(out.g - v)).toBeLessThanOrEqual(1);
      expect(Math.abs(out.b - v)).toBeLessThanOrEqual(1);
    }
  });

  it('soft-proofing an sRGB colour against P3 / Adobe RGB targets is identity on the sRGB display', () => {
    const samples = [
      { r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 255 },
      { r: 255, g: 255, b: 255 }, { r: 0, g: 0, b: 0 }, { r: 12, g: 200, b: 90 }, { r: 200, g: 50, b: 130 },
    ];
    for (const target of ['display-p3', 'adobe-rgb', 'srgb'] as const) {
      for (const c of samples) {
        const out = softProofRGBA({ ...c, a: 200 }, target);
        expect(Math.abs(out.r - c.r)).toBeLessThanOrEqual(1);
        expect(Math.abs(out.g - c.g)).toBeLessThanOrEqual(1);
        expect(Math.abs(out.b - c.b)).toBeLessThanOrEqual(1);
        expect(out.a).toBe(200);
      }
      const buf = new Uint8ClampedArray([255, 0, 0, 255, 10, 20, 30, 0]);
      const proofed = softProofWithIccBuffer(buf, target, 'relative-colorimetric');
      expect(Math.abs(proofed[0] - 255)).toBeLessThanOrEqual(1);
      expect(proofed[1]).toBeLessThanOrEqual(1);
      expect(proofed[2]).toBeLessThanOrEqual(1);
      expect(proofed[3]).toBe(255);
      expect(Array.from(proofed.slice(4))).toEqual([0, 0, 0, 0]); // α=0 は不変(0 のまま)
    }
  });

  it('clips out-of-gamut colours (P3 green → sRGB) into [0,255]', () => {
    const out = convertColorWithIcc({ r: 0, g: 255, b: 0, a: 255 }, 'display-p3', 'srgb');
    expect(out.r).toBe(0);
    expect(out.g).toBe(255);
    expect(out.b).toBeGreaterThanOrEqual(0);
    expect(out.b).toBeLessThanOrEqual(255);
  });
});

// ── WebGL2 フェイク(リソース台帳つき) ──
interface FakeGlOptions {
  failFsCompile?: boolean;
  failLink?: boolean;
  nullBufferAt?: number; // 何個目の createBuffer で null を返すか(1 始まり)
}

function makeFakeGl(opts: FakeGlOptions = {}) {
  const live = { shaders: new Set<number>(), programs: new Set<number>(), buffers: new Set<number>() };
  const stats = { created: { shaders: 0, programs: 0, buffers: 0 }, draws: [] as number[], bufferData: [] as Float32Array[], mvp: null as Float32Array | null };
  let nextId = 1;
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x0100, DEPTH_TEST: 5,
    ARRAY_BUFFER: 6, DYNAMIC_DRAW: 7, FLOAT: 8, TRIANGLES: 9,
    isContextLost: () => false,
    viewport: vi.fn(), clearColor: vi.fn(), clear: vi.fn(), enable: vi.fn(), useProgram: vi.fn(),
    createShader: (type: number) => {
      const id = nextId++;
      live.shaders.add(id);
      stats.created.shaders += 1;
      return { id, type };
    },
    shaderSource: vi.fn(), compileShader: vi.fn(),
    getShaderParameter: (sh: { type: number }) => !(opts.failFsCompile && sh.type === 2),
    getShaderInfoLog: () => 'fake compile error',
    deleteShader: (sh: { id: number }) => { live.shaders.delete(sh.id); },
    createProgram: () => {
      const id = nextId++;
      live.programs.add(id);
      stats.created.programs += 1;
      return { id };
    },
    attachShader: vi.fn(), linkProgram: vi.fn(),
    getProgramParameter: () => !opts.failLink,
    deleteProgram: (p: { id: number }) => { live.programs.delete(p.id); },
    createBuffer: () => {
      stats.created.buffers += 1;
      if (opts.nullBufferAt === stats.created.buffers) return null;
      const id = nextId++;
      live.buffers.add(id);
      return { id };
    },
    deleteBuffer: (b: { id: number }) => { live.buffers.delete(b.id); },
    bindBuffer: vi.fn(),
    bufferData: (_t: number, data: Float32Array) => { stats.bufferData.push(data); },
    getUniformLocation: (_p: unknown, name: string) => name,
    uniformMatrix4fv: (_l: unknown, _t: boolean, m: Float32Array) => { stats.mvp = m; },
    uniformMatrix3fv: vi.fn(),
    getAttribLocation: () => 0, enableVertexAttribArray: vi.fn(), vertexAttribPointer: vi.fn(),
    drawArrays: (_m: number, _f: number, count: number) => { stats.draws.push(count); },
  };
  return { gl, live, stats };
}

function withFakeGl<T>(opts: FakeGlOptions, fn: (ctx: ReturnType<typeof makeFakeGl>) => T): T {
  const fake = makeFakeGl(opts);
  const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((kind: string) =>
    kind === 'webgl2' ? (fake.gl as unknown as WebGL2RenderingContext) : null) as HTMLCanvasElement['getContext']);
  try {
    return fn(fake);
  } finally {
    spy.mockRestore();
  }
}

const TRI_POSITIONS = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1];

describe('Batch3: scene3d renderer mesh input formats and validation', () => {
  it('accepts the legacy vertices/faces format', () => {
    withFakeGl({}, ({ stats }) => {
      const r = createSharedScene3DRenderer();
      const out = r.renderScene({
        vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
        faces: [[0, 1, 2]],
      }, 64, 64);
      expect(out).not.toBeNull();
      expect(stats.draws).toEqual([3]);
      expect(stats.bufferData.every((b) => b.length === 9)).toBe(true);
      r.dispose();
    });
  });

  it('accepts Mesh3D flat positions + Uint32Array / Uint16Array / number[] indices', () => {
    const idxVariants: ArrayLike<number>[] = [
      Uint32Array.from([0, 1, 2, 3, 4, 5]),
      Uint16Array.from([0, 1, 2, 3, 4, 5]),
      [0, 1, 2, 3, 4, 5],
    ];
    for (const indices of idxVariants) {
      for (const positions of [Float32Array.from(TRI_POSITIONS), TRI_POSITIONS]) {
        withFakeGl({}, ({ stats }) => {
          const r = createSharedScene3DRenderer();
          expect(r.renderScene({ positions, indices }, 64, 64)).not.toBeNull();
          expect(stats.draws).toEqual([6]);
          expect(stats.bufferData.map((b) => b.length)).toEqual([18, 18]);
          // 頂点バッファは (面順に展開された) 元座標そのもの
          expect(Array.from(stats.bufferData[0].slice(0, 9))).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
          r.dispose();
        });
      }
    }
  });

  it('returns null (no throw, no GL allocation) for malformed or hostile meshes', () => {
    const bad: Array<Record<string, unknown>> = [
      { positions: Float32Array.from([0, 0, Number.NaN, 1, 0, 0, 0, 1, 0]), indices: [0, 1, 2] },
      { positions: Float32Array.from([0, 0, Infinity, 1, 0, 0, 0, 1, 0]), indices: [0, 1, 2] },
      { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: [0, 1, 3] }, // 範囲外
      { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: [0, 1, -1] }, // 負
      { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: [0, 1, 0.5] }, // 非整数
      { positions: Float32Array.from([0, 0, 0, 1]), indices: [0, 0, 0] }, // 3 の倍数でない
      { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: [0, 1] }, // 3 の倍数でない
      { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)) }, // indices 欠落
      { indices: [0, 1, 2] }, // positions 欠落
      { positions: 'oops', indices: [0, 1, 2] },
      { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: new Uint32Array((MAX_SCENE3D_FACES + 1) * 3) }, // 面数上限
      { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, Number.NaN]], faces: [[0, 1, 2]] },
      { vertices: [[0, 0, 0], [1, 0]], faces: [[0, 1, 1]] }, // 頂点が不完全
      { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [[0, 1, 9]] },
      { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [[0, 1]] },
      { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [null] },
      { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]] }, // faces 欠落
      { vertices: 'x', faces: 'y' },
    ];
    for (const scene of bad) {
      withFakeGl({}, ({ stats }) => {
        const r = createSharedScene3DRenderer();
        expect(() => r.renderScene(scene, 64, 64)).not.toThrow();
        expect(r.renderScene(scene, 64, 64)).toBeNull();
        expect(stats.created.buffers).toBe(0);
        expect(stats.draws).toEqual([]);
        r.dispose();
      });
    }
    // 不正なキャンバスサイズも安全に null
    withFakeGl({}, () => {
      const r = createSharedScene3DRenderer();
      expect(r.renderScene({}, 0, 64)).toBeNull();
      expect(r.renderScene({}, Number.NaN, 64)).toBeNull();
      expect(r.renderScene({}, 1e9, 64)).toBeNull();
      r.dispose();
    });
  });

  it('still renders a clean canvas for scenes with no mesh (e.g. mannequin JSON)', () => {
    withFakeGl({}, ({ stats }) => {
      const r = createSharedScene3DRenderer();
      expect(r.renderScene({ bones: [] }, 32, 32)).not.toBeNull();
      expect(stats.draws).toEqual([]);
      r.dispose();
    });
  });
});

describe('Batch3: scene3d renderer WebGL resource lifecycle', () => {
  const MESH = { positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: [0, 1, 2] };

  it('releases shaders / program / buffers when fragment shader compilation fails', () => {
    withFakeGl({ failFsCompile: true }, ({ live, stats }) => {
      const r = createSharedScene3DRenderer();
      expect(() => r.renderScene(MESH, 32, 32)).not.toThrow();
      expect(stats.created.shaders).toBe(2);
      expect(live.shaders.size).toBe(0);
      expect(live.programs.size).toBe(0);
      expect(live.buffers.size).toBe(0);
      expect(stats.draws).toEqual([]);
      r.dispose();
    });
  });

  it('releases everything when program linking fails', () => {
    withFakeGl({ failLink: true }, ({ live, stats }) => {
      const r = createSharedScene3DRenderer();
      r.renderScene(MESH, 32, 32);
      expect(stats.created.programs).toBe(1);
      expect(live.shaders.size).toBe(0);
      expect(live.programs.size).toBe(0);
      expect(live.buffers.size).toBe(0);
      r.dispose();
    });
  });

  it('releases the first buffer + program + shaders when the second buffer allocation fails, and does not cache a half-built state', () => {
    withFakeGl({ nullBufferAt: 2 }, ({ live, stats }) => {
      const r = createSharedScene3DRenderer();
      r.renderScene(MESH, 32, 32);
      expect(stats.created.buffers).toBe(2);
      expect(live.shaders.size).toBe(0);
      expect(live.programs.size).toBe(0);
      expect(live.buffers.size).toBe(0);
      expect(stats.draws).toEqual([]);

      // 次の描画で(今度は成功する)再試行され、半端なキャッシュに引きずられない
      r.renderScene(MESH, 32, 32);
      expect(stats.draws).toEqual([3]);
      expect(live.programs.size).toBe(1);
      expect(live.buffers.size).toBe(2);
      expect(live.shaders.size).toBe(0);

      // 成功後はキャッシュ再利用(再確保しない)
      r.renderScene(MESH, 32, 32);
      expect(stats.created.programs).toBe(2);
      expect(live.programs.size).toBe(1);

      r.dispose();
      expect(live.programs.size).toBe(0);
      expect(live.buffers.size).toBe(0);
    });
  });
});

describe('Batch3: scene3d GPU camera matches the software rasterizer', () => {
  function projectWithMvp(mvp: Float32Array, p: [number, number, number], w: number, h: number) {
    const x = mvp[0] * p[0] + mvp[4] * p[1] + mvp[8] * p[2] + mvp[12];
    const y = mvp[1] * p[0] + mvp[5] * p[1] + mvp[9] * p[2] + mvp[13];
    const wClip = mvp[3] * p[0] + mvp[7] * p[1] + mvp[11] * p[2] + mvp[15];
    return { px: ((x / wClip) * 0.5 + 0.5) * w, py: (1 - ((y / wClip) * 0.5 + 0.5)) * h };
  }

  function softwareCentroid(positions: Float32Array, yawDeg: number, pitchDeg: number, dist: number, w: number, h: number) {
    const mesh = {
      name: 't',
      positions,
      indices: Uint32Array.from([0, 1, 2]),
      triangleObjectIds: Uint32Array.from([1]),
    };
    const { gbuffer } = renderMeshToGBuffer(mesh, w, h, { yawDeg, pitchDeg, distanceM: dist, fovYDeg: 45 });
    let sx = 0, sy = 0, n = 0;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (gbuffer.objectId[y * w + x] !== 0) { sx += x + 0.5; sy += y + 0.5; n += 1; }
      }
    }
    return { n, px: sx / n, py: sy / n };
  }

  it('projects the same mesh point to the same screen position (yaw / pitch signs and FOV)', () => {
    const w = 320, h = 200, dist = 3.2;
    const positions = Float32Array.from([0.5, 0.3, 0.2, 0.62, 0.3, 0.2, 0.5, 0.42, 0.2]);
    const centroid: [number, number, number] = [
      (positions[0] + positions[3] + positions[6]) / 3,
      (positions[1] + positions[4] + positions[7]) / 3,
      (positions[2] + positions[5] + positions[8]) / 3,
    ];
    const results: Array<{ px: number; py: number }> = [];
    for (const [yaw, pitch] of [[30, 20], [-30, 20], [30, -20], [-45, 35], [0, 0]]) {
      const { mvp } = buildOrbitMvp(w / h, (yaw * Math.PI) / 180, (pitch * Math.PI) / 180, dist, (45 * Math.PI) / 180);
      const gpu = projectWithMvp(mvp, centroid, w, h);
      const sw = softwareCentroid(positions, yaw, pitch, dist, w, h);
      expect(sw.n).toBeGreaterThan(10);
      expect(Math.abs(gpu.px - sw.px)).toBeLessThan(2);
      expect(Math.abs(gpu.py - sw.py)).toBeLessThan(2);
      results.push(gpu);
    }
    // 符号が効いていること(yaw ±30 / pitch ±20 で画面位置が実際に変わる)
    expect(Math.abs(results[0].px - results[1].px)).toBeGreaterThan(5);
    expect(Math.abs(results[0].py - results[2].py)).toBeGreaterThan(5);
  });

  it('feeds the shared 45° default FOV and payload yaw/pitch to the uniform', () => {
    withFakeGl({}, ({ stats }) => {
      const r = createSharedScene3DRenderer();
      r.renderScene({ positions: Float32Array.from(TRI_POSITIONS.slice(0, 9)), indices: [0, 1, 2], yawDeg: 30, pitchDeg: 20, dist: 3.2 }, 320, 200);
      const expected = buildOrbitMvp(320 / 200, (30 * Math.PI) / 180, (20 * Math.PI) / 180, 3.2, (45 * Math.PI) / 180).mvp;
      expect(stats.mvp).not.toBeNull();
      expect(Array.from(stats.mvp!)).toEqual(Array.from(expected));
      r.dispose();
    });
  });
});

describe('Batch3: font catalog bridges Tauri native fonts (lazy module)', () => {
  type TauriWin = { __TAURI_INTERNALS__?: { invoke: (cmd: string) => Promise<unknown> } };
  afterEach(() => {
    delete (window as unknown as TauriWin).__TAURI_INTERNALS__;
  });

  it('prefers a non-empty native list from list_system_fonts_cmd', async () => {
    const invoke = vi.fn(async (_cmd: string) => ['Zen Kaku Gothic', 'Noto Sans JP', 'Zen Kaku Gothic', '']);
    (window as unknown as TauriWin).__TAURI_INTERNALS__ = { invoke };
    const list = await listAvailableJapaneseFonts();
    expect(invoke).toHaveBeenCalledWith('list_system_fonts_cmd');
    expect(list).toEqual(['Zen Kaku Gothic', 'Noto Sans JP']);
  });

  it('falls back to the curated list on empty / null / failing / malformed native results', async () => {
    for (const result of [[], null, 'nope']) {
      (window as unknown as TauriWin).__TAURI_INTERNALS__ = { invoke: async () => result };
      expect(await listAvailableJapaneseFonts()).toEqual([...DEFAULT_JAPANESE_MANGA_FONTS]);
    }
    (window as unknown as TauriWin).__TAURI_INTERNALS__ = {
      invoke: async () => { throw new Error('ipc down'); },
    };
    expect(await listAvailableJapaneseFonts()).toEqual([...DEFAULT_JAPANESE_MANGA_FONTS]);
  });

  it('uses the browser fallback when not running under Tauri', async () => {
    expect(await listAvailableJapaneseFonts()).toEqual([...DEFAULT_JAPANESE_MANGA_FONTS]);
  });

  it('stays out of the initial bundle: only dynamically imported', () => {
    const dock = readFileSync(resolve(process.cwd(), 'src/ui/palettes/ExStudioDock.tsx'), 'utf8');
    expect(dock).toMatch(/await import\(['"][^'"]*platform\/browser\/font-catalog['"]\)/);
    expect(dock).not.toMatch(/^import[^;]*font-catalog/m);
  });
});

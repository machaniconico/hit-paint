import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLayerMask, createRasterLayer } from '../../src/core/document';
import { createZeroReadbackPresenter } from '../../src/platform/browser/viewport-presenter';
import type { Layer, PaintDocument } from '../../src/types';

/**
 * ViewportPresenter の WebGL2 回帰テスト。
 * テクスチャ生成順は ensureInit に依存:
 * 1=below 2=active 3=temp 4=src 5=ping 6=pong
 */
const T = { below: 1, active: 2, temp: 3, ping: 5 };

interface DrawRecord {
  /** 描画先テクスチャ id。画面(既定フレームバッファ)なら 'screen' */
  target: number | 'screen';
  /** draw 時点のテクスチャユニット 0..3 のバインド */
  units: Array<number | null>;
  hasMask: number;
  hasClip: number;
}

function makeGl(opts: { maxTextureSize?: number } = {}) {
  let texId = 0;
  let activeUnit = 0;
  const units: Array<number | null> = [null, null, null, null, null, null, null, null];
  let boundFbo: object | null = null;
  const fboAttach = new Map<object, number>();
  const uniforms = new Map<string, number>();
  let pendingError = 'NO_ERROR';
  const state = { lost: false, failNextTexImage: false };
  const draws: DrawRecord[] = [];
  const uploads: Array<{ tex: number | null; data: ArrayBufferView }> = [];
  const counts = { createProgram: 0, createTexture: 0, deleteTexture: 0, deleteProgram: 0 };

  const base: Record<string, unknown> = {
    isContextLost: () => state.lost,
    getError: () => {
      const e = pendingError;
      pendingError = 'NO_ERROR';
      return e;
    },
    getParameter: (name: string) => {
      if (name === 'MAX_TEXTURE_SIZE') return opts.maxTextureSize ?? 4096;
      if (name === 'MAX_VIEWPORT_DIMS') return [8192, 8192];
      return 0;
    },
    createShader: () => ({}),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    createProgram: () => {
      counts.createProgram += 1;
      return {};
    },
    deleteProgram: () => {
      counts.deleteProgram += 1;
    },
    createFramebuffer: () => ({}),
    createBuffer: () => ({}),
    createTexture: () => {
      counts.createTexture += 1;
      texId += 1;
      return { id: texId };
    },
    deleteTexture: () => {
      counts.deleteTexture += 1;
    },
    getAttribLocation: () => 0,
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    uniform1i: (loc: { name: string }, v: number) => {
      uniforms.set(loc.name, v);
    },
    activeTexture: (unit: string) => {
      activeUnit = Number(unit.replace('TEXTURE', ''));
    },
    bindTexture: (_t: string, tex: { id: number } | null) => {
      units[activeUnit] = tex ? tex.id : null;
    },
    bindFramebuffer: (_t: string, fbo: object | null) => {
      boundFbo = fbo;
    },
    framebufferTexture2D: (_a: string, _b: string, _c: string, tex: { id: number }) => {
      if (boundFbo) fboAttach.set(boundFbo, tex.id);
    },
    texImage2D: (...args: unknown[]) => {
      const data = args[args.length - 1];
      if (data) uploads.push({ tex: units[activeUnit], data: data as ArrayBufferView });
      if (state.failNextTexImage) {
        state.failNextTexImage = false;
        pendingError = 'OUT_OF_MEMORY';
      }
    },
    drawArrays: () => {
      draws.push({
        target: boundFbo ? (fboAttach.get(boundFbo) ?? -1) : 'screen',
        units: units.slice(0, 4),
        hasMask: uniforms.get('u_hasMask') ?? 0,
        hasClip: uniforms.get('u_hasClipMask') ?? 0,
      });
    },
  };
  const gl = new Proxy(base, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop in target) return target[prop];
      if (/^[A-Z][A-Z_0-9]*$/.test(prop)) return prop; // 定数は名前そのもの
      return () => undefined;
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, state, draws, counts, uploads };
}

function makeCanvas(gl: WebGL2RenderingContext) {
  const listeners = new Map<string, (e: Event) => void>();
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => gl,
    addEventListener: (type: string, fn: (e: Event) => void) => {
      listeners.set(type, fn);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
  } as unknown as HTMLCanvasElement;
  const fire = (type: string) => {
    const e = { preventDefault: vi.fn() } as unknown as Event;
    listeners.get(type)?.(e);
    return e;
  };
  return { canvas, fire, listeners };
}

function docOf(layers: Layer[], activeIdx: number, w = 2, h = 2): PaintDocument {
  return {
    id: 'doc',
    name: 't',
    width: w,
    height: h,
    dpi: 72,
    layers,
    activeLayerId: layers[activeIdx].id,
    selection: null,
  };
}

const px = (c = 255) => createRasterLayer(2, 2, 'l', { r: c, g: c, b: c, a: 255 });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ViewportPresenter WebGL2 回帰', () => {
  it('マスク/クリップのアップロードがユニット 0..3 のバインドを上書きしない', () => {
    const { gl, draws, uploads } = makeGl();
    const { canvas } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const below = px(10);
    const active = px(100);
    active.mask = createLayerMask(2, 2, 128);
    active.clipping = true;
    const top = px(200);
    top.mask = createLayerMask(2, 2, 64);
    const doc = docOf([below, active, top], 1);

    expect(presenter.setDocument(doc, active.id)).toBe(true);

    // below パス(1 回) + active パス + 上位パス
    expect(draws.length).toBe(3);
    const textureFor = (pixels: Uint8ClampedArray | undefined) => {
      const matching = uploads.filter(upload => upload.data === pixels);
      expect(matching).toHaveLength(1);
      return matching[0].tex;
    };
    const belowSource = textureFor(below.pixels);
    expect(draws[0].units.slice(0, 2)).toEqual([T.ping, belowSource]);
    expect(draws[1].hasMask).toBe(1);
    expect(draws[1].hasClip).toBe(1);
    expect(draws[1].units).toEqual([T.below, T.active, textureFor(active.mask), belowSource]);
    expect(draws[2].hasMask).toBe(1);
    expect(draws[2].units.slice(0, 3)).toEqual([T.temp, textureFor(top.pixels), textureFor(top.mask)]);

  });

  it('active 上が全て非表示でも active パスが画面へ出力される', () => {
    const { gl, draws } = makeGl();
    const { canvas } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const hidden = px();
    hidden.visible = false;
    const transparent = px();
    transparent.opacity = 0;
    const noPixels = px();
    noPixels.pixels = undefined;
    const active = px(50);
    const doc = docOf([active, hidden, transparent, noPixels], 0);

    expect(presenter.setDocument(doc, active.id)).toBe(true);
    expect(draws.length).toBe(1);
    expect(draws[0].target).toBe('screen');
  });

  it('末尾が非表示でも最後の表示レイヤーが画面へ、直下の最終レイヤーが belowTex へ書かれる', () => {
    const { gl, draws } = makeGl();
    const { canvas } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const b0 = px(1);
    const b1 = px(2);
    b1.visible = false; // active 直下が非表示
    const active = px(3);
    const a1 = px(4);
    const a2 = px(5);
    a2.visible = false; // 最上位が非表示
    const doc = docOf([b0, b1, active, a1, a2], 2);

    expect(presenter.setDocument(doc, active.id)).toBe(true);
    // b0 → belowTex、active → temp、a1 → 画面
    expect(draws.map((d) => d.target)).toEqual([T.below, T.temp, 'screen']);
    expect(draws[2].units[0]).toBe(T.temp);
  });

  it('表示レイヤーが 0 枚でも最終出力パスが 1 回走る', () => {
    const { gl, draws } = makeGl();
    const { canvas } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const only = px();
    only.visible = false;
    const doc = docOf([only], 0);

    expect(presenter.setDocument(doc, only.id)).toBe(true);
    expect(draws.length).toBe(1);
    expect(draws[0].target).toBe('screen');
  });

  it('active レイヤーが無い文書(null / 不明 id)でも可視レイヤーを転送・合成して画面へ出す', () => {
    for (const activeId of [null, 'missing-id']) {
      const { gl, draws, uploads } = makeGl();
      const { canvas } = makeCanvas(gl);
      const presenter = createZeroReadbackPresenter(canvas)!;
      const red = createRasterLayer(1, 1, 'red', { r: 255, g: 0, b: 0, a: 255 });
      const doc = { ...docOf([red], 0, 1, 1), activeLayerId: activeId };

      expect(presenter.setDocument(doc, activeId as string)).toBe(true);
      // 赤の画素が描画時のソースへ転送される
      const redUploads = uploads.filter((u) => u.data === red.pixels);
      expect(redUploads.length).toBe(1);
      expect(redUploads[0].tex).toBe(draws[0].units[1]);
      expect(Array.from(red.pixels!)).toEqual([255, 0, 0, 255]);
      // 赤 → belowTex、最終パス(below をそのまま出力) → 画面
      expect(draws.map((d) => d.target)).toEqual([T.below, 'screen']);
      expect(draws[1].units[0]).toBe(T.below);
    }
  });

  it('MAX_TEXTURE_SIZE 超過は false を返し確保済み GL リソースを解放する', () => {
    const { gl, counts } = makeGl({ maxTextureSize: 4 });
    const { canvas } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const small = px();
    expect(presenter.setDocument(docOf([small], 0), small.id)).toBe(true);
    expect(counts.createTexture).toBe(6);

    const big = createRasterLayer(8, 2, 'big', { r: 1, g: 1, b: 1, a: 255 });
    expect(presenter.setDocument(docOf([big], 0, 8, 2), big.id)).toBe(false);
    expect(counts.deleteTexture).toBe(6);
    expect(counts.deleteProgram).toBe(1);
    expect(presenter.updateActivePreview(new Uint8ClampedArray(16))).toBe(false);

    // 次の小さい文書では再初期化して成功する
    expect(presenter.setDocument(docOf([small], 0), small.id)).toBe(true);
    expect(counts.createProgram).toBe(2);
  });

  it('アップロード中の GL エラーで false を返し、リソースを解放して再試行できる', () => {
    const { gl, state, counts } = makeGl();
    const { canvas } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const l = px();
    const doc = docOf([l], 0);

    state.failNextTexImage = true;
    expect(presenter.setDocument(doc, l.id)).toBe(false);
    expect(counts.deleteTexture).toBe(6);

    expect(presenter.setDocument(doc, l.id)).toBe(true);
  });

  it('webglcontextlost 中は描画せず、restored 後は旧ハンドルを捨てて再初期化する', () => {
    const { gl, state, draws, counts } = makeGl();
    const { canvas, fire } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const l = px();
    const doc = docOf([l], 0);
    expect(presenter.setDocument(doc, l.id)).toBe(true);
    const drawsBefore = draws.length;

    state.lost = true;
    const lostEvent = fire('webglcontextlost');
    expect((lostEvent.preventDefault as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    expect(presenter.setDocument(doc, l.id)).toBe(false);
    expect(presenter.updateActivePreview(new Uint8ClampedArray(16))).toBe(false);
    expect(draws.length).toBe(drawsBefore);

    state.lost = false;
    fire('webglcontextrestored');
    // 旧ハンドルは破棄済みなので差分更新は拒否(2D フォールバック or setDocument 待ち)
    expect(presenter.updateActivePreview(new Uint8ClampedArray(16))).toBe(false);
    expect(counts.createProgram).toBe(1);
    expect(presenter.setDocument(doc, l.id)).toBe(true);
    expect(counts.createProgram).toBe(2);
    expect(counts.createTexture).toBe(12);
    expect(draws.length).toBeGreaterThan(drawsBefore);
  });

  it('dispose でイベントリスナーを外しリソースを解放する', () => {
    const { gl, counts } = makeGl();
    const { canvas, listeners } = makeCanvas(gl);
    const presenter = createZeroReadbackPresenter(canvas)!;
    const l = px();
    expect(presenter.setDocument(docOf([l], 0), l.id)).toBe(true);
    presenter.dispose();
    expect(listeners.size).toBe(0);
    expect(counts.deleteTexture).toBe(6);
  });
});

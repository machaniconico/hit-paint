// 写真から線画・トーン抽出。純関数と、右パネル「フィルター」からの操作を検証する。
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PHOTO_LINEART_OPTIONS, downscaleForPreview, extractPhotoLineart, sanitizePhotoLineartOptions,
  type PhotoLineartOptions,
} from '../src/filters/photo-lineart';
import { useStore } from '../src/state/store';
import { InspectorSections } from '../src/ui/palettes/InspectorSections';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIZE = 32;

function image(width: number, height: number, gray: (x: number, y: number) => number, alpha = 255) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      out[p] = out[p + 1] = out[p + 2] = gray(x, y);
      out[p + 3] = alpha;
    }
  }
  return out;
}

/** 白地の中央に黒い正方形(8..23)。 */
const square = () => image(SIZE, SIZE, (x, y) => (x >= 8 && x < 24 && y >= 8 && y < 24 ? 0 : 255));
const alphaAt = (px: Uint8ClampedArray, x: number, y: number, width = SIZE) => px[(y * width + x) * 4 + 3];
const inkCount = (px: Uint8ClampedArray) => {
  let n = 0;
  for (let p = 3; p < px.length; p += 4) if (px[p] > 0) n++;
  return n;
};
const extract = (src: Uint8ClampedArray, options: Partial<PhotoLineartOptions> = {}) =>
  extractPhotoLineart(src, SIZE, SIZE, { blackFill: 0, denoise: 0, ...options });

describe('extractPhotoLineart', () => {
  it('draws black ink on the edges of a square and leaves flat regions transparent', () => {
    const { lineart, tone } = extract(square());
    expect(tone).toBeNull();
    expect(lineart).toHaveLength(SIZE * SIZE * 4);
    for (const [x, y] of [[7, 16], [16, 7], [23, 16], [16, 23]]) {
      expect(Math.max(alphaAt(lineart, x, y), alphaAt(lineart, x + 1, y), alphaAt(lineart, x, y + 1)), `${x},${y}`)
        .toBe(255);
    }
    expect(alphaAt(lineart, 2, 2)).toBe(0);
    expect(alphaAt(lineart, 16, 16)).toBe(0);
    for (let p = 0; p < lineart.length; p += 4) expect(lineart[p] + lineart[p + 1] + lineart[p + 2]).toBe(0);
  });

  it('thins a soft ramp into a narrow line', () => {
    const ramp = image(SIZE, SIZE, (x) => Math.min(255, Math.max(0, (x - 12) * 32)));
    const { lineart } = extract(ramp, { edgeSensitivity: 80 });
    const inked = Array.from({ length: SIZE }, (_, x) => alphaAt(lineart, x, 16)).filter((a) => a > 0);
    expect(inked.length).toBeGreaterThan(0);
    expect(inked.length).toBeLessThanOrEqual(3);
  });

  it('composites on opaque white when transparentBg is off', () => {
    const { lineart } = extract(square(), { transparentBg: false });
    expect(Array.from(lineart.slice(0, 4))).toEqual([255, 255, 255, 255]);
    expect(lineart[(16 * SIZE + 7) * 4]).toBeLessThan(128);
  });

  it('detects more edges at higher sensitivity', () => {
    const stripes = image(SIZE, SIZE, (x) => (x < 8 ? 200 : x < 16 ? 170 : x < 24 ? 20 : 255));
    const low = inkCount(extract(stripes, { edgeSensitivity: 10 }).lineart);
    const high = inkCount(extract(stripes, { edgeSensitivity: 100 }).lineart);
    expect(low).toBeGreaterThan(0);
    expect(high).toBeGreaterThan(low);
  });

  it('thickens lines as lineThickness grows', () => {
    const counts = [1, 2, 3, 4].map((lineThickness) => inkCount(extract(square(), { lineThickness }).lineart));
    for (let i = 1; i < counts.length; i++) expect(counts[i]).toBeGreaterThan(counts[i - 1]);
  });

  it('fills regions darker than blackFill', () => {
    const dark = image(SIZE, SIZE, () => 10);
    expect(inkCount(extract(dark, { blackFill: 0 }).lineart)).toBe(0);
    const filled = extract(dark, { blackFill: 32 }).lineart;
    expect(inkCount(filled)).toBe(SIZE * SIZE);
    expect(alphaAt(filled, 5, 5)).toBe(255);
  });

  it.each([2, 3] as const)('makes %i-level halftone dots on mid gray and none on white', (toneLevels) => {
    const half = image(SIZE, SIZE, (x) => (x < 16 ? 128 : 255));
    const tone = extract(half, { extractTone: true, toneLevels }).tone!;
    const column = (from: number, to: number) => {
      let dots = 0;
      let holes = 0;
      for (let y = 0; y < SIZE; y++) for (let x = from; x < to; x++) alphaAt(tone, x, y) > 0 ? dots++ : holes++;
      return { dots, holes };
    };
    const gray = column(0, 16);
    expect(gray.dots).toBeGreaterThan(0);
    expect(gray.holes).toBeGreaterThan(0);
    expect(column(16, 32).dots).toBe(0);
  });

  it('gives darker bands denser dots', () => {
    const weight = (value: number) => {
      const tone = extract(image(SIZE, SIZE, () => value), { extractTone: true, toneLevels: 3 }).tone!;
      return tone.reduce((sum, v) => sum + v, 0);
    };
    expect(weight(40)).toBeGreaterThan(weight(100));
    expect(weight(100)).toBeGreaterThan(weight(170));
    expect(weight(170)).toBeGreaterThan(0);
    expect(weight(230)).toBe(0);
  });

  it('does not let film grain around a tone threshold break the dots into speckles', () => {
    // 網点なし(200 以上)のしきい値をまたぐ粒状ノイズ。平均は 212 なので全面が明部。
    let seed = 7;
    const grain = image(SIZE, SIZE, () => {
      seed = (seed * 48271) % 2147483647;
      return 212 + (seed % 33) - 16;
    });
    expect(inkCount(extract(grain, { extractTone: true }).tone!)).toBe(0);
  });

  it.each([0, 1, 3])('does not ring a dark shape on white paper with a midtone fringe (denoise %i)', (denoise) => {
    const tone = extract(square(), { extractTone: true, denoise }).tone!;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const inside = x >= 8 && x < 24 && y >= 8 && y < 24;
        if (!inside) expect(alphaAt(tone, x, y), `${x},${y}`).toBe(0);
      }
    }
  });

  it('keeps grainy highlights just above the threshold clean next to a dark window', () => {
    let seed = 7;
    const wall = image(SIZE, SIZE, (x, y) => {
      seed = (seed * 48271) % 2147483647;
      return (x >= 8 && x < 24 && y >= 8 && y < 24 ? 47 : 204) + (seed % 25) - 12;
    });
    const tone = extract(wall, { extractTone: true, denoise: 1 }).tone!;
    let outside = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        if ((x < 7 || x > 24 || y < 7 || y > 24) && alphaAt(tone, x, y) > 0) outside++;
      }
    }
    expect(outside).toBe(0);
  });

  it('treats transparent source pixels as white paper', () => {
    const clear = image(SIZE, SIZE, () => 0, 0);
    const { lineart, tone } = extractPhotoLineart(clear, SIZE, SIZE, { extractTone: true });
    expect(inkCount(lineart)).toBe(0);
    expect(inkCount(tone!)).toBe(0);
  });

  it('does not modify the source and handles degenerate shapes', () => {
    const src = square();
    const copy = src.slice();
    extractPhotoLineart(src, SIZE, SIZE, { extractTone: true, denoise: 3, lineThickness: 4 });
    expect(src).toEqual(copy);
    for (const [w, h] of [[1, 1], [1, 9], [9, 1]]) {
      const out = extractPhotoLineart(image(w, h, () => 0), w, h, { denoise: 3, lineThickness: 4 });
      expect(out.lineart).toHaveLength(w * h * 4);
    }
  });

  it.each([
    [0, 4], [4, 0], [-4, -4], [Number.NaN, 4], [4, Number.POSITIVE_INFINITY], [2.5, 4], [5, 5],
  ])('returns empty buffers for %s x %s', (width, height) => {
    const src = new Uint8ClampedArray(4 * 4 * 4);
    expect(extractPhotoLineart(src, width, height)).toEqual({ lineart: new Uint8ClampedArray(0), tone: null });
    expect(extractPhotoLineart(src, width, height, { extractTone: true }).tone).toBeNull();
  });

  it('sanitizes options', () => {
    for (const raw of [undefined, null, 'x', 3, []]) {
      expect(sanitizePhotoLineartOptions(raw)).toEqual(DEFAULT_PHOTO_LINEART_OPTIONS);
    }
    expect(sanitizePhotoLineartOptions({
      edgeSensitivity: 999, lineThickness: 0, denoise: 1.6, blackFill: Number.NaN, transparentBg: 'false',
      extractTone: true, toneLevels: 4, toneDotSize: '8',
    })).toEqual({
      ...DEFAULT_PHOTO_LINEART_OPTIONS, edgeSensitivity: 100, lineThickness: 1, denoise: 2, extractTone: true,
    });
  });

  it('downscales for preview by area average without bleeding hidden colours', () => {
    const src = new Uint8ClampedArray([200, 100, 0, 255, 0, 0, 255, 0]);
    const small = downscaleForPreview(src, 2, 1, 1, 480);
    expect(small).toMatchObject({ width: 1, height: 1, scale: 0.5 });
    expect(Array.from(small.pixels)).toEqual([200, 100, 0, 128]);
    expect(downscaleForPreview(image(1000, 500, () => 9), 1000, 500, 360, 480))
      .toMatchObject({ width: 360, height: 180 });
  });
});

describe('blocker 8: hostile dimensions', () => {
  const empty = { lineart: new Uint8ClampedArray(0), tone: null };

  it('rejects a fake array-like with an enormous width', () => {
    const fake = { length: 4e20 } as unknown as Uint8ClampedArray;
    expect(extractPhotoLineart(fake, 1e20, 1, { extractTone: true })).toEqual(empty);
    expect(extractPhotoLineart(fake, 4, 4)).toEqual(empty);
  });

  it.each([[16_385, 1], [1, 16_385], [16_384, 16_384]])('rejects %s x %s', (width, height) => {
    expect(extractPhotoLineart(new Uint8ClampedArray(4), width, height)).toEqual(empty);
  });

  it('accepts a buffer longer than the image', () => {
    expect(extractPhotoLineart(new Uint8ClampedArray(64), 2, 2).lineart).toHaveLength(16);
  });
});

describe('PhotoLineartDialog', () => {
  let host: HTMLDivElement;
  let root: Root;

  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
  const button = (label: string) => Array.from(document.querySelectorAll('button'))
    .find((b) => b.textContent!.trim() === label)!;
  const input = (name: string) => document.querySelector<HTMLInputElement>(`[role="dialog"] input[name="${name}"]`)!;
  const click = async (el: HTMLElement) => { await act(async () => { el.click(); }); };
  const layers = () => useStore.getState().doc.layers;

  /** 元レイヤー「写真」に黒い正方形と中間調を置いてから開く。 */
  async function open() {
    const { doc } = useStore.getState();
    const id = doc.activeLayerId!;
    const active = layers().find((l) => l.id === id)!;
    active.pixels!.set(image(doc.width, doc.height, (x, y) => (
      x >= 10 && x < 30 && y >= 10 && y < 30 ? 0 : x >= 40 ? 128 : 255
    )));
    useStore.getState().setLayerProps(id, { name: '写真' });
    await act(async () => { root.render(createElement(InspectorSections)); });
    const opener = button('写真から線画・トーン抽出');
    opener.focus();
    await click(opener);
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    return { id, opener, original: active.pixels!.slice() };
  }

  async function apply() {
    await click(button('抽出してレイヤー作成'));
    // ダイアログ側の 30ms 待ちより後のタイマーを同じ act で待ち、状態更新を act 内に収める。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(dialog()).toBeNull();
  }

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    useStore.getState().newDocument(64, 48);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
  });

  it('creates tone and lineart layers above the untouched photo', async () => {
    const { id, original } = await open();
    const before = layers().length;
    const toasts: string[] = [];
    const listen = (e: Event) => { e.preventDefault(); toasts.push((e as CustomEvent).detail.message); };
    window.addEventListener('hit:toast', listen);

    await click(button('コミック強め'));
    expect(button('コミック強め').getAttribute('aria-pressed')).toBe('true');
    await click(input('extractTone'));
    await click(document.querySelector<HTMLElement>('[data-levels="3"]')!);
    expect(input('toneDotSize')).not.toBeNull();
    await apply();
    window.removeEventListener('hit:toast', listen);

    expect(layers()).toHaveLength(before + 2);
    const at = layers().findIndex((l) => l.id === id);
    expect(layers().slice(at, at + 3).map((l) => l.name)).toEqual(['写真', '写真（トーン）', '写真（線画）']);
    expect(layers()[at].pixels).toEqual(original);
    expect(layers()[at].visible).toBe(true);
    expect(inkCount(layers()[at + 1].pixels!)).toBeGreaterThan(0);
    expect(inkCount(layers()[at + 2].pixels!)).toBeGreaterThan(0);
    expect(toasts).toEqual(['線画・トーンレイヤーを作成しました']);
  });

  it.each([
    ['source pixels become invalid', (id: string) => {
      layers().find((l) => l.id === id)!.pixels = new Uint8ClampedArray(4);
    }],
    ['the document is replaced', () => { useStore.getState().newDocument(64, 48); }],
    ['no layer can be added', () => {
      useStore.setState((s) => ({ timeline: { ...s.timeline, currentIndex: -1 } }));
    }],
  ])('blocker 9: aborts when %s during apply', async (_name, sabotage) => {
    const { id } = await open();
    await click(input('hideSource'));
    const toasts: unknown[] = [];
    const listen = (e: Event) => { e.preventDefault(); toasts.push((e as CustomEvent).detail); };
    window.addEventListener('hit:toast', listen);

    await click(button('抽出してレイヤー作成'));
    act(() => { sabotage(id); });
    const before = layers().map((l) => [l.id, l.visible]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    window.removeEventListener('hit:toast', listen);

    expect(layers().map((l) => [l.id, l.visible])).toEqual(before);
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('抽出できませんでした');
    expect(toasts).toEqual([]);
  });

  it('creates only lineart, can hide the photo, and the pixels are undoable', async () => {
    const { id } = await open();
    const before = layers().length;
    await click(input('hideSource'));
    await apply();

    expect(layers()).toHaveLength(before + 1);
    const made = layers().find((l) => l.name === '写真（線画）')!;
    expect(inkCount(made.pixels!)).toBeGreaterThan(0);
    expect(layers().find((l) => l.id === id)!.visible).toBe(false);
    // 名前 → 画素 → 追加 の順に 3 回で取り消せる。
    await act(async () => { for (let i = 0; i < 3; i++) useStore.getState().undo(); });
    expect(layers()).toHaveLength(before);
  });

  it('puts the tone above a white-background lineart so it stays visible', async () => {
    const { id } = await open();
    await click(input('transparentBg'));
    await click(input('extractTone'));
    await apply();
    const at = layers().findIndex((l) => l.id === id);
    expect(layers().slice(at + 1, at + 3).map((l) => l.name)).toEqual(['写真（線画）', '写真（トーン）']);
  });

  it('does not extract what the layer mask hides', async () => {
    const id = useStore.getState().doc.activeLayerId!;
    useStore.getState().setLayerProps(id, { mask: new Uint8ClampedArray(64 * 48) });
    await open();
    await apply();
    expect(inkCount(layers().find((l) => l.name === '写真（線画）')!.pixels!)).toBe(0);
  });

  it('closes on Escape without creating layers and returns focus', async () => {
    const { opener } = await open();
    const before = layers();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();
    expect(layers()).toBe(before);
    expect(document.activeElement).toBe(opener);
  });

  it('creates nothing when closed while extracting', async () => {
    await open();
    const before = layers().length;
    await click(button('抽出してレイヤー作成'));
    await click(button('キャンセル'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(layers()).toHaveLength(before);
  });

  it('closes from the backdrop only when the press starts and ends there', async () => {
    await open();
    const backdrop = dialog()!.parentElement!;
    const press = async (down: Element) => act(async () => {
      down.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await press(dialog()!);
    expect(dialog()).not.toBeNull();
    await press(backdrop);
    expect(dialog()).toBeNull();
  });

  it('disables the opener on a locked layer', async () => {
    useStore.getState().setLayerProps(useStore.getState().doc.activeLayerId!, { locked: true });
    await act(async () => { root.render(createElement(InspectorSections)); });
    expect(button('写真から線画・トーン抽出').disabled).toBe(true);
  });
});

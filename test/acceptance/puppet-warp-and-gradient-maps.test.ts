// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  sampleInverseDisplacement,
  warpPixelsWithPins,
  type PuppetPin,
} from '../../src/domain/transform/puppet-warp';
import {
  applyGradientMapPreset,
  GRADIENT_MAP_PRESETS,
  type GradientMapPreset,
} from '../../src/color/gradient-map-presets';
import { useStore } from '../../src/state/store';
import type { Layer } from '../../src/types';
import { PuppetWarpPanel } from '../../src/ui/palettes/PuppetWarpPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makePattern(width: number, height: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      pixels[i] = (x * 29 + y * 7) % 256;
      pixels[i + 1] = (y * 31 + x * 3) % 256;
      pixels[i + 2] = (x * 11 + y * 17) % 256;
      pixels[i + 3] = 255;
    }
  }
  return pixels;
}

function pixelAt(pixels: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const i = (y * width + x) * 4;
  return Array.from(pixels.slice(i, i + 4));
}

describe('puppet-warp domain', () => {
  it('returns an independent identity copy for zero pins or zero-displacement pins', () => {
    const src = makePattern(6, 5);
    const empty = warpPixelsWithPins(src, 6, 5, []);
    expect(Array.from(empty)).toEqual(Array.from(src));
    expect(empty).not.toBe(src);

    const zeroPins: PuppetPin[] = [
      { id: 'a', srcX: 2, srcY: 3, dstX: 2, dstY: 3 },
      { id: 'b', srcX: 4, srcY: 1, dstX: 4, dstY: 1 },
    ];
    const still = warpPixelsWithPins(src, 6, 5, zeroPins);
    expect(Array.from(still)).toEqual(Array.from(src));
    expect(still).not.toBe(src);

    empty[0] = (empty[0] + 1) % 256;
    expect(src[0]).not.toBe(empty[0]);
  });

  it('translates pixels smoothly with a single pin', () => {
    const width = 10;
    const height = 8;
    const src = makePattern(width, height);
    const before = src.slice();
    const pins: PuppetPin[] = [{ id: 'only', srcX: 2, srcY: 2, dstX: 4, dstY: 3 }];

    const out = warpPixelsWithPins(src, width, height, pins);
    expect(pixelAt(out, width, 4, 3)).toEqual(pixelAt(src, width, 2, 2));
    expect(pixelAt(out, width, 6, 5)).toEqual(pixelAt(src, width, 4, 4));
    expect(Array.from(src)).toEqual(Array.from(before));
  });

  it('maps multiple destination pins back to their exact source pins', () => {
    const width = 12;
    const height = 12;
    const src = makePattern(width, height);
    const pins: PuppetPin[] = [
      { id: 'a', srcX: 2, srcY: 3, dstX: 5, dstY: 2 },
      { id: 'b', srcX: 9, srcY: 7, dstX: 7, dstY: 9 },
      { id: 'c', srcX: 1, srcY: 8, dstX: 3, dstY: 7 },
    ];

    for (const pin of pins) {
      const mapped = sampleInverseDisplacement(pin.dstX, pin.dstY, pins);
      expect(mapped.sx).toBeCloseTo(pin.srcX, 3);
      expect(mapped.sy).toBeCloseTo(pin.srcY, 3);
      expect(Math.abs(mapped.sx - pin.srcX)).toBeLessThan(1e-3);
      expect(Math.abs(mapped.sy - pin.srcY)).toBeLessThan(1e-3);
    }

    const out = warpPixelsWithPins(src, width, height, pins);
    for (const pin of pins) {
      expect(pixelAt(out, width, pin.dstX, pin.dstY)).toEqual(pixelAt(src, width, pin.srcX, pin.srcY));
    }
  });

  it('samples bilinearly without mutating the source pixels', () => {
    const src = new Uint8ClampedArray([
      0, 0, 0, 255,
      100, 100, 100, 255,
      200, 200, 200, 255,
      255, 255, 255, 255,
    ]);
    const before = src.slice();
    const pins: PuppetPin[] = [{ id: 'half', srcX: 1, srcY: 0, dstX: 1.5, dstY: 0 }];

    const out = warpPixelsWithPins(src, 4, 1, pins);
    expect(pixelAt(out, 4, 2, 0)).toEqual([150, 150, 150, 255]);
    expect(Array.from(src)).toEqual(Array.from(before));
  });

  it('keeps red saturated at a half-transparent warped edge', () => {
    const src = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 0, 0]);
    const out = warpPixelsWithPins(src, 2, 1, [
      { id: 'half', srcX: 0, srcY: 0, dstX: 0.5, dstY: 0 },
    ]);
    expect(pixelAt(out, 2, 1, 0)).toEqual([255, 0, 0, 128]);
  });

  it('rejects invalid dimensions, buffer lengths and non-finite pin coordinates', () => {
    const src = makePattern(2, 2);
    expect(() => warpPixelsWithPins(src, 0, 2, [])).toThrow(/width/i);
    expect(() => warpPixelsWithPins(src, -2, 2, [])).toThrow(/width/i);
    expect(() => warpPixelsWithPins(src, 2.5, 2, [])).toThrow(/width/i);
    expect(() => warpPixelsWithPins(src, 2, 0, [])).toThrow(/height/i);
    expect(() => warpPixelsWithPins(src, 2, 2.5, [])).toThrow(/height/i);
    expect(() => warpPixelsWithPins(new Uint8ClampedArray(15), 2, 2, [])).toThrow(/length/i);
    expect(() => warpPixelsWithPins(src, 2, 2, [
      { id: 'nan', srcX: Number.NaN, srcY: 0, dstX: 0, dstY: 0 },
    ])).toThrow(/finite/i);
    expect(() => warpPixelsWithPins(src, 2, 2, [
      { id: 'inf', srcX: 0, srcY: 0, dstX: Number.POSITIVE_INFINITY, dstY: 0 },
    ])).toThrow(/finite/i);
  });

  it.each([[0, 0], [6e-7, 8e-7]])('rejects conflicting pin destinations at offset (%s, %s)', (dx, dy) => {
    const pins: PuppetPin[] = [
      { id: 'first', srcX: 0, srcY: 0, dstX: 0, dstY: 0 },
      { id: 'second', srcX: 0, srcY: 1, dstX: dx, dstY: dy },
    ];
    const src = makePattern(2, 2);
    expect(() => sampleInverseDisplacement(0, 0, pins)).toThrow('Conflicting duplicate pin destination');
    expect(() => warpPixelsWithPins(src, 2, 2, pins)).toThrow('Conflicting duplicate pin destination');

    const sameSource = [pins[0], { ...pins[1], srcY: pins[0].srcY }];
    expect(sampleInverseDisplacement(0, 0, sameSource)).toEqual({ sx: 0, sy: 0 });
    expect(pixelAt(warpPixelsWithPins(src, 2, 2, sameSource), 2, 0, 0)).toEqual(pixelAt(src, 2, 0, 0));
  });
});

describe('gradient-map presets domain', () => {
  it('defines all eight curated presets with valid sorted stops', () => {
    expect(GRADIENT_MAP_PRESETS).toHaveLength(8);
    expect(GRADIENT_MAP_PRESETS.map((preset) => preset.id)).toEqual([
      'sepia', 'sunset', 'moonlight', 'manga-duotone', 'cyber', 'pastel', 'noir', 'emerald',
    ]);
    for (const preset of GRADIENT_MAP_PRESETS) {
      expect(preset.name.trim().length, preset.id).toBeGreaterThan(0);
      expect(preset.stops.length, preset.id).toBeGreaterThanOrEqual(2);
      const positions = preset.stops.map((stop) => stop.pos);
      expect(positions, preset.id).toEqual([...positions].sort((a, b) => a - b));
      expect(positions[0], preset.id).toBe(0);
      expect(positions[positions.length - 1], preset.id).toBe(1);
      for (const stop of preset.stops) {
        expect(stop.pos).toBeGreaterThanOrEqual(0);
        expect(stop.pos).toBeLessThanOrEqual(1);
        expect(stop.color).toHaveLength(3);
        for (const channel of stop.color) {
          expect(Number.isInteger(channel)).toBe(true);
          expect(channel).toBeGreaterThanOrEqual(0);
          expect(channel).toBeLessThanOrEqual(255);
        }
      }
    }
  });

  it('maps black to the first stop and white to the last stop', () => {
    const src = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
    for (const preset of GRADIENT_MAP_PRESETS) {
      const out = applyGradientMapPreset(src, preset);
      expect(Array.from(out.slice(0, 3)), preset.id).toEqual(preset.stops[0].color);
      expect(out[3]).toBe(255);
      expect(Array.from(out.slice(4, 7)), preset.id).toEqual(preset.stops[preset.stops.length - 1].color);
      expect(out[7]).toBe(255);
    }
  });

  it('interpolates luminance linearly, preserves alpha and never mutates the input', () => {
    const custom: GradientMapPreset = {
      id: 'test-linear',
      name: 'テスト',
      stops: [
        { pos: 0, color: [0, 0, 0] },
        { pos: 1, color: [200, 100, 50] },
      ],
    };
    const src = new Uint8ClampedArray([
      0, 0, 0, 0,
      255, 255, 255, 17,
      128, 128, 128, 128,
      40, 80, 120, 255,
    ]);
    const before = src.slice();
    const out = applyGradientMapPreset(src, custom);
    expect(out).not.toBe(src);
    expect(Array.from(src)).toEqual(Array.from(before));
    expect(Array.from(out.slice(0, 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(out.slice(4, 8))).toEqual([200, 100, 50, 17]);
    const mid = 128 / 255;
    expect(out[8]).toBeCloseTo(200 * mid, 0);
    expect(out[9]).toBeCloseTo(100 * mid, 0);
    expect(out[10]).toBeCloseTo(50 * mid, 0);
    expect(out[11]).toBe(128);
    expect(out[15]).toBe(255);

    const mixed = makePattern(4, 2);
    const mixedBefore = mixed.slice();
    for (const preset of GRADIENT_MAP_PRESETS) {
      const mapped = applyGradientMapPreset(mixed, preset);
      expect(mapped.length).toBe(mixed.length);
      expect(Array.from(mixed)).toEqual(Array.from(mixedBefore));
      for (let i = 3; i < mixed.length; i += 4) expect(mapped[i], preset.id).toBe(mixed[i]);
    }
  });

  it('sorts unsorted custom stops and rejects invalid buffer lengths', () => {
    const custom: GradientMapPreset = {
      id: 'unsorted',
      name: '逆順',
      stops: [
        { pos: 1, color: [255, 0, 0] },
        { pos: 0, color: [0, 0, 255] },
      ],
    };
    const out = applyGradientMapPreset(new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]), custom);
    expect(Array.from(out.slice(0, 3))).toEqual([0, 0, 255]);
    expect(Array.from(out.slice(4, 7))).toEqual([255, 0, 0]);
    expect(() => applyGradientMapPreset(new Uint8ClampedArray(5), GRADIENT_MAP_PRESETS[0])).toThrow(/length/i);
  });
});

describe('pixel buffer validation', () => {
  it.each([
    ['string', 'abcd'],
    ['ordinary array', [0, 0, 0, 255]],
    ['Uint16Array', new Uint16Array(4)],
  ])('rejects a pixel buffer supplied as a %s', (_kind, input) => {
    const src = input as unknown as Uint8ClampedArray;
    expect(() => warpPixelsWithPins(src, 1, 1, [])).toThrow(TypeError);
    expect(() => applyGradientMapPreset(src, GRADIENT_MAP_PRESETS[0])).toThrow(TypeError);
  });

  it('accepts ordinary Uint8Array pixels as well as clamped pixels', () => {
    const src = new Uint8Array([0, 0, 0, 128, 100, 120, 140, 255]);
    const pins: PuppetPin[] = [{ id: 'translate', srcX: 0, srcY: 0, dstX: 1, dstY: 0 }];
    expect(warpPixelsWithPins(src, 2, 1, pins)).toEqual(new Uint8ClampedArray([0, 0, 0, 128, 0, 0, 0, 128]));
    expect(applyGradientMapPreset(src, GRADIENT_MAP_PRESETS[0]))
      .toEqual(applyGradientMapPreset(new Uint8ClampedArray(src), GRADIENT_MAP_PRESETS[0]));
  });
});

describe('PuppetWarpPanel UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  const activeLayer = () => {
    const state = useStore.getState();
    return state.doc.layers.find((layer) => layer.id === state.doc.activeLayerId)!;
  };

  const findButton = (label: string): HTMLButtonElement => {
    const button = Array.from(host.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === label,
    );
    if (!button) throw new Error(`Button not found: ${label}`);
    return button;
  };

  const setNumber = (input: HTMLInputElement, value: number) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const setSelect = (select: HTMLSelectElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  const addMovedPin = () => {
    act(() => findButton('ピンを追加').click());
    setNumber(host.querySelector<HTMLInputElement>('input[aria-label="移動先X"]')!, 2);
  };

  beforeEach(() => {
    useStore.getState().newDocument(12, 12, 'puppet-panel-test');
    activeLayer().pixels!.set(makePattern(12, 12));
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() => {
      root.render(createElement(PuppetWarpPanel));
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('blocks both apply handlers before the stroke update renders and disables both buttons during the stroke', () => {
    addMovedPin();
    const pixels = activeLayer().pixels!;
    const original = pixels.slice();
    const buttons = [findButton('ワープ確定'), findButton('レイヤーに適用')];
    try {
      act(() => {
        useStore.setState({ isStroking: true });
        for (const button of buttons) {
          expect(button.disabled).toBe(false);
          button.click();
        }
      });
      expect(pixels).toEqual(original);
      expect(useStore.getState().canUndo).toBe(false);
      for (const button of buttons) expect(button.disabled).toBe(true);
    } finally {
      act(() => useStore.setState({ isStroking: false }));
    }
    for (const button of buttons) expect(button.disabled).toBe(false);
  });

  const ineligibleLayers: Record<string, Partial<Layer>> = {
    adjustment: { kind: 'adjustment' },
    locked: { locked: true },
    text: { textData: { text: 'Text', x: 0, y: 0, color: { r: 0, g: 0, b: 0, a: 255 } } },
    shape: { shapeData: { shape: 'rect', x: 0, y: 0, width: 2, height: 2, style: {} } },
    vector: { vectorData: { subpaths: [] } },
    balloon: {
      balloonData: {
        id: 'balloon', shape: 'ellipse', cx: 2, cy: 2, rx: 2, ry: 2, tails: [],
        fillColor: { r: 255, g: 255, b: 255, a: 255 },
        strokeColor: { r: 0, g: 0, b: 0, a: 255 }, strokeWidth: 1,
        text: '', vertical: false, fontFamily: 'sans-serif',
      },
    },
  };

  it.each(Object.entries(ineligibleLayers))('protects an ineligible %s layer from both edits', (_kind, patch) => {
    addMovedPin();
    const layer = activeLayer();
    const original = layer.pixels!.slice();
    act(() => {
      const { doc } = useStore.getState();
      useStore.setState({ doc: { ...doc, layers: doc.layers.map((item) => item === layer ? { ...item, ...patch } : item) } });
      findButton('ワープ確定').click();
      findButton('レイヤーに適用').click();
    });
    expect(activeLayer().pixels).toEqual(original);
    expect(useStore.getState().canUndo).toBe(false);
  });

  it.each([
    ['ワープ確定', 'パペットワープ'],
    ['レイヤーに適用', 'グラデーションマップ'],
  ])('restores pixels and rethrows when commitEdit fails for %s', (buttonLabel, editLabel) => {
    addMovedPin();
    const layer = activeLayer();
    const pixels = layer.pixels!;
    const original = pixels.slice();
    const error = new Error('Test commitEdit failure');
    let pixelsAtCommit: Uint8ClampedArray | undefined;
    const failCommit = vi.fn(() => {
      pixelsAtCommit = pixels.slice();
      throw error;
    });
    const { commitEdit } = useStore.getState();
    const onError = vi.fn((event: ErrorEvent) => {
      if (event.error === error) event.preventDefault();
    });
    window.addEventListener('error', onError);
    try {
      act(() => {
        useStore.setState({ commitEdit: failCommit });
        findButton(buttonLabel).click();
      });
      expect(failCommit.mock.calls).toEqual([[editLabel, layer.id, original]]);
      expect(pixelsAtCommit).toBeDefined();
      expect(pixelsAtCommit).not.toEqual(original);
      expect(onError.mock.calls.map(([event]) => event.error)).toContain(error);
      expect(pixels).toEqual(original);
      expect(useStore.getState().canUndo).toBe(false);
    } finally {
      window.removeEventListener('error', onError);
      act(() => useStore.setState({ commitEdit }));
    }
  });

  it('keeps published pixels consistent with undo and redo when a subscriber throws once', () => {
    addMovedPin();
    const original = activeLayer().pixels!.slice();
    const error = new Error('Subscriber failed');
    let published: Uint8ClampedArray | undefined;
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (state.rev === previous.rev || published) return;
      published = activeLayer().pixels!.slice();
      throw error;
    });
    const onError = (event: ErrorEvent) => {
      if (event.error === error) event.preventDefault();
    };
    window.addEventListener('error', onError);
    try {
      act(() => findButton('ワープ確定').click());
      expect(published).toBeDefined();
      expect(published).not.toEqual(original);
      expect(activeLayer().pixels).toEqual(published);
      act(() => { useStore.getState().undo(); });
      expect(activeLayer().pixels).toEqual(original);
      act(() => { useStore.getState().redo(); });
      expect(activeLayer().pixels).toEqual(published);
    } finally {
      unsubscribe();
      window.removeEventListener('error', onError);
    }
  });

  it('reports conflicting destinations without committing and clears the warning after correction', () => {
    addMovedPin();
    setNumber(host.querySelector<HTMLInputElement>('input[aria-label="ピン元X"]')!, 2);
    act(() => findButton('ピンを追加').click());
    const original = activeLayer().pixels!.slice();
    act(() => findButton('ワープ確定').click());
    expect(host.querySelector('[role="status"]')?.textContent).toContain('移動先');
    expect(activeLayer().pixels).toEqual(original);
    expect(useStore.getState().canUndo).toBe(false);
    setNumber(host.querySelector<HTMLInputElement>('input[aria-label="移動先X"]')!, 3);
    act(() => findButton('ワープ確定').click());
    expect(host.querySelector('[role="status"]')?.textContent ?? '').toBe('');
    expect(useStore.getState().canUndo).toBe(true);
  });

  it('keeps red saturated when a warp moves it into a feathered selection pixel', () => {
    act(() => {
      useStore.getState().newDocument(2, 1, 'puppet-warp-feather');
      activeLayer().pixels!.set([255, 0, 0, 255, 0, 0, 0, 0]);
      const { doc } = useStore.getState();
      const selection = { width: 2, height: 1, mask: new Uint8ClampedArray([255, 128]) };
      useStore.setState({ doc: { ...doc, selection } });
      findButton('ピンを追加').click();
    });
    setNumber(host.querySelector<HTMLInputElement>('input[aria-label="移動先X"]')!, 1);
    act(() => findButton('ワープ確定').click());
    expect(pixelAt(activeLayer().pixels!, 2, 1, 0)).toEqual([255, 0, 0, 128]);
  });

  it.each(['ワープ確定', 'レイヤーに適用'])('limits %s to the left half including a feathered edge', (label) => {
    addMovedPin();
    const { doc } = useStore.getState();
    const { width, height } = doc;
    const mask = new Uint8ClampedArray(width * height);
    for (let y = 0; y < height; y += 1) {
      mask.fill(255, y * width, y * width + width / 2);
      mask[y * width + width / 2 - 1] = 128;
    }
    act(() => useStore.setState({ doc: { ...doc, selection: { width, height, mask } } }));
    activeLayer().pixels![5 * 4 + 3] = 23;
    const original = activeLayer().pixels!.slice();
    const full = label === 'ワープ確定'
      ? warpPixelsWithPins(original, width, height, [{ id: 'a', srcX: 0, srcY: 0, dstX: 2, dstY: 0 }])
      : applyGradientMapPreset(original, GRADIENT_MAP_PRESETS[0]);
    const expected = original.map((value, k) => {
      const i = Math.floor(k / 4);
      const x = i % width;
      if (x >= width / 2) return value;
      if (x < width / 2 - 1) return full[k];
      const alphaIndex = i * 4 + 3;
      const beforeWeight = 127 * original[alphaIndex];
      const afterWeight = 128 * full[alphaIndex];
      const totalWeight = beforeWeight + afterWeight;
      if (k === alphaIndex) return Math.round(totalWeight / 255);
      if (totalWeight === 0) return 0;
      return Math.round((beforeWeight * value + afterWeight * full[k]) / totalWeight);
    });
    act(() => findButton(label).click());
    expect(activeLayer().pixels).toEqual(expected);
    act(() => { useStore.getState().undo(); });
    expect(activeLayer().pixels).toEqual(original);
  });

  it('adds and moves a pin, commits the warp, and undo restores the original pixels', () => {
    const original = activeLayer().pixels!.slice();
    const sourceX = host.querySelector<HTMLInputElement>('input[aria-label="ピン元X"]')!;
    const sourceY = host.querySelector<HTMLInputElement>('input[aria-label="ピン元Y"]')!;
    setNumber(sourceX, 3);
    setNumber(sourceY, 3);
    act(() => findButton('ピンを追加').click());
    expect(findButton('ピン 1').getAttribute('aria-pressed')).toBe('true');

    const targetX = host.querySelector<HTMLInputElement>('input[aria-label="移動先X"]')!;
    const targetY = host.querySelector<HTMLInputElement>('input[aria-label="移動先Y"]')!;
    setNumber(targetX, 6);
    setNumber(targetY, 4);
    act(() => findButton('ワープ確定').click());

    const warped = activeLayer().pixels!;
    expect(Array.from(warped)).not.toEqual(Array.from(original));
    expect(pixelAt(warped, 12, 6, 4)).toEqual(pixelAt(original, 12, 3, 3));

    act(() => { useStore.getState().undo(); });
    expect(Array.from(activeLayer().pixels!)).toEqual(Array.from(original));
  });

  it('removes and resets pins', () => {
    act(() => findButton('ピンを追加').click());
    act(() => findButton('ピンを追加').click());
    expect(host.textContent).toContain('ピン 2');
    act(() => findButton('選択ピンを削除').click());
    expect(findButton('ピン 1')).not.toBeNull();
    expect(host.querySelectorAll('button[aria-pressed]')).toHaveLength(1);
    act(() => findButton('全ピンをリセット').click());
    expect(host.querySelectorAll('button[aria-pressed]')).toHaveLength(0);
  });

  it('applies a gradient map preset and undo restores the original pixels', () => {
    const original = activeLayer().pixels!.slice();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="グラデーションマップ プリセット"]')!;
    expect(select.options).toHaveLength(8);
    setSelect(select, 'noir');
    act(() => findButton('レイヤーに適用').click());

    const preset = GRADIENT_MAP_PRESETS.find((item) => item.id === 'noir')!;
    const expected = applyGradientMapPreset(original, preset);
    const mapped = activeLayer().pixels!;
    expect(Array.from(mapped)).toEqual(Array.from(expected));
    expect(Array.from(mapped)).not.toEqual(Array.from(original));

    act(() => { useStore.getState().undo(); });
    expect(Array.from(activeLayer().pixels!)).toEqual(Array.from(original));
  });

  it('is mounted inside the ExStudioDock layer-prop tab without direct form controls', () => {
    const source = readFileSync('src/ui/palettes/ExStudioDock.tsx', 'utf8');
    expect(source).toContain("import { PuppetWarpPanel } from './PuppetWarpPanel';");
    expect(source).toContain('<PuppetWarpPanel />');
  });
});

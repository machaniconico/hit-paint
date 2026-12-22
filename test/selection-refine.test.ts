import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '../src/App';
import { activeLayer } from '../src/core/document';
import { SelectionOptions } from '../src/ui/palettes/SelectionOptions';
import { LayerControls } from '../src/ui/palettes/LayerControls';
import {
  borderSelection, expandToSimilarColor, featherSelection, growContiguousColor, growSelection,
  isEmpty, rectSelection, selectAll, selectionFromLayerAlpha, shrinkSelection, smoothSelection,
  strokeSelectionMask, translateSelection,
} from '../src/tools/selection';
import { ellipseMask, polygonMask, rectMask, singleColMask, singleRowMask } from '../src/tools/marquee';
import { selectionMaskFromColor } from '../src/tools/magic-wand';
import { marqueeDrag } from '../src/ui/selection-gesture-helpers';
import { useStore } from '../src/state/store';

const pixels = (...red: number[]) => new Uint8ClampedArray(red.flatMap(r => [r, 0, 0, 255]));
const fractional = (mask: Uint8ClampedArray) => mask.some(v => v > 0 && v < 255);
const dot = rectSelection(9, 9, 4, 4, 5, 5);

describe('selection refinement', () => {
  it('uses a disk at radius two and preserves soft extrema', () => {
    const seed = { ...dot, mask: dot.mask.map(v => v && 120) };
    const grown = growSelection(seed, 2);
    expect(grown.mask.filter(Boolean)).toHaveLength(13);
    expect(grown.mask[4 * 9 + 6]).toBe(120);
    expect(grown.mask[6 * 9 + 6]).toBe(0);
    expect(shrinkSelection(grown, 2)).toEqual(seed);
    expect(isEmpty(shrinkSelection(selectAll(3, 3), 2))).toBe(true);
  });

  it('feathers beyond a single box pass and leaves the source intact', () => {
    const result = featherSelection(dot, 1);
    expect(result.mask[42]).toBeGreaterThan(0);
    expect(result.mask[42]).toBeLessThan(result.mask[41]);
    expect(result.mask[38]).toBe(result.mask[42]);
    expect(dot.mask[40]).toBe(255);
  });

  it('smooths specks and holes and outlines only the boundary', () => {
    expect(isEmpty(smoothSelection(dot, 1))).toBe(true);
    expect(smoothSelection(selectAll(2, 2), 3)).toEqual(selectAll(2, 2));
    const square = rectSelection(9, 9, 2, 2, 7, 7);
    const ring = borderSelection(square, 2);
    expect([ring.mask[40], ring.mask[38], ring.mask[37], ring.mask[36]]).toEqual([0, 255, 255, 0]);
    square.mask[40] = 0;
    expect(smoothSelection(square, 1).mask[40]).toBe(255);
    expect(square.mask[40]).toBe(0);
  });

  it('clips translation on each axis without row wrap and extracts exact alpha', () => {
    const sel = selectionFromLayerAlpha(new Uint8ClampedArray([1,2,3,10, 4,5,6,88, 0,0,0,77, 0,0,0,255]), 2, 2);
    expect([...sel.mask]).toEqual([10,88,77,255]);
    expect([...translateSelection(sel, -1, 1).mask]).toEqual([0,0,88,0]);
    expect([...translateSelection(sel, 1, -1).mask]).toEqual([0,77,0,0]);
    expect(isEmpty(translateSelection(sel, 2, 0))).toBe(true);
  });

  it('matches original colors globally or across four-connected pixels only', () => {
    const src = pixels(10, 12, 14, 10, 90, 89);
    const sel = rectSelection(6, 1, 0, 0, 1, 1);
    expect([...growContiguousColor(src, sel, 2).mask]).toEqual([255,255,0,0,0,0]);
    sel.mask[5] = 255;
    expect([...expandToSimilarColor(src, sel, 2).mask]).toEqual([255,255,0,255,255,255]);
    expect([...sel.mask]).toEqual([255,0,0,0,0,255]);
    sel.mask.fill(0);
    expect(isEmpty(expandToSimilarColor(src, sel, 255))).toBe(true);
    expect(isEmpty(growContiguousColor(src, sel, 255))).toBe(true);
  });

  it.each(['inside', 'outside', 'center'] as const)('strokes %s using source-over', location => {
    const src = new Uint8ClampedArray(9 * 9 * 4);
    strokeSelectionMask(src, 9, 9, dot, location === 'center' ? 2 : 1, { r: 220, g: 10, b: 5, a: 128 }, location);
    const alpha = selectionFromLayerAlpha(src, 9, 9).mask;
    expect(alpha[40]).toBe(location === 'outside' ? 0 : 128);
    expect(alpha[39]).toBe(location === 'inside' ? 0 : 128);
    expect(alpha[38]).toBe(0);
  });
});

describe('marquee and wand sampling', () => {
  it('supports fractional edge coverage and clipped rows/columns', () => {
    const aa = { antiAlias: true };
    expect(fractional(ellipseMask(8, 8, { cx: 4, cy: 4, rx: 3, ry: 3 }, aa))).toBe(true);
    expect(fractional(polygonMask(8, 8, [{x:0,y:0},{x:7,y:0},{x:0,y:7}], aa))).toBe(true);
    expect(fractional(rectMask(8, 8, {x:1,y:1,rw:4,rh:4}, {feather:1}))).toBe(true);
    expect([...singleRowMask(3, 2, 1)]).toEqual([0,0,0,255,255,255]);
    expect([...singleColMask(3, 2, 0)]).toEqual([255,0,0,255,0,0]);
    expect(singleRowMask(3, 2, -1).some(Boolean)).toBe(false);
    expect(singleColMask(3, 2, 3).some(Boolean)).toBe(false);
  });

  it('averages a clipped seed neighborhood and antialiases the match edge', () => {
    const src = pixels(0, 60, 30, 90, 0);
    const options = { tolerance: 0, contiguous: false };
    expect([...selectionMaskFromColor(src, 5, 1, 0, 0, { ...options, sampleSize: 3 })]).toEqual([0,0,255,0,0]);
    expect([...selectionMaskFromColor(src, 5, 1, 0, 0, { ...options, sampleSize: 5 })]).toEqual([0,0,255,0,0]);
    expect(fractional(selectionMaskFromColor(src, 5, 1, 0, 0, { ...options, antiAlias: true }))).toBe(true);
  });

  it('uses fixed dimensions on click and a fixed ratio in reverse drags', () => {
    const options = useStore.getState().selectionOptions;
    const keys = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
    const start = { x: 10, y: 10 };
    const fixed = marqueeDrag(start, keys, { ...options, marqueeStyle: 'fixed-size', fixedWidth: 8, fixedHeight: 3 });
    expect(fixed(start, keys, false)).toEqual({ startX: 10, startY: 10, lastX: 18, lastY: 13 });
    const ratio = marqueeDrag(start, keys, { ...options, marqueeStyle: 'fixed-ratio', ratioWidth: 2, ratioHeight: 1 });
    expect(ratio({ x: 8, y: 7 }, keys, false)).toEqual({ startX: 10, startY: 10, lastX: 4, lastY: 7 });
  });

  it('keeps a raw anchor through constrained, centered and Space drags', () => {
    const options = useStore.getState().selectionOptions;
    const keys = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
    const drag = marqueeDrag({ x: 10, y: 10 }, keys, options);
    const held = { ...keys, altKey: true, shiftKey: true };
    expect(drag({ x: 12, y: 14 }, held, false)).toEqual({ startX: 6, startY: 6, lastX: 14, lastY: 14 });
    expect(drag({ x: 15, y: 15 }, held, true)).toEqual({ startX: 9, startY: 7, lastX: 17, lastY: 15 });
    expect(drag({ x: 15, y: 15 }, keys, false)).toEqual({ startX: 13, startY: 11, lastX: 15, lastY: 15 });
  });
});

describe('selection controls', () => {
  const state = useStore.getState;
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    state().newDocument(8, 8);
    state().setSelectionOptions(useStore.getInitialState().selectionOptions);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('replaces Ctrl+A with the wand sample when clicking inside the selection', async () => {
    const context = new Proxy({} as Record<string, unknown>, {
      get: (target, key: string) => target[key] ??= vi.fn(),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    activeLayer(state().doc)!.pixels!.set([255, 0, 0, 255], 4 * 18);
    act(() => root.render(createElement(App)));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector('.menu-popover')).not.toBeNull();
    act(() => {
      state().setTool('magic-wand');
      state().setViewport({ panX: 0, panY: 0, zoom: 1, rotation: 0 });
    });
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
    });
    expect(state().doc.selection).toEqual(selectAll(8, 8));
    const canvas = host.querySelector('.stage canvas')!;
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => {
        canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: 2, clientY: 2 }));
      });
    }
    expect(state().doc.selection).toEqual(rectSelection(8, 8, 2, 2, 3, 3));
  });

  it('clears the selection on Ctrl+click of an empty layer and allows reselect', () => {
    state().selectAllArea();
    act(() => root.render(createElement(LayerControls)));
    act(() => {
      host.querySelector('.layer.active')!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    });
    expect(state().doc.selection).toBeNull();
    act(() => state().reselect());
    expect(state().doc.selection).toEqual(selectAll(8, 8));
  });

  it('commits valid fixed widths while typing and clamps on Enter or blur', () => {
    state().setTool('select-rect');
    state().setSelectionOptions({ marqueeStyle: 'fixed-size', fixedWidth: 100 });
    act(() => root.render(createElement(SelectionOptions)));
    const width = host.querySelectorAll<HTMLInputElement>('input[type=number]')[1];
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(width, value);
      width.dispatchEvent(new Event('input', { bubbles: true }));
    });
    width.focus();
    type('');
    expect(width.value).toBe('');
    expect(state().selectionOptions.fixedWidth).toBe(100);
    type(width.value + '5');
    type(width.value + '0');
    expect(document.activeElement).toBe(width);
    expect(width.value).toBe('50');
    expect(state().selectionOptions.fixedWidth).toBe(50);
    type('50000');
    expect(width.value).toBe('50000');
    expect(state().selectionOptions.fixedWidth).toBe(50);
    act(() => { width.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(state().selectionOptions.fixedWidth).toBe(32768);
    expect(width.value).toBe('32768');
    act(() => state().setSelectionOptions({ fixedWidth: 24 }));
    expect(width.value).toBe('24');
    width.focus();
    type('0');
    expect(width.value).toBe('0');
    expect(state().selectionOptions.fixedWidth).toBe(24);
    act(() => width.blur());
    expect(state().selectionOptions.fixedWidth).toBe(1);
    expect(width.value).toBe('1');
  });
});

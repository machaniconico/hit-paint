import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLayer } from '../src/core/document';
import { deserializeHitbook, serializeHitbook } from '../src/io/hitbook';
import { deserializeProject, serializeProject } from '../src/io/project';
import { useStore } from '../src/state/store';
import { computeColorRangeMask, type ColorRangePreset } from '../src/tools/color-range';
import { refineSelectionMask } from '../src/tools/select-and-mask';
import { rectSelection } from '../src/tools/selection-core';
import { selectionBounds, transformSelectionMask } from '../src/tools/selection-transform';
import ColorRangeDialog from '../src/ui/dialogs/ColorRangeDialog';
import { previewFrame } from '../src/ui/dialogs/SelectionControls';
import SelectAndMaskDialog from '../src/ui/dialogs/SelectAndMaskDialog';
import SaveLoadSelectionDialog from '../src/ui/dialogs/SaveLoadSelectionDialog';
import SelectionTransformOverlay from '../src/ui/SelectionTransformOverlay';
import SelectionOptionsBar from '../src/ui/SelectionOptionsBar';
import { FileMenus } from '../src/ui/FileMenus';

const state = useStore.getState;
const bytes = (...v: number[]) => new Uint8ClampedArray(v);
const red = { r: 255, g: 0, b: 0, a: 255 };
const blue = { r: 0, g: 0, b: 255, a: 255 };
const gray = (v: number) => [v, v, v, 255];

describe('color range', () => {
  const pixels = bytes(255,0,0,255, 225,0,0,255, 0,0,255,255, 255,0,0,0);
  it('combines soft samples and exclusions and inverts final coverage', () => {
    const options = { preset: 'sampled' as const, samples: [red], fuzziness: 0 };
    expect(computeColorRangeMask(pixels,4,1,options)).toEqual(bytes(255,0,0,0));
    const soft = computeColorRangeMask(pixels,4,1,{ ...options, fuzziness: 80 });
    expect(soft[1]).toBeGreaterThan(0);
    expect(soft[1]).toBeLessThan(255);
    const both = { ...options, samples: [red, blue] };
    expect(computeColorRangeMask(pixels,4,1,both)).toEqual(bytes(255,0,255,0));
    expect(computeColorRangeMask(pixels,4,1,{ ...both, excludedSamples: [red], invert: true }))
      .toEqual(bytes(255,255,0,255));
    expect(computeColorRangeMask(pixels,4,1,{ ...options, preset: 'opacity' })).toEqual(bytes(255,255,255,0));
  });
  it('separates the six hue sectors and three tonal bands', () => {
    const wheel = bytes(255,0,0,255, 255,255,0,255, 0,255,0,255, 0,255,255,255, 0,0,255,255, 255,0,255,255);
    const check = (input: Uint8ClampedArray, presets: ColorRangePreset[]) => presets.forEach((preset, i) => {
      const mask = computeColorRangeMask(input,presets.length,1,{ preset, fuzziness: 40 });
      expect([...mask]).toEqual(presets.map((_, j) => i === j ? 255 : 0));
    });
    check(wheel, ['reds','yellows','greens','cyans','blues','magentas']);
    check(bytes(...gray(0), ...gray(128), ...gray(255)), ['shadows','midtones','highlights']);
  });
  it('bounds reads, handles missing samples and empty images', () => {
    const opts = { preset: 'sampled' as const, fuzziness: 80 };
    expect(computeColorRangeMask(pixels, 1, 1, opts)).toEqual(bytes(0));
    expect(computeColorRangeMask(pixels, 0, 1, opts)).toHaveLength(0);
    expect(computeColorRangeMask(bytes(), 2, 1, opts)).toEqual(bytes(0,0));
  });
});

describe('refine selection', () => {
  const neutral = { edgeRadius: 0, smooth: 0, feather: 0, contrast: 0, shiftEdge: 0 };
  it('fits the soft boundary to a sharp luminance edge', () => {
    const source = bytes(...[0,0,0,0,255,255,255,255].flatMap(gray));
    const mask = bytes(0,0,32,105,150,223,255,255);
    const refined = refineSelectionMask(source, mask, 8, 1, { ...neutral, edgeRadius: 3 });
    expect(refined[3]).toBeLessThan(80);
    expect(refined[4]).toBeGreaterThan(175);
    expect(refineSelectionMask(source, mask, 8, 1, neutral)).toEqual(mask);
    expect(mask[3]).toBe(105);
  });
  it('smooths specks, feathers edges, hardens soft values and shifts in both directions', () => {
    const mask = rectSelection(9,9,3,3,6,6).mask;
    const run = (p: Partial<typeof neutral>) => refineSelectionMask(bytes(),mask,9,9,{ ...neutral, ...p });
    mask[10] = 255;
    expect(run({ smooth: 1 })[10]).toBe(0);
    mask[10] = 0;
    expect(run({ feather: 1 })[38]).toBeGreaterThan(0);
    expect(run({ feather: 1 })[39]).toBeLessThan(255);
    expect(run({ shiftEdge: 20 })[38]).toBe(255);
    expect(run({ shiftEdge: -20 })[39]).toBe(0);
    mask[39] = 180;
    expect(run({ contrast: 50 })[39]).toBeGreaterThan(180);
    expect(refineSelectionMask(bytes(),mask,9,9,{ ...neutral, invert: true })[39]).toBe(75);
  });
  it('previews a five-pixel shift as half a pixel at 10% scale', () => {
    const width = 6400, height = 10;
    const data = new Uint8ClampedArray(width * height * 4);
    const mask = rectSelection(width, height, 0, 0, 3200, height).mask;
    const params = { ...neutral, shiftEdge: 100 };
    const full = refineSelectionMask(data, mask, width, height, params);
    expect(full.indexOf(0)).toBe(3205);
    const frame = previewFrame({ width, height, data }, mask);
    expect(frame.scale).toBe(0.1);
    const preview = refineSelectionMask(frame.data, frame.mask!, frame.width, frame.height, params, frame.scale);
    expect(preview.slice(319, 322)).toEqual(bytes(255, 128, 0));
  });
  it('preserves uniform masks and handles zero area', () => {
    for (const v of [0,255]) {
      const m = bytes(v,v,v);
      expect(refineSelectionMask(bytes(),m,3,1,{ ...neutral, feather: 12, shiftEdge: -50 })).toEqual(m);
    }
    expect(refineSelectionMask(bytes(),bytes(),0,0,neutral)).toHaveLength(0);
  });
});

describe('inverse affine sampling', () => {
  const sel = rectSelection(7,7,4,3,5,4);
  const identity = { cx: 3, cy: 3, tx: 0, ty: 0, rotationRad: 0, scaleX: 1, scaleY: 1 };
  const run = (patch: Partial<typeof identity>) => transformSelectionMask(sel, { ...identity, ...patch });
  it('copies, translates and clips without wrapping', () => {
    expect(run({})).toEqual(sel);
    expect(run({}).mask).not.toBe(sel.mask);
    expect(selectionBounds(run({ tx: -2, ty: 2 }))).toEqual({ x: 2, y: 5, w: 1, h: 1 });
    expect(selectionBounds(run({ tx: 3 }))).toBeNull();
  });
  it('rotates clockwise, scales around the pivot and interpolates fractions', () => {
    expect(selectionBounds(run({ rotationRad: Math.PI/2 }))).toEqual({ x: 3, y: 4, w: 1, h: 1 });
    expect(run({ scaleX: 2, scaleY: 2 }).mask[26]).toBe(255);
    expect(run({ tx: .5 }).mask.slice(25,27)).toEqual(bytes(128,128));
  });
});

beforeEach(() => state().newDocument(8,8));
describe('saved selections', () => {
  it('opens a hitbook page without saved selections', () => {
    const { book } = deserializeHitbook(serializeHitbook(state().project).archive);
    expect(book.pages[0].savedSelections).toBeUndefined();
  });
  it.each(['raw/STORE', 'raw/Deflate', 'png/STORE'] as const)('round-trips saved channels through %s', codec => {
    const sel = rectSelection(8,8,0,0,3,3);
    sel.mask[0] = 84;
    state().setSelection(sel);
    state().saveSelection('髪');
    state().setSelection(rectSelection(8,8,3,3,6,6));
    state().saveSelection('顔');
    state().clearSelection();
    const original = state().project;
    expect(original.pages[0].savedSelections).toHaveLength(2);
    const { book, damagedPages } = deserializeHitbook(serializeHitbook(original, { codec }).archive);
    expect(damagedPages).toEqual([]);
    expect(book.pages[0].selection).toBeNull();
    expect(book.pages[0].savedSelections).toEqual(original.pages[0].savedSelections);
  });
  it.each(['resize', 'crop'] as const)('round-trips saved channels after %s and restores them on undo', operation => {
    const selection = rectSelection(8, 8, 2, 2, 3, 3);
    selection.mask[0] = 84;
    selection.mask[2 * 8 + 2] = 173;
    state().setSelection(selection);
    state().saveSelection('髪');
    const [original] = state().doc.savedSelections!;
    const originalMask = original.mask.slice();

    const size = operation === 'resize' ? 10 : 4;
    const expectedMask = new Uint8ClampedArray(size * size);
    if (operation === 'resize') {
      state().resizeCanvasTo(10, 10, 'center');
      expectedMask[10 + 1] = 84;
      expectedMask[3 * 10 + 3] = 173;
    } else {
      state().setSelection(rectSelection(8, 8, 2, 2, 6, 6));
      state().cropToSelection();
      expectedMask[0] = 173;
    }

    const expected = { ...original, width: size, height: size, mask: expectedMask };
    const { book, damagedPages } = deserializeHitbook(serializeHitbook(state().project).archive);
    expect(damagedPages).toEqual([]);
    expect(book.pages[0].savedSelections).toEqual([expected]);

    state().loadSelection(original.id);
    expect(state().doc.selection).toEqual({ width: size, height: size, mask: expectedMask });
    state().undo(); // Load selection
    state().undo(); // Geometry change
    expect(state().doc).toMatchObject({ width: 8, height: 8 });
    expect(state().doc.savedSelections).toEqual([{ ...original, mask: originalMask }]);
    state().redo();
    expect(state().doc.savedSelections).toEqual([expected]);
  });
  it('deep copies, serializes like the active mask, loads with invert and undo, then deletes', () => {
    expect(deserializeProject(serializeProject(state().doc)).savedSelections).toBeUndefined();
    const sel = rectSelection(8,8,0,0,3,3);
    sel.mask[0] = 84;
    state().setSelection(sel);
    state().saveSelection('髪');
    const [saved] = state().doc.savedSelections!;
    expect(saved.mask).not.toBe(sel.mask);
    const json = serializeProject(state().doc);
    expect(JSON.parse(json).savedSelections[0].mask).toBe(JSON.parse(json).selection.mask);
    expect(deserializeProject(json).savedSelections).toEqual([saved]);
    state().clearSelection();
    state().loadSelection(saved.id, 'replace', true);
    expect(state().doc.selection!.mask[0]).toBe(171);
    state().undo();
    expect(state().doc.selection).toBeNull();
    state().deleteSavedSelection(saved.id);
    expect(state().doc.savedSelections).toEqual([]);
  });
  it.each([['replace', [0,255,255]], ['add', [255,255,255]], ['subtract', [255,0,0]], ['intersect', [0,255,0]]] as const)
    ('combines channels on save and load with %s', (mode, expected) => {
      const a = rectSelection(8,8,0,0,2,1), b = rectSelection(8,8,1,0,3,1);
      state().setSelection(a);
      state().saveSelection('a');
      const id = state().doc.savedSelections![0].id;
      state().setSelection(b);
      state().saveSelection('b');
      state().saveSelection('combined', id, mode);
      const [combined, second] = state().doc.savedSelections!;
      expect([...combined.mask.slice(0,3)]).toEqual(expected);
      state().setSelection(a);
      state().loadSelection(second.id, mode);
      expect(state().doc.selection!.mask).toEqual(combined.mask);
    });
  it('ignores liquify during Quick Mask', async () => {
    state().setTool('liquify');
    await state().toggleQuickMaskMode();
    const pixels = activeLayer(state().doc)!.pixels!;
    pixels.set(gray(88));
    const before = pixels.slice();
    state().beginStroke({ x: 0, y: 0, pressure: 1, t: 0 });
    expect(state().isStroking).toBe(false);
    state().extendStroke({ x: 4, y: 4, pressure: 1, t: 1 });
    state().endStroke();
    expect(pixels).toEqual(before);
    await state().toggleQuickMaskMode();
  });
});

describe('Phase 3 UI', () => {
  let root: Root, host: HTMLElement;
  const close = vi.fn();
  const submit = () => act(() => document.querySelector<HTMLButtonElement>('dialog button[type=submit]')!.click());
  const key = (key: string, modifiers = {}) => act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, ...modifiers, cancelable: true }));
  });
  const select = (value: string) => act(() => {
    const field = document.querySelector<HTMLSelectElement>('dialog section select')!;
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      createImageData: (w: number, h: number) => new ImageData(w,h), putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    close.mockClear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    activeLayer(state().doc)!.pixels!.fill(255);
    activeLayer(state().doc)!.pixels!.set([255,0,0,255]);
    state().setSelection(rectSelection(8,8,0,0,4,4));
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('samples the source on the preview and commits a color range with undo', () => {
    const original = state().doc.selection;
    act(() => root.render(createElement(ColorRangeDialog, { close })));
    const canvas = document.querySelector<HTMLCanvasElement>('dialog canvas')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0,0,80,80));
    const sample = (clientX: number, modifiers = {}) => act(() => {
      canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY: 1, ...modifiers }));
    });
    sample(1);
    sample(15, { shiftKey: true });
    sample(15, { altKey: true });
    expect(document.querySelectorAll('.sample-row span')).toHaveLength(3);
    expect(state().doc.selection).toBe(original);
    submit();
    expect(state().doc.selection!.mask.slice(0,2)).toEqual(bytes(255,0));
    expect(close).toHaveBeenCalledOnce();
    act(() => state().undo());
    expect(state().doc.selection).toBe(original);
  });
  it.each(['selection','layer-mask','new-layer','new-layer-with-mask'])('commits %s in a single undo step', output => {
    const before = state().doc;
    act(() => root.render(createElement(SelectAndMaskDialog, { close })));
    expect(document.querySelectorAll('dialog input[type=range]')).toHaveLength(5);
    expect(document.querySelectorAll('.selection-preview option')).toHaveLength(6);
    select(output);
    act(() => document.querySelector<HTMLInputElement>('dialog input[type=checkbox]')!.click());
    submit();
    const current = state().doc, layer = activeLayer(current)!;
    if (output === 'selection') expect(current.selection!.mask[0]).toBe(0);
    else {
      expect(current.selection).toBe(before.selection);
      expect(current.layers.length).toBe(before.layers.length + Number(output.startsWith('new-layer')));
      if (output === 'new-layer') {
        expect(layer.pixels![3]).toBe(0);
        expect(layer.pixels![31]).toBe(255);
      } else {
        expect(layer.mask![0]).toBe(0);
        expect(layer.mask![7]).toBe(255);
        expect(layer.pixels![3]).toBe(255);
      }
    }
    act(() => state().undo());
    expect(state().doc.layers).toEqual(before.layers);
    expect(state().doc.selection).toEqual(before.selection);
    act(() => state().redo());
    expect(state().doc.layers).toEqual(current.layers);
  });
  it('saves and restores by name through the dialogs', () => {
    act(() => root.render(createElement(SaveLoadSelectionDialog, { mode: 'save', close })));
    const input = document.querySelector('dialog input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'輪郭');
      input.dispatchEvent(new Event('input',{ bubbles: true }));
    });
    submit();
    expect(state().doc.savedSelections![0].name).toBe('輪郭');
    act(() => {
      state().clearSelection();
      root.render(createElement(SaveLoadSelectionDialog, { key: 'load', mode: 'load', close }));
    });
    submit();
    expect(state().doc.selection!.mask[0]).toBe(255);
  });
  it.each(['Enter','Escape'])('translates a preview and handles %s', action => {
    state().setViewport({ zoom: 2, rotation: 0, panX: 15, panY: 10 });
    const original = state().doc.selection;
    act(() => root.render(createElement(SelectionTransformOverlay, { close })));
    expect(document.querySelectorAll('[data-handle]')).toHaveLength(9);
    const box = document.querySelector('.transform-box')!;
    for (const [type, x] of [['pointerdown',17], ['pointermove',21], ['pointerup',21]] as const) {
      act(() => { box.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 12 })); });
    }
    expect(state().doc.selection).toBe(original);
    key(action);
    expect(close).toHaveBeenCalledOnce();
    if (action === 'Enter') {
      expect(selectionBounds(state().doc.selection!)!.x).toBe(2);
      act(() => state().undo());
    }
    expect(state().doc.selection).toBe(original);
  });
  it('leaves Ctrl and Meta zoom and arrow shortcuts available during transforms', () => {
    act(() => root.render(createElement(SelectionTransformOverlay, { close })));
    for (const modifier of ['ctrlKey', 'metaKey']) {
      for (const key of ['+', '-', 'ArrowRight']) {
        const event = new KeyboardEvent('keydown', { key, [modifier]: true, cancelable: true });
        act(() => { window.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(false);
      }
    }
  });
  it('anchors an edge, scales proportionally from center, and snaps rotation', () => {
    state().setViewport({ zoom: 1, rotation: 0, panX: 0, panY: 0 });
    const original = state().doc.selection!;
    act(() => root.render(createElement(SelectionTransformOverlay, { close })));
    function drag(id: string, sx: number, sy: number, x: number, y: number, shiftKey = false, altKey = false) {
      const handle = document.querySelector('[data-handle="' + id + '"]')!;
      for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
        act(() => {
          handle.dispatchEvent(new MouseEvent(type, { bubbles: true, shiftKey, altKey,
            clientX: type === 'pointerdown' ? sx : x, clientY: type === 'pointerdown' ? sy : y }));
        });
      }
    }
    drag('e', 4, 2, 6, 2);
    const box = document.querySelector<HTMLElement>('.transform-box')!;
    expect(box.style.width).toBe('6px');
    expect(box.style.height).toBe('4px');
    drag('se', 6, 4, 9, 4, true, true);
    expect(box.style.width).toBe('12px');
    expect(box.style.height).toBe('8px');
    drag('rotate', 3, -30, 35, 3, true);
    key('Enter');
    expect(state().doc.selection).toEqual(transformSelectionMask(original, {
      cx: 1.5, cy: 1.5, tx: 1, ty: 0, rotationRad: Math.PI / 2, scaleX: 3, scaleY: 2,
    }));
  });
  it('samples by keyboard and clears the draft without committing', () => {
    const before = state().doc.selection;
    act(() => root.render(createElement(ColorRangeDialog, { close })));
    const canvas = document.querySelector<HTMLCanvasElement>('dialog canvas')!;
    act(() => canvas.focus());
    for (const key of ['ArrowLeft', 'Enter']) {
      act(() => { canvas.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
    }
    expect(document.querySelectorAll('.sample-row span')).toHaveLength(1);
    act(() => document.querySelector<HTMLButtonElement>('dialog section button')!.click());
    expect(document.querySelectorAll('.sample-row span')).toHaveLength(0);
    expect(document.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    expect(state().doc.selection).toBe(before);
  });
  it('opens the lazy dialog from Ctrl+Alt+R and the options bar', async () => {
    act(() => root.render(createElement(FileMenus)));
    key('r', { ctrlKey: true, altKey: true });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(document.querySelector('dialog')?.getAttribute('aria-label')).toBe('選択とマスク');
    act(() => root.render(createElement(SelectionOptionsBar)));
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === '選択とマスク...')!;
    act(() => button.click());
    expect(document.querySelector('dialog')?.getAttribute('aria-label')).toBe('選択とマスク');
  });
});

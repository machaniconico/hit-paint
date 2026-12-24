import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLayer } from '../src/core/document';
import { useStore } from '../src/state/store';
import { PolygonalLasso } from '../src/tools/polygonal-lasso';
import { MagneticLasso } from '../src/tools/magnetic-lasso';
import { QuickSelect } from '../src/tools/quick-select';
import { smoothSelection, borderSelection } from '../src/tools/selection-ops';
import { rectSelection, growSelection, shrinkSelection, featherSelection, translateSelection } from '../src/tools/selection-core';
import { createSelectionSession } from '../src/ui/selection-session';
import { gestureMode } from '../src/ui/selection-gesture-helpers';
import SelectionOptionsBar from '../src/ui/SelectionOptionsBar';
import SelectionModifyDialog from '../src/ui/dialogs/SelectionModifyDialog';
import { FileMenus } from '../src/ui/FileMenus';
import { ShortcutService } from '../src/ui/input/shortcut-service';
import { drawQuickMask } from '../src/ui/canvas-overlays';
import { Canvas } from '../src/ui/Canvas';

const state = useStore.getState;
const at = (x: number, y: number) => ({ x, y, pressure: 1, t: 0 });
const black = { r: 0, g: 0, b: 0, a: 255 };
const white = { r: 255, g: 255, b: 255, a: 255 };
function boundary() {
  const pixels = activeLayer(state().doc)!.pixels!;
  for (let i = 0; i < 400; i++) {
    const value = i % 20 < 10 ? 0 : 255;
    pixels.set([value, value, value, 255], i * 4);
  }
  return pixels;
}
beforeEach(() => {
  state().newDocument(20, 20);
  state().setSelectionOptions(useStore.getInitialState().selectionOptions);
  state().setTool('brush');
  state().setPrimary(white);
  state().setBrush({ size: 2, hardness: 1, flow: 1, opacity: 1 });
});

describe('selection gestures', () => {
  it('snaps the rubber band, removes vertices and closes with AA and feather', () => {
    const path = new PolygonalLasso();
    path.click(at(2, 2));
    path.move(at(12, 3), true);
    expect(path.cursor!.y).toBeCloseTo(2);
    path.click(at(10, 11), true);
    expect(path.vertices[1].x).toBeCloseTo(path.vertices[1].y);
    path.undo();
    expect(path.vertices).toHaveLength(1);
    path.click(at(17, 2));
    path.click(at(2, 17));
    expect(path.click(at(3, 3), false, 2)).toBe(true);
    const aa = path.close(20, 20, { antiAlias: true, feather: 0 })!;
    expect(aa.mask.some(v => v > 0 && v < 255)).toBe(true);
    const soft = path.close(20, 20, { antiAlias: true, feather: 1 })!;
    expect(soft.mask[21]).toBeGreaterThan(aa.mask[21]);
    expect(soft.mask[105]).toBeGreaterThan(200);
  });

  it('snaps to a high contrast Sobel edge and places automatic and manual anchors', () => {
    const path = new MagneticLasso(boundary(), 20, 20, 5, 30, 5);
    path.click(at(6, 2));
    expect(path.vertices[0]).toEqual({ x: 9, y: 2 });
    path.move(at(7, 4));
    expect(path.vertices).toHaveLength(1);
    path.move(at(7, 9));
    expect(path.vertices[1]).toEqual({ x: 9, y: 9 });
    path.click(at(7, 10));
    expect(path.vertices).toHaveLength(3);
    path.undo();
    expect(path.vertices).toHaveLength(2);
  });

  it('grows up to the edge even with a large brush and removes just that region on Alt drag', () => {
    const brush = new QuickSelect(boundary(), 20, 20, 8);
    brush.drag(at(8, 10));
    expect(brush.mask).toEqual(rectSelection(20, 20, 0, 0, 10, 20).mask);
    state().setTool('quick-select');
    state().selectAllArea();
    const session = createSelectionSession(vi.fn());
    const mode = gestureMode({ shiftKey: false, altKey: true, ctrlKey: false, metaKey: false }, state().selectionOptions);
    session.down(at(6, 2), 1, mode, false);
    session.move(at(7, 10), 1, false);
    session.up(at(7, 16), 1);
    expect(state().doc.selection).toEqual(rectSelection(20, 20, 10, 0, 20, 20));
    state().undo();
    expect(state().doc.selection!.mask.every(v => v === 255)).toBe(true);
  });

  it('combines a full row and a column with pixel precision', () => {
    const session = createSelectionSession(vi.fn());
    state().setTool('select-row');
    session.down(at(7, 4.8), 1, 'replace', false);
    expect(state().doc.selection).toEqual(rectSelection(20, 20, 0, 4, 20, 5));
    state().setTool('select-col');
    session.down(at(3.4, 1), 1, 'add', false);
    expect(state().doc.selection!.mask.filter(Boolean)).toHaveLength(39);
    session.down(at(3, 1), 1, 'intersect', false);
    expect(state().doc.selection).toEqual(rectSelection(20, 20, 3, 0, 4, 20));
    session.down(at(3, 1), 1, 'subtract', false);
    expect(state().doc.selection).toBeNull();
  });

  it('keeps W and L and adds both shifted variants', () => {
    const shortcuts = new ShortcutService(() => state().tool, state().setTool);
    for (const [key, shiftKey, tool] of [['w', false, 'magic-wand'], ['l', false, 'select-lasso'],
      ['L', true, 'select-polygon'], ['W', true, 'quick-select']] as const) {
      shortcuts.handleKeyDown({ key, shiftKey });
      shortcuts.handleKeyUp({ key });
      expect(state().tool).toBe(tool);
    }
  });
});

describe('quick mask', () => {
  it('protects layer pixels from cuts and makes Delete an undoable draft clear', async () => {
    const pixels = boundary().slice();
    const layers = state().doc.layers.length;
    state().selectAllArea();
    await state().toggleQuickMaskMode();
    const full = state().quickMaskBuffer!.slice();
    await state().cutSelection();
    await state().cutSelectionToLayer();
    expect(state().doc.layers).toHaveLength(layers);
    expect(state().quickMaskBuffer).toEqual(full);
    expect(state().canUndo).toBe(false);
    await state().deleteSelectionPixels();
    expect(state().quickMaskBuffer!.some(Boolean)).toBe(false);
    expect(state().doc.selection!.mask).toEqual(full);
    expect(activeLayer(state().doc)!.pixels).toEqual(pixels);
    state().undo();
    expect(state().quickMaskBuffer).toEqual(full);
  });

  it('isolates draft undo and redo from a preceding layer stroke and commits once', async () => {
    state().beginStroke(at(3, 3));
    state().extendStroke(at(9, 3));
    state().endStroke();
    const pixels = activeLayer(state().doc)!.pixels!.slice();
    expect(pixels.some(Boolean)).toBe(true);
    await state().toggleQuickMaskMode();
    state().beginStroke(at(5, 5));
    state().extendStroke(at(14, 5));
    state().endStroke();
    const painted = state().quickMaskBuffer!.slice();
    expect(painted.some(Boolean)).toBe(true);
    state().undo();
    expect(state().quickMaskBuffer!.some(Boolean)).toBe(false);
    expect(state().canUndo).toBe(false);
    expect(state().canRedo).toBe(true);
    state().undo();
    expect(activeLayer(state().doc)!.pixels).toEqual(pixels);
    state().redo();
    expect(state().quickMaskBuffer).toEqual(painted);
    await state().toggleQuickMaskMode();
    expect(state().doc.selection!.mask).toEqual(painted);
    state().undo();
    expect(state().doc.selection).toBeNull();
    expect(activeLayer(state().doc)!.pixels).toEqual(pixels);
    state().undo();
    expect(activeLayer(state().doc)!.pixels!.some(Boolean)).toBe(false);
  });

  it('preserves page history on unchanged exits and resets draft stacks', async () => {
    state().selectAllArea();
    await state().toggleQuickMaskMode();
    await state().toggleQuickMaskMode();
    state().undo();
    expect(state().doc.selection).toBeNull();
    await state().toggleQuickMaskMode();
    state().redo();
    expect(state().doc.selection).toBeNull();
    state().fillSelectionWithPrimary();
    state().undo();
    await state().toggleQuickMaskMode();
    expect(state().canUndo).toBe(false);
    expect(state().canRedo).toBe(true);
    await state().toggleQuickMaskMode();
    expect(state().canRedo).toBe(false);
    await state().toggleQuickMaskMode();
    state().redo();
    expect(state().doc.selection!.mask.every(v => v === 255)).toBe(true);
  });

  it('nudges and refines painted coverage and undoes each change independently', async () => {
    await state().toggleQuickMaskMode();
    state().setBrush({ size: 6 });
    state().beginStroke(at(6, 6));
    state().endStroke();
    const painted = { width: 20, height: 20, mask: state().quickMaskBuffer!.slice() };
    state().nudgeSelection(3, 2);
    const moved = translateSelection(painted, 3, 2);
    expect(state().quickMaskBuffer).toEqual(moved.mask);
    for (const [action, transform] of [
      ['growSelectionBy', growSelection], ['shrinkSelectionBy', shrinkSelection],
      ['featherSelectionBy', featherSelection], ['smoothSelectionBy', smoothSelection],
      ['borderSelectionBy', borderSelection],
    ] as const) {
      await state()[action](2);
      expect(state().quickMaskBuffer).toEqual(transform(moved, 2).mask);
      state().undo();
      expect(state().quickMaskBuffer).toEqual(moved.mask);
    }
    state().undo();
    expect(state().quickMaskBuffer).toEqual(painted.mask);
    state().floodFillAt(0, 0);
    expect(state().canRedo).toBe(false);
    state().undo();
    expect(state().quickMaskBuffer).toEqual(painted.mask);
    state().selectAllArea();
    state().clearSelection();
    state().undo();
    expect(state().quickMaskBuffer!.every(v => v === 255)).toBe(true);
    state().undo();
    expect(state().quickMaskBuffer).toEqual(painted.mask);
    expect(state().doc.selection).toBeNull();
  });

  it('paints a private buffer and commits both strokes as one undoable selection', async () => {
    const original = rectSelection(20, 20, 1, 1, 6, 6);
    state().setSelection(original);
    const pixels = boundary().slice();
    await state().toggleQuickMaskMode();
    expect(state().quickMaskBuffer).toEqual(original.mask);
    expect(state().quickMaskBuffer).not.toBe(original.mask);
    state().beginStroke(at(10, 10));
    state().extendStroke(at(16, 10));
    state().endStroke();
    state().setTool('eraser');
    state().beginStroke(at(3, 3));
    state().endStroke();
    expect(state().quickMaskBuffer![213]).toBe(255);
    expect(state().quickMaskBuffer![63]).toBe(0);
    expect(original.mask[63]).toBe(255);
    expect(activeLayer(state().doc)!.pixels).toEqual(pixels);
    const result = state().quickMaskBuffer!.slice();
    await state().toggleQuickMaskMode();
    expect(state().quickMaskMode).toBe(false);
    expect(state().quickMaskBuffer).toBeNull();
    expect(state().doc.selection!.mask).toEqual(result);
    state().undo();
    expect(state().doc.selection).toEqual(original);
    state().redo();
    expect(state().doc.selection!.mask).toEqual(result);
  });

  it('honors opacity, flow and bucket connectivity, and normalizes an empty fill', async () => {
    await state().toggleQuickMaskMode();
    expect(state().quickMaskBuffer!.every(v => v === 0)).toBe(true);
    state().setBrush({ flow: .5, opacity: .5 });
    state().beginStroke(at(5, 5));
    state().endStroke();
    expect(state().quickMaskBuffer![105]).toBe(64);
    state().setFillTolerance(0);
    state().floodFillAt(0, 0);
    expect(state().quickMaskBuffer![0]).toBe(255);
    expect(state().quickMaskBuffer![105]).toBe(64);
    state().setPrimary(black);
    state().fillSelectionWithPrimary();
    await state().toggleQuickMaskMode();
    expect(state().doc.selection).toBeNull();
  });

  it('renders inverse coverage at 45% red and refreshes in-place edits', () => {
    const putImageData = vi.fn();
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ putImageData } as unknown as CanvasRenderingContext2D);
    try {
      const context = { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
      const mask = new Uint8ClampedArray([0, 255]);
      drawQuickMask(context, mask, 2, 1, 0);
      expect([...putImageData.mock.calls[0][0].data]).toEqual([255, 0, 0, 115, 255, 0, 0, 0]);
      mask[1] = 128;
      drawQuickMask(context, mask, 2, 1, 1);
      expect(putImageData.mock.calls[1][0].data[7]).toBe(57);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps marquee edits in the draft until Q and normalizes an erased selection', async () => {
    state().selectAllArea();
    await state().toggleQuickMaskMode();
    state().selectRect({ x: 1, y: 1, w: 2, h: 2 });
    expect(state().quickMaskBuffer!.filter(Boolean)).toHaveLength(4);
    expect(state().doc.selection!.mask.filter(Boolean)).toHaveLength(400);
    state().setPrimary(black);
    state().fillSelectionWithPrimary();
    await state().toggleQuickMaskMode();
    expect(state().doc.selection).toBeNull();
    state().undo();
    expect(state().doc.selection!.mask.filter(Boolean)).toHaveLength(400);
  });

  it('discards transient coverage when switching documents', async () => {
    await state().toggleQuickMaskMode();
    state().fillSelectionWithPrimary();
    state().newDocument(4, 4);
    expect(state().quickMaskBuffer).toBeNull();
    expect(state().quickMaskMode).toBe(false);
  });
});

describe('selection UI', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  function type(input: HTMLInputElement, value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  function key(key: string, target: EventTarget = document.body, shiftKey = false) {
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })); });
  }
  const settle = async () => { await act(async () => { await vi.dynamicImportSettled(); }); };

  it('keeps Select All pixels intact across Quick Mask cut shortcuts and Delete', async () => {
    const pixels = boundary().slice();
    state().selectAllArea();
    await state().toggleQuickMaskMode();
    act(() => root.render(createElement(FileMenus)));
    for (const event of [{ key: 'x', ctrlKey: true }, { key: 'J', ctrlKey: true, shiftKey: true }, { key: 'Delete' }]) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', event));
        await vi.dynamicImportSettled();
      });
      expect(activeLayer(state().doc)!.pixels).toEqual(pixels);
      expect(state().quickMaskBuffer!.every(v => v === (event.key === 'Delete' ? 0 : 255))).toBe(true);
    }
  });

  it('routes invert, Delete and Backspace to painted coverage without a committed selection', async () => {
    const pixels = boundary().slice();
    await state().toggleQuickMaskMode();
    state().beginStroke(at(5, 5));
    state().endStroke();
    const painted = state().quickMaskBuffer!.slice();
    act(() => root.render(createElement(FileMenus)));
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'I', ctrlKey: true, shiftKey: true })); });
    const inverted = painted.map(value => 255 - value);
    expect(state().quickMaskBuffer).toEqual(inverted);
    for (const name of ['Delete', 'Backspace']) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: name }));
        await vi.dynamicImportSettled();
      });
      expect(state().quickMaskBuffer!.some(Boolean)).toBe(false);
      act(() => { state().undo(); });
      expect(state().quickMaskBuffer).toEqual(inverted);
    }
    expect(activeLayer(state().doc)!.pixels).toEqual(pixels);
    expect(state().doc.selection).toBeNull();
  });

  it('switches context and commits valid input, preserving an out-of-range draft until Enter', () => {
    state().setTool('magic-wand');
    act(() => root.render(createElement(SelectionOptionsBar)));
    expect(host.textContent).toContain('全レイヤー対象');
    const field = host.querySelector<HTMLInputElement>('input[type=number]')!;
    field.focus();
    type(field, '12');
    expect(state().selectionOptions.feather).toBe(12);
    type(field, '900');
    expect(field.value).toBe('900');
    expect(state().selectionOptions.feather).toBe(12);
    key('Enter', field);
    expect(state().selectionOptions.feather).toBe(250);
    act(() => state().setTool('select-magnetic'));
    expect(host.textContent).toContain('コントラスト');
    expect(host.textContent).not.toContain('許容値');
  });

  it('applies exact growth on Enter and cancels on Escape', () => {
    state().setSelection(rectSelection(20, 20, 8, 8, 12, 12));
    const close = vi.fn();
    act(() => root.render(createElement(SelectionModifyDialog, { op: 'growSelectionBy', close })));
    const input = host.querySelector('input')!;
    type(input, '3');
    key('Enter', input);
    expect(close).toHaveBeenCalledOnce();
    expect(state().doc.selection!.mask[10*20+5]).toBe(255);
    expect(state().doc.selection!.mask[10*20+4]).toBe(0);
    key('Escape', input);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('applies an outside stroke from the lazy bar dialog without painting inside', async () => {
    state().setSelection(rectSelection(20, 20, 8, 8, 12, 12));
    state().setTool('select-rect');
    act(() => root.render(createElement(SelectionOptionsBar)));
    act(() => host.querySelectorAll<HTMLButtonElement>('.selection-actions button')[1].click());
    await settle();
    const location = host.querySelector<HTMLSelectElement>('dialog select')!;
    act(() => {
      location.value = 'outside';
      location.dispatchEvent(new Event('change', { bubbles: true }));
    });
    type(host.querySelector('dialog input')!, '2');
    act(() => host.querySelector<HTMLButtonElement>('dialog button[type=submit]')!.click());
    await settle();
    const pixels = activeLayer(state().doc)!.pixels!;
    expect(pixels[4 * (10 * 20 + 6) + 3]).toBe(255);
    expect(pixels[4 * (10 * 20 + 8) + 3]).toBe(0);
    expect(host.querySelector('dialog')).toBeNull();
  });

  it('opens the lazy feather dialog with Shift+F6 and toggles Quick Mask with Q', async () => {
    state().selectAllArea();
    act(() => root.render(createElement(FileMenus)));
    key('q');
    await settle();
    expect(state().quickMaskMode).toBe(true);
    key('q');
    key('F6', document.body, true);
    await settle();
    expect(host.querySelector('dialog select')?.querySelector('option:checked')?.textContent).toBe('境界をぼかす');
  });

  it('routes cold canvas clicks, undo vertex, Enter and Escape through the lazy session', async () => {
    const context = new Proxy({} as Record<string, unknown>, { get: (target, key: string) => target[key] ??= vi.fn() });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    state().setTool('select-polygon');
    state().setViewport({ zoom: 1, panX: 0, panY: 0, rotation: 0 });
    state().setSelectionOptions({ feather: 1, antiAlias: true });
    act(() => root.render(createElement(Canvas)));
    function click(x: number, y: number) {
      act(() => { host.querySelector('canvas')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: x, clientY: y })); });
    }
    click(2, 2);
    click(17, 2);
    click(17, 17);
    key('Backspace');
    click(2, 17);
    key('Enter');
    await settle();
    const selection = state().doc.selection!;
    expect(selection.mask[105]).toBeGreaterThan(200);
    expect(selection.mask[315]).toBe(0);
    expect(selection.mask.some(v => v > 0 && v < 255)).toBe(true);
    click(2, 2);
    key('Escape');
    key('Enter');
    expect(state().doc.selection).toBe(selection);
  });
});

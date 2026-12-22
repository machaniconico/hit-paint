import { beforeEach, describe, expect, it } from 'vitest';
import { activeLayer } from '../src/core/document';
import { useStore } from '../src/state/store';

const state = useStore.getState;
const active = () => activeLayer(state().doc)!;
const pixels = () => active().pixels!;
const red = [240, 10, 30, 255];
const blue = [10, 40, 240, 255];
const select = () => state().selectRect({ x: 0, y: 0, w: 1, h: 1 });
const mask = () => state().doc.selection?.mask;

beforeEach(() => {
  state().newDocument(4, 3);
  state().setSelectionOptions(useStore.getInitialState().selectionOptions);
  pixels().set([...red, ...blue]);
});

describe('selection history', () => {
  it('keeps a brush stroke undoable after 65 nudges in one history step', () => {
    state().newDocument(80, 16);
    state().setTool('brush');
    const initial = pixels().slice();
    state().beginStroke({ x: 4, y: 8, pressure: 1, t: 0 });
    state().extendStroke({ x: 14, y: 8, pressure: 1, t: 10 });
    state().endStroke();
    const painted = pixels().slice();
    expect(painted).not.toEqual(initial);
    select();
    for (let i = 0; i < 65; i++) state().nudgeSelection(1, 0);
    expect(mask()?.[65]).toBe(255);
    state().undo();
    expect(mask()?.[0]).toBe(255);
    state().undo();
    expect(state().doc.selection).toBeNull();
    expect(pixels()).toEqual(painted);
    state().undo();
    expect(pixels()).toEqual(initial);
    expect(state().canUndo).toBe(false);
    state().redo();
    state().redo();
    state().redo();
    expect(mask()?.[65]).toBe(255);
    expect(pixels()).toEqual(painted);
  });

  it('undoes and redoes a boundary move independently of a pixel edit', async () => {
    const { rev, structureRev, selectionRev } = state();
    select();
    state().nudgeSelection(1, 0);
    expect(state()).toMatchObject({ rev, structureRev, selectionRev: selectionRev + 2 });
    expect(mask()?.[1]).toBe(255);
    await state().deleteSelectionPixels();
    expect(pixels()[7]).toBe(0);
    state().undo();
    expect(pixels()[7]).toBe(255);
    state().undo();
    expect(mask()?.[0]).toBe(255);
    state().undo();
    expect(state().doc.selection).toBeNull();
    expect(state().canUndo).toBe(false);
    state().redo();
    state().redo();
    expect(mask()?.[1]).toBe(255);
    state().redo();
    expect(pixels()[7]).toBe(0);
  });

  it('reselects a cleared mask and avoids carrying it into another document', () => {
    select();
    const saved = mask()!.slice();
    state().clearSelection();
    state().reselect();
    expect(mask()).toEqual(saved);
    state().undo();
    expect(state().doc.selection).toBeNull();
    state().redo();
    expect(mask()).toEqual(saved);
    state().newDocument(4, 3);
    state().reselect();
    expect(state().doc.selection).toBeNull();
  });

  it('combines layer alpha and creates independent, undoable reveal and hide masks', () => {
    pixels()[7] = 120;
    state().selectFromLayerAlpha(active().id, 'replace');
    expect([...mask()!.slice(0, 3)]).toEqual([255,120,0]);
    state().createMaskFromSelection(true);
    expect(active().mask).toEqual(mask());
    expect(active().mask).not.toBe(mask());
    state().createMaskFromSelection(false);
    expect([...active().mask!.slice(0, 3)]).toEqual([0,135,255]);
    state().undo();
    expect(active().mask).toEqual(mask());
    state().undo();
    expect(active().mask).toBeUndefined();
    state().redo();
    expect(active().mask).toEqual(mask());
    state().selectFromLayerAlpha(state().doc.layers[0].id, 'subtract');
    expect(state().doc.selection).toBeNull();
    state().reselect();
    expect([...mask()!.slice(0, 3)]).toEqual([255,120,0]);
  });

  it('uses the composite for the wand and supports both expansion commands', async () => {
    pixels().set(red, 12);
    state().setSelectionOptions({ wandTolerance: 0, wandSampleAllLayers: true });
    state().magicWandSelectAt(0, 0);
    expect(mask()?.[3]).toBe(0);
    await state().expandColorSelection();
    expect(mask()?.[3]).toBe(0);
    await state().selectSimilar();
    expect(mask()?.[3]).toBe(255);
    state().undo();
    expect(mask()?.[3]).toBe(0);
    state().addLayer();
    state().magicWandSelectAt(0, 0);
    expect(mask()?.[1]).toBe(0);
  });

  it('strokes in one pixel history step and leaves the selection in place', async () => {
    select();
    await state().strokeSelection(1, { r: 0, g: 0, b: 0, a: 255 }, 'inside');
    expect(pixels()[0]).toBe(0);
    state().undo();
    expect([...pixels().slice(0, 4)]).toEqual(red);
    expect(mask()?.[0]).toBe(255);
  });
});

describe('internal clipboard', () => {
  it.each(['pasteSelection', 'duplicateSelectionToLayer', 'cutSelectionToLayer'] as const)(
    '%s inserts and replays a sibling inside the parent group', async action => {
      const source = active().id;
      state().addGroup();
      const group = active().id;
      state().setLayerProps(group, { opacity: 0.5 });
      state().selectLayer(source);
      select();
      if (action === 'pasteSelection') await state().copySelection();
      const children = () => state().doc.layers.find(l => l.id === group)!.children;
      await state()[action]();
      const inserted = active().id;
      expect(inserted).not.toBe(source);
      expect(children()).toEqual([source, inserted]);
      state().undo();
      expect(children()).toEqual([source]);
      expect(state().doc.layers.some(l => l.id === inserted)).toBe(false);
      expect(active().id).toBe(source);
      expect(pixels()[3]).toBe(255);
      state().redo();
      expect(active().id).toBe(inserted);
      expect(children()).toEqual([source, inserted]);
      expect([...pixels().slice(0, 4)]).toEqual(red);
    },
  );

  it('protects raster pixels from Delete while editing a mask', async () => {
    select();
    state().createMaskFromSelection(true);
    state().setMaskEditMode(true);
    try {
      await state().deleteSelectionPixels();
      expect([...pixels().slice(0, 4)]).toEqual(red);
      state().undo();
      expect(active().mask).toBeUndefined();
    } finally {
      state().setMaskEditMode(false);
    }
  });

  it('copies by value and pastes into a new undoable layer at the original coordinates', async () => {
    select();
    await state().copySelection();
    state().clearSelection();
    pixels()[0] = 0;
    await state().pasteSelection();
    expect([...pixels().slice(0, 4)]).toEqual(red);
    expect(pixels()[7]).toBe(0);
    state().undo();
    expect(state().doc.layers).toHaveLength(2);
    expect(pixels()[0]).toBe(0);
    state().redo();
    expect([...pixels().slice(0, 4)]).toEqual(red);
  });

  it('copies visible layers and clips pastes across different document sizes', async () => {
    state().addLayer();
    await state().copyMergedSelection();
    state().newDocument(2, 2);
    await state().pasteSelection();
    expect([...pixels().slice(0, 8)]).toEqual([...red, ...blue]);
    expect([...pixels().slice(8, 12)]).toEqual([255,255,255,255]);
  });

  it('cuts soft coverage, restores it with undo and retains clipboard data', async () => {
    select();
    const sel = state().doc.selection!;
    state().setSelection({ ...sel, mask: sel.mask.map(v => v && 128) });
    await state().cutSelection();
    expect(pixels()[3]).toBe(127);
    expect(pixels()[7]).toBe(255);
    state().undo();
    expect(pixels()[3]).toBe(255);
    await state().pasteSelection();
    expect(pixels()[3]).toBe(128);
    expect(pixels()[7]).toBe(0);
  });

  it.each(['duplicateSelectionToLayer', 'cutSelectionToLayer'] as const)('%s is a single undo step', async action => {
    select();
    const id = active().id;
    await state()[action]();
    expect(state().doc.layers).toHaveLength(3);
    expect(state().doc.layers[1].pixels![3]).toBe(action === 'cutSelectionToLayer' ? 0 : 255);
    expect([...pixels().slice(0, 4)]).toEqual(red);
    expect(pixels()[7]).toBe(0);
    state().undo();
    expect(state().doc.layers).toHaveLength(2);
    expect(active().id).toBe(id);
    expect([...pixels().slice(0, 8)]).toEqual([...red, ...blue]);
    state().redo();
    expect(state().doc.layers[1].pixels![3]).toBe(action === 'cutSelectionToLayer' ? 0 : 255);
    expect(pixels()[3]).toBe(255);
  });

  it('does not delete without a selection or modify locked pixels or a newly loaded page', async () => {
    await state().deleteSelectionPixels();
    expect(state().canUndo).toBe(false);
    select();
    state().setLayerProps(active().id, { locked: true });
    await state().cutSelection();
    await state().cutSelectionToLayer();
    expect(state().doc.layers).toHaveLength(2);
    expect(pixels()[3]).toBe(255);
    const pending = state().duplicateSelectionToLayer();
    state().newDocument(4, 3);
    await pending;
    expect(state().doc.layers).toHaveLength(2);
  });
});

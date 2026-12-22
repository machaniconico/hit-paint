import { describe, expect, it } from 'vitest';
import { useStore } from '../../src/state/store';

/**
 * P1-REV-A acceptance tests — selectionRev/structureRev atomic derivation.
 * Base: 737d7f5. No candidate implementation exists; `selectionRev`/`structureRev`
 * are not yet fields on AppState. NEW-group tests are expected to fail (red) on
 * base. COMPAT-group tests exercise only fields that already exist and are
 * expected to pass (green) on base.
 */

type BaseState = ReturnType<typeof useStore.getState>;
type RevisionState = BaseState & {
  selectionRev?: number;
  structureRev?: number;
};

const st = (): RevisionState => useStore.getState() as RevisionState;

// Loosely-typed pass-through to the *same* public useStore.setState — only the
// static type is widened so tests can probe patches the current AppState type
// doesn't declare (e.g. injected selectionRev/structureRev, or pageSession).
const setStateLoose = (patch: unknown, replace?: boolean): void => {
  (useStore.setState as unknown as (p: unknown, r?: boolean) => void)(patch, replace);
};

function structuralSignature(s: RevisionState): string {
  return JSON.stringify({
    pageSession: s.pageSession,
    projectId: s.project.id,
    pageIds: s.project.pages.map((p) => p.id),
    activePageId: s.project.activePageId,
    docId: s.doc.id,
    width: s.doc.width,
    height: s.doc.height,
    activeLayerId: s.doc.activeLayerId,
    layers: s.doc.layers.map((l) => ({
      id: l.id,
      kind: l.kind,
      name: l.name,
      visible: l.visible,
      opacity: l.opacity,
      blendMode: l.blendMode,
      locked: l.locked,
      clipping: l.clipping,
      children: l.children,
      hasMask: !!l.mask,
    })),
    frameIds: s.timeline.frames.map((f) => f.id),
    currentIndex: s.timeline.currentIndex,
  });
}

interface SelKey {
  mask: Uint8ClampedArray | null;
  width: number | undefined;
  height: number | undefined;
}

function selectionKey(s: RevisionState): SelKey {
  return {
    mask: s.doc.selection?.mask ?? null,
    width: s.doc.selection?.width,
    height: s.doc.selection?.height,
  };
}

function selKeyEqual(a: SelKey, b: SelKey): boolean {
  return a.mask === b.mask && a.width === b.width && a.height === b.height;
}

interface Snap {
  selectionRev: number | undefined;
  structureRev: number | undefined;
  rev: number;
  previewRev: number;
  isStroking: boolean;
  doc: unknown;
  project: unknown;
  timeline: unknown;
  pageSession: number;
  sig: string;
  selKey: SelKey;
}

function snap(): Snap {
  const s = st();
  return {
    selectionRev: s.selectionRev,
    structureRev: s.structureRev,
    rev: s.rev,
    previewRev: s.previewRev,
    isStroking: s.isStroking,
    doc: s.doc,
    project: s.project,
    timeline: s.timeline,
    pageSession: s.pageSession,
    sig: structuralSignature(s),
    selKey: selectionKey(s),
  };
}

function record(): { publishes: Snap[]; stop: () => void } {
  const publishes: Snap[] = [];
  const stop = useStore.subscribe(() => publishes.push(snap()));
  return { publishes, stop };
}

/** INV-1,2,3,5 across a sequence of publishes, given the pre-action snapshot. */
function assertInvariants(label: string, before: Snap, publishes: Snap[]): void {
  let prev = before;
  for (let i = 0; i < publishes.length; i++) {
    const cur = publishes[i];
    const step = `${label} publish[${i}]`;
    expect(typeof cur.selectionRev, `${step}: selectionRev must be a number`).toBe('number');
    expect(typeof cur.structureRev, `${step}: structureRev must be a number`).toBe('number');
    const selRev = cur.selectionRev as number;
    const structRev = cur.structureRev as number;
    const prevSelRev = prev.selectionRev as number;
    const prevStructRev = prev.structureRev as number;

    expect(Number.isSafeInteger(selRev), `${step}: selectionRev safe integer`).toBe(true);
    expect(Number.isSafeInteger(structRev), `${step}: structureRev safe integer`).toBe(true);

    const selDelta = selRev - prevSelRev;
    const structDelta = structRev - prevStructRev;
    expect([0, 1], `${step}: INV-1 selectionRev delta in {0,1}`).toContain(selDelta);
    expect([0, 1], `${step}: INV-1 structureRev delta in {0,1}`).toContain(structDelta);

    // INV-2: Δselection = 1 iff K changed.
    const selChanged = !selKeyEqual(prev.selKey, cur.selKey);
    expect(selDelta, `${step}: INV-2 selectionRev reflects K change`).toBe(selChanged ? 1 : 0);

    // INV-3: S changed => Δstructure = 1.
    const structChanged = prev.sig !== cur.sig;
    if (structChanged) {
      expect(structDelta, `${step}: INV-3 structureRev reflects S change`).toBe(1);
    }

    // INV-5 (revised, C-1): a new-counter increment requires doc/project/timeline
    // reference change, or a pageSession value change. Preview-only publishes
    // (previewRev/isStroking only) must leave both new counters at 0 delta.
    const refChanged = prev.doc !== cur.doc || prev.project !== cur.project || prev.timeline !== cur.timeline;
    const pageSessionChanged = prev.pageSession !== cur.pageSession;
    if (selDelta !== 0 || structDelta !== 0) {
      expect(refChanged || pageSessionChanged, `${step}: INV-5 requires a doc/project/timeline/pageSession change`).toBe(true);
    }
    const previewOnly = !refChanged && !pageSessionChanged
      && prev.rev === cur.rev && prev.isStroking !== cur.isStroking === false
      && prev.previewRev !== cur.previewRev;
    if (previewOnly) {
      expect(selDelta, `${step}: preview-only publish leaves selectionRev flat`).toBe(0);
      expect(structDelta, `${step}: preview-only publish leaves structureRev flat`).toBe(0);
    }

    prev = cur;
  }
}

function expectRevs(label: string, s: Snap, selectionRev: number, structureRev: number): void {
  expect(typeof s.selectionRev, `${label}: selectionRev must be a number`).toBe('number');
  expect(typeof s.structureRev, `${label}: structureRev must be a number`).toBe('number');
  expect(s.selectionRev, `${label}: selectionRev`).toBe(selectionRev);
  expect(s.structureRev, `${label}: structureRev`).toBe(structureRev);
}

function fullMask(width: number, height: number, value = 255): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height).fill(value);
}

function resetDoc(): void {
  st().newDocument(8, 8, 'r3-revs');
}

function setupFocusedFrame1FloodFill(): void {
  resetDoc();
  st().addAnimFrame();
  st().setPrimary({ r: 1, g: 10, b: 225, a: 255 });
  st().floodFillAt(2, 2);
}

type ReentrantSnapshot = {
  pageSessionDelta: number;
  hasSelection: boolean;
  primarySame: boolean;
  refsSame: [boolean, boolean, boolean];
  rev: number;
  previewRev: number;
  isStroking: boolean;
  structureRev: number;
  selectionRev: number;
  state: RevisionState;
};

function captureReentrantSnapshot(baseline: RevisionState): ReentrantSnapshot {
  const s = st();
  return {
    pageSessionDelta: s.pageSession - baseline.pageSession,
    hasSelection: s.doc.selection != null,
    primarySame: s.primary === baseline.primary,
    refsSame: [
      s.doc === baseline.doc,
      s.project === baseline.project,
      s.timeline === baseline.timeline,
    ],
    rev: s.rev - baseline.rev,
    previewRev: s.previewRev - baseline.previewRev,
    isStroking: s.isStroking,
    structureRev: s.structureRev ?? 0,
    selectionRev: s.selectionRev ?? 0,
    state: s,
  };
}

function runReentrantPublication(identity: boolean) {
  resetDoc();
  const baseline = st();
  const records: ReentrantSnapshot[] = [];
  const unsubscribe = useStore.subscribe(() => {
    records.push(captureReentrantSnapshot(baseline));
  });
  useStore.setState(previous => {
    useStore.setState({ pageSession: previous.pageSession + 1 });
    st().selectRect({ x: 1, y: 1, w: 2, h: 2 });
    return identity ? previous : { primary: { r: 123, g: 24, b: 45, a: 255 } };
  });
  unsubscribe();
  return { baseline, records };
}

describe('P1-REV-A NEW: selectionRev/structureRev derivation (expected red on 737d7f5)', () => {
  it('initial state exposes selectionRev=0 and structureRev=0', () => {
    const initial = useStore.getInitialState() as RevisionState;
    expect(typeof initial.selectionRev, 'getInitialState: selectionRev must be a number').toBe('number');
    expect(typeof initial.structureRev, 'getInitialState: structureRev must be a number').toBe('number');
    expect(initial.selectionRev).toBe(0);
    expect(initial.structureRev).toBe(0);
  });

  // ---- SEL rows ----
  it('SEL-1: selectRect/selectEllipse/invertSelectionArea/grow/shrink/feather each bump selectionRev only', () => {
    resetDoc();
    const ops: Array<[string, () => void]> = [
      ['selectRect', () => st().selectRect({ x: 0, y: 0, w: 4, h: 4 })],
      ['selectEllipse', () => st().selectEllipse({ x: 0, y: 0, w: 4, h: 4 })],
      ['setSelection(direct mask)', () => st().setSelection({ mask: fullMask(8, 8), width: 8, height: 8 })],
      ['magicWandSelectAt', () => st().magicWandSelectAt(0, 0, 0, true)],
      ['selectAllArea', () => st().selectAllArea()],
      ['invertSelectionArea', () => {
        st().invertSelectionArea();
        expect(st().doc.selection).toBeNull();
      }],
      ['reselect', () => st().reselect()],
      ['growSelectionBy', () => st().growSelectionBy(1)],
      ['shrinkSelectionBy', () => st().shrinkSelectionBy(1)],
      ['featherSelectionBy', () => st().featherSelectionBy(1)],
    ];
    for (const [name, op] of ops) {
      const before = snap();
      const rec = record();
      op();
      rec.stop();
      assertInvariants(`SEL-1/${name}`, before, rec.publishes);
      expect(rec.publishes.length, `SEL-1/${name}: single publish`).toBe(1);
      const after = rec.publishes[0];
      expect(after.selectionRev, `SEL-1/${name}: selectionRev +1`).toBe((before.selectionRev as number) + 1);
      expect(after.structureRev, `SEL-1/${name}: structureRev +0`).toBe(before.structureRev as number);
    }
  });

  it('SEL-2: clearSelection with an existing selection bumps selectionRev only', () => {
    resetDoc();
    st().selectRect({ x: 0, y: 0, w: 4, h: 4 });
    const before = snap();
    const rec = record();
    st().clearSelection();
    rec.stop();
    assertInvariants('SEL-2', before, rec.publishes);
    expect(rec.publishes.length).toBe(1);
    expectRevs('SEL-2', rec.publishes[0], (before.selectionRev as number) + 1, before.structureRev as number);
  });

  it('SEL-2b: clearSelection from null to null still publishes but selectionRev stays flat', () => {
    resetDoc();
    expect(st().doc.selection).toBeNull();
    const before = snap();
    const rec = record();
    st().clearSelection();
    rec.stop();
    assertInvariants('SEL-2b', before, rec.publishes);
    expect(rec.publishes.length, 'SEL-2b: a publish occurs even though K is unchanged').toBe(1);
    expectRevs('SEL-2b', rec.publishes[0], before.selectionRev as number, before.structureRev as number);
  });

  it('SEL-3: setSelection(null, subtract/intersect) with no existing selection publishes nothing', () => {
    resetDoc();
    expect(st().doc.selection).toBeNull();
    for (const mode of ['subtract', 'intersect'] as const) {
      const before = snap();
      expect(typeof before.selectionRev, `SEL-3/${mode}: selectionRev must be a number`).toBe('number');
      expect(typeof before.structureRev, `SEL-3/${mode}: structureRev must be a number`).toBe('number');
      const rec = record();
      st().setSelection(null, mode);
      rec.stop();
      expect(rec.publishes.length, `SEL-3/${mode}: no publish`).toBe(0);
      expect(st().selectionRev, `SEL-3/${mode}: selectionRev unchanged`).toBe(before.selectionRev);
      expect(st().structureRev, `SEL-3/${mode}: structureRev unchanged`).toBe(before.structureRev);
    }
  });

  it('SEL-4: re-setting the identical selection wrapper (same mask reference) leaves selectionRev flat', () => {
    resetDoc();
    const mask = fullMask(8, 8);
    st().setSelection({ mask, width: 8, height: 8 });
    const sameMask = st().doc.selection!.mask;
    const before = snap();
    const rec = record();
    st().setSelection({ mask: sameMask, width: 8, height: 8 });
    rec.stop();
    assertInvariants('SEL-4', before, rec.publishes);
    expect(typeof before.selectionRev, 'SEL-4: selectionRev must be a number').toBe('number');
    for (const p of rec.publishes) {
      expect(typeof p.selectionRev, 'SEL-4: selectionRev must be a number').toBe('number');
      expect(p.selectionRev, 'SEL-4: selectionRev must not increment for an unchanged mask reference').toBe(before.selectionRev);
    }
  });

  it('SEL-4b: a byte-identical but distinct mask buffer still bumps selectionRev', () => {
    resetDoc();
    st().setSelection({ mask: fullMask(8, 8), width: 8, height: 8 });
    const before = snap();
    const rec = record();
    st().setSelection({ mask: fullMask(8, 8), width: 8, height: 8 });
    rec.stop();
    assertInvariants('SEL-4b', before, rec.publishes);
    expect(rec.publishes.length).toBe(1);
    expectRevs('SEL-4b', rec.publishes[0], (before.selectionRev as number) + 1, before.structureRev as number);
  });

  it('SEL-5: setSelection during a live brush stroke bumps selectionRev and the stroke continues', () => {
    resetDoc();
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 255, g: 0, b: 0, a: 255 });
    st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
    expect(st().isStroking).toBe(true);
    const before = snap();
    const rec = record();
    st().setSelection({ mask: fullMask(8, 8), width: 8, height: 8 });
    rec.stop();
    assertInvariants('SEL-5', before, rec.publishes);
    expectRevs('SEL-5', rec.publishes[rec.publishes.length - 1], (before.selectionRev as number) + 1, before.structureRev as number);
    // Base evidence (store.ts:242-245): activeStrokeMatches keys off frame identity
    // (pageId/frameId), not doc reference, so the stroke should remain live.
    expect(st().extendStroke({ x: 2, y: 2, pressure: 1, t: 1 }), 'SEL-5: stroke must not be invalidated by a selection edit').not.toBe('ignored:staleGesture');
    st().endStroke();
  });

  // ---- PRV rows ----
  it('PRV-1/2/3: brush begin/extend/end leave selectionRev/structureRev flat', () => {
    resetDoc();
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 10, g: 20, b: 30, a: 255 });
    const before = snap();
    const rec = record();
    st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
    st().extendStroke({ x: 2, y: 2, pressure: 1, t: 1 });
    st().extendStroke({ x: 3, y: 3, pressure: 1, t: 2 });
    st().endStroke();
    rec.stop();
    assertInvariants('PRV-1/2/3', before, rec.publishes);
    expect(typeof before.selectionRev, 'PRV: selectionRev must be a number').toBe('number');
    expect(typeof before.structureRev, 'PRV: structureRev must be a number').toBe('number');
    for (const p of rec.publishes) {
      expect(typeof p.selectionRev, 'PRV: selectionRev must be a number').toBe('number');
      expect(typeof p.structureRev, 'PRV: structureRev must be a number').toBe('number');
      expect(p.selectionRev, 'PRV: selectionRev stays flat through a stroke').toBe(before.selectionRev);
      expect(p.structureRev, 'PRV: structureRev stays flat through a committed-pixel-only stroke').toBe(before.structureRev);
    }
  });

  it('PRV-4: eraser mask-edit begin/extend/end on a layer with an existing mask (INV-3 only)', () => {
    resetDoc();
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({ size: 2, hardness: 1 });
    st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
    st().endStroke();
    const existingMask = st().doc.layers.find((layer) => layer.id === st().doc.activeLayerId)?.mask;
    expect(existingMask, 'PRV-4: fixture stroke must leave an existing mask').toBeDefined();
    const before = snap();
    const rec = record();
    st().beginStroke({ x: 5, y: 5, pressure: 1, t: 0 });
    st().extendStroke({ x: 6, y: 6, pressure: 1, t: 1 });
    st().endStroke();
    rec.stop();
    assertInvariants('PRV-4', before, rec.publishes);
    expect(typeof before.structureRev, 'PRV-4: structureRev must be a number').toBe('number');
    expect(typeof before.selectionRev, 'PRV-4: selectionRev must be a number').toBe('number');
    for (const p of rec.publishes) {
      expect(typeof p.structureRev, 'PRV-4: structureRev must be a number').toBe('number');
      expect(typeof p.selectionRev, 'PRV-4: selectionRev must be a number').toBe('number');
      expect(p.structureRev, 'PRV-4: structureRev stays flat on existing-mask edits').toBe(before.structureRev);
      expect(p.selectionRev, 'PRV-4: selectionRev stays flat').toBe(before.selectionRev);
    }
  });

  it('PRV-5: eraser mask-edit begin/extend/end on a layer without an existing mask (INV-3 only, no fixed total)', () => {
    resetDoc();
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({ size: 2, hardness: 1 });
    expect(st().doc.layers.find((l) => l.id === st().doc.activeLayerId)?.mask).toBeUndefined();
    const before = snap();
    const rec = record();
    st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
    st().extendStroke({ x: 2, y: 2, pressure: 1, t: 1 });
    st().endStroke();
    rec.stop();
    assertInvariants('PRV-5', before, rec.publishes);
    expect(typeof before.selectionRev, 'PRV-5: selectionRev must be a number').toBe('number');
    for (const p of rec.publishes) {
      expect(typeof p.selectionRev, 'PRV-5: selectionRev must be a number').toBe('number');
      expect(p.selectionRev, 'PRV-5: selectionRev stays flat').toBe(before.selectionRev);
    }
  });

  it('PRV-6: liquify begin/extend/end (INV-3 only)', () => {
    resetDoc();
    st().setTool('liquify');
    st().setLiquifyMode('bloat');
    st().setBrush({ size: 4, opacity: 1, flow: 1, tip: undefined, pressureSize: false, pressureOpacity: false });
    const before = snap();
    const rec = record();
    st().beginStroke({ x: 4, y: 4, pressure: 1, t: 0 });
    st().extendStroke({ x: 5, y: 5, pressure: 1, t: 1 });
    st().endStroke();
    rec.stop();
    assertInvariants('PRV-6', before, rec.publishes);
    expect(typeof before.selectionRev, 'PRV-6: selectionRev must be a number').toBe('number');
    expect(typeof before.structureRev, 'PRV-6: structureRev must be a number').toBe('number');
    expect(rec.publishes.length, 'PRV-6: at least one publication must be observed').toBeGreaterThan(0);
    for (const p of rec.publishes) {
      expect(typeof p.selectionRev, 'PRV-6: selectionRev must be a number').toBe('number');
      expect(p.selectionRev, 'PRV-6: selectionRev stays flat').toBe(before.selectionRev);
      expect(typeof p.structureRev, 'PRV-6: structureRev must be a number').toBe('number');
      expect(p.structureRev, 'PRV-6: structureRev stays flat').toBe(before.structureRev);
    }
  });

  it('PRV-7: endStroke on a gesture already retired by a mid-stroke resize returns "ignored:staleGesture" and publishes nothing', () => {
    resetDoc();
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
    expect(st().isStroking).toBe(true);
    st().resizeCanvasTo(10, 10, 'top-left'); // retires the gesture in a single publish (verified pattern: r3-history.test.ts:228-281)
    expect(st().isStroking).toBe(false);
    const before = snap();
    expect(typeof before.selectionRev, 'PRV-7: selectionRev must be a number').toBe('number');
    expect(typeof before.structureRev, 'PRV-7: structureRev must be a number').toBe('number');
    const rec = record();
    const end = st().endStroke();
    rec.stop();
    expect(end).toBe('ignored:staleGesture');
    expect(rec.publishes.length, 'PRV-7: no publish for an ignored stale gesture').toBe(0);
    expect(st().selectionRev).toBe(before.selectionRev);
    expect(st().structureRev).toBe(before.structureRev);
  });

  // ---- STR rows ----
  it('STR-1: setLayerProps(opacity/visible/blendMode/locked/clipping) bumps structureRev only', () => {
    resetDoc();
    const id = st().doc.activeLayerId!;
    const before = snap();
    const rec = record();
    st().setLayerProps(id, { opacity: 0.5, visible: false, blendMode: 'multiply', locked: true, clipping: true });
    rec.stop();
    assertInvariants('STR-1', before, rec.publishes);
    const after = rec.publishes[rec.publishes.length - 1];
    expectRevs('STR-1', after, before.selectionRev as number, (before.structureRev as number) + 1);
  });

  it('STR-1b: setLayerProps with current values is still treated as a structural write by the base setter (rev bumps)', () => {
    resetDoc();
    const id = st().doc.activeLayerId!;
    const current = st().doc.layers.find((l) => l.id === id)!;
    const before = snap();
    const rec = record();
    st().setLayerProps(id, { opacity: current.opacity, visible: current.visible });
    rec.stop();
    // Base evidence (store.ts:1173-1186): setLayerProps has no same-value short
    // circuit outside the rename path, so it always republishes and bumps `rev`.
    expect(before.rev).toBeDefined();
    const after = rec.publishes[rec.publishes.length - 1] ?? before;
    expect(after.rev, 'STR-1b legacy rev still bumps on a same-value patch').toBe(before.rev + 1);
    expect(rec.publishes.length, 'STR-1b notifies exactly once').toBe(1);
    expectRevs('STR-1b', after, before.selectionRev as number, before.structureRev as number);
  });

  it('STR-2: rename, undo and redo each bump structureRev', () => {
    resetDoc();
    const id = st().doc.activeLayerId!;
    const before = snap();
    st().setLayerProps(id, { name: 'renamed' });
    const afterRename = snap();
    expectRevs('STR-2 rename', afterRename, before.selectionRev as number, (before.structureRev as number) + 1);

    st().undo();
    const afterUndo = snap();
    expectRevs('STR-2 undo', afterUndo, before.selectionRev as number, (afterRename.structureRev as number) + 1);

    st().redo();
    const afterRedo = snap();
    expectRevs('STR-2 redo', afterRedo, before.selectionRev as number, (afterUndo.structureRev as number) + 1);
  });

  it('STR-3: addLayer/removeLayer/addAdjustmentLayer/addGroup/mergeDown each bump structureRev only', () => {
    resetDoc();
    const ops: Array<[string, () => void]> = [
      ['addLayer', () => st().addLayer()],
      ['addAdjustmentLayer', () => st().addAdjustmentLayer('invert')],
      ['addGroup', () => st().addGroup()],
    ];
    for (const [name, op] of ops) {
      const before = snap();
      op();
      const after = snap();
      expectRevs(`STR-3/${name}`, after, before.selectionRev as number, (before.structureRev as number) + 1);
    }
    // removeLayer / mergeDown need two layers to act on.
    resetDoc();
    st().addLayer();
    const topId = st().doc.activeLayerId!;
    const beforeMerge = snap();
    st().mergeDown(topId);
    expectRevs('STR-3/mergeDown', snap(), beforeMerge.selectionRev as number, (beforeMerge.structureRev as number) + 1);
    expect(st().doc.layers.find((layer) => layer.id === topId), 'STR-3/mergeDown: source layer missing after merge').toBeUndefined();

    st().addLayer();
    const removeId = st().doc.activeLayerId!;
    const beforeRemove = snap();
    st().removeLayer(removeId);
    expectRevs('STR-3/removeLayer', snap(), beforeRemove.selectionRev as number, (beforeRemove.structureRev as number) + 1);
  });

  it('STR-4: moveLayer(valid direction) bumps structureRev only', () => {
    resetDoc();
    st().addLayer();
    const id = st().doc.activeLayerId!;
    const before = snap();
    st().moveLayer(id, -1);
    expectRevs('STR-4', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
  });

  it('STR-4b: moveLayer out of range publishes nothing', () => {
    resetDoc();
    // Base evidence (core/document.ts createDocument): the default document has
    // 2 layers (bg at index 0, active draw layer at index 1); the active layer
    // can validly move down, so target the bottom layer with dir -1 instead,
    // which is reliably out of range (i=0, j=-1) regardless of layer count.
    const id = st().doc.layers[0].id;
    const before = snap();
    expect(typeof before.structureRev, 'STR-4b: structureRev must be a number').toBe('number');
    const rec = record();
    st().moveLayer(id, -1); // bottommost layer: out of range
    rec.stop();
    expect(rec.publishes.length, 'STR-4b: out-of-range move publishes nothing').toBe(0);
    expect(st().structureRev).toBe(before.structureRev);
  });

  it('STR-5: moveLayerToGroupAction/removeLayerFromGroupAction bump structureRev only', () => {
    resetDoc();
    const layerId = st().doc.activeLayerId!;
    st().addGroup();
    const groupId = st().doc.activeLayerId!;
    st().removeLayerFromGroupAction(layerId, groupId);
    const before = snap();
    st().moveLayerToGroupAction(layerId, groupId);
    expectRevs('STR-5 moveLayerToGroupAction', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
    expect(st().doc.layers.find((layer) => layer.id === groupId)?.children?.includes(layerId), 'STR-5: group includes child after move').toBe(true);

    const before2 = snap();
    st().removeLayerFromGroupAction(layerId, groupId);
    expectRevs('STR-5 removeLayerFromGroupAction', snap(), before2.selectionRev as number, (before2.structureRev as number) + 1);
    expect(st().doc.layers.find((layer) => layer.id === groupId)?.children?.includes(layerId), 'STR-5: group lacks child after remove').toBe(false);
  });

  it('STR-6: selectLayer(a different layer) bumps structureRev only, STR-6b: selecting the same layer publishes nothing', () => {
    resetDoc();
    st().addLayer();
    const otherId = st().doc.layers.find((l) => l.id !== st().doc.activeLayerId)!.id;
    const before = snap();
    st().selectLayer(otherId);
    expectRevs('STR-6', snap(), before.selectionRev as number, (before.structureRev as number) + 1);

    const before2 = snap();
    expect(typeof before2.structureRev, 'STR-6b: structureRev must be a number').toBe('number');
    const rec = record();
    st().selectLayer(otherId);
    rec.stop();
    expect(rec.publishes.length, 'STR-6b: a publish still occurs (no reference guard) for a same-layer reselect').toBe(1);
    expect(st().structureRev, 'STR-6b: structureRev unchanged for a same-layer reselect').toBe(before2.structureRev);
  });

  it('STR-7: addLayerMask/removeLayerMask bump structureRev only', () => {
    resetDoc();
    const id = st().doc.activeLayerId!;
    const before = snap();
    st().addLayerMask(id);
    expectRevs('STR-7 addLayerMask', snap(), before.selectionRev as number, (before.structureRev as number) + 1);

    const before2 = snap();
    st().removeLayerMask(id);
    expectRevs('STR-7 removeLayerMask', snap(), before2.selectionRev as number, (before2.structureRev as number) + 1);
  });

  it('STR-8: resizeCanvasTo(valid new size)/cropToSelection bump structureRev only; STR-8b: no-op resize publishes nothing', () => {
    resetDoc();
    const before = snap();
    st().resizeCanvasTo(10, 10, 'top-left');
    expectRevs('STR-8 resizeCanvasTo', snap(), before.selectionRev as number, (before.structureRev as number) + 1);

    const before2 = snap();
    expect(typeof before2.structureRev, 'STR-8b: structureRev must be a number').toBe('number');
    const rec = record();
    st().resizeCanvasTo(10, 10); // same size as current: no-op
    st().resizeCanvasTo(-1, -1); // invalid size: no-op
    rec.stop();
    expect(rec.publishes.length, 'STR-8b: no-op/invalid resize publishes nothing').toBe(0);
    expect(st().structureRev).toBe(before2.structureRev);

    st().selectRect({ x: 1, y: 1, w: 2, h: 2 });
    const beforeCrop = snap();
    expect(beforeCrop.selKey.mask, 'STR-8c: selection must be set before crop').not.toBeNull();
    const legacyBefore = st().rev;
    const recCrop = record();
    st().cropToSelection();
    recCrop.stop();
    expect(recCrop.publishes.length, 'STR-8c: cropToSelection publishes exactly once').toBe(1);
    const afterCrop = snap();
    expect(afterCrop.structureRev, 'STR-8c: structureRev +1 on crop').toBe((beforeCrop.structureRev as number) + 1);
    expect(afterCrop.selectionRev, 'STR-8c: selectionRev +1 on crop').toBe((beforeCrop.selectionRev as number) + 1);
    expect(st().rev, 'STR-8c: legacy rev +1 on crop').toBe((legacyBefore as number) + 1);
    expect(afterCrop.selKey.mask, 'STR-8c: selection stays non-null after crop').not.toBeNull();
    expect(selKeyEqual(afterCrop.selKey, beforeCrop.selKey)).toBe(false);
    expect(st().doc.width, 'STR-8c: width is cropped to 2').toBe(2);
    expect(st().doc.height, 'STR-8c: height is cropped to 2').toBe(2);
  });

  it('STR-9: addAnimFrame/insertTweenFrames bump structureRev, legacy rev stays flat', () => {
    resetDoc();
    const before = snap();
    st().addAnimFrame();
    expectRevs('STR-9 addAnimFrame', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
    expect(st().rev, 'STR-9 legacy rev flat').toBe(before.rev);

    const before2 = snap();
    st().insertTweenFrames(0, 1);
    expectRevs('STR-9 insertTweenFrames', snap(), before2.selectionRev as number, (before2.structureRev as number) + 1);
    expect(st().rev, 'STR-9 legacy rev flat').toBe(before2.rev);
  });

  it('STR-9b: gotoAnimFrame(different frame)/removeAnimFrame bump structureRev and legacy rev', () => {
    resetDoc();
    st().addAnimFrame();
    const before = snap();
    st().gotoAnimFrame(0);
    const after = snap();
    expectRevs('STR-9b gotoAnimFrame', after, before.selectionRev as number, (before.structureRev as number) + 1);
    expect(after.rev, 'STR-9b legacy rev +1').toBe(before.rev + 1);

    st().addAnimFrame();
    const before2 = snap();
    st().removeAnimFrame(1);
    const after2 = snap();
    expectRevs('STR-9b removeAnimFrame', after2, before2.selectionRev as number, (before2.structureRev as number) + 1);
    expect(after2.rev, 'STR-9b legacy rev +1').toBe(before2.rev + 1);
  });

  it('STR-9c: captureCurrentFrame leaves both counters flat', () => {
    resetDoc();
    const before = snap();
    st().captureCurrentFrame();
    expectRevs('STR-9c', snap(), before.selectionRev as number, before.structureRev as number);
  });

  it('STR-10: addPage/selectPage(different page)/removePage(active) bump structureRev only', () => {
    resetDoc();
    const before = snap();
    st().addPage({ width: 8, height: 8 });
    expectRevs('STR-10 addPage', snap(), before.selectionRev as number, (before.structureRev as number) + 1);

    const firstPage = st().project.pages[0].id;
    const before2 = snap();
    st().selectPage(firstPage);
    expectRevs('STR-10 selectPage', snap(), before2.selectionRev as number, (before2.structureRev as number) + 1);

    const activePage = st().doc.id;
    const before3 = snap();
    st().removePage(activePage);
    expectRevs('STR-10 removePage(active)', snap(), before3.selectionRev as number, (before3.structureRev as number) + 1);
  });

  it('STR-10b: movePage(valid)/removePage(non-active) bump structureRev, selectionRev flat', () => {
    resetDoc();
    const inactiveId = st().doc.id;
    const otherId = st().addPage({ width: 8, height: 8 });
    const activeId = st().doc.id;
    expect(activeId, 'STR-10b: addPage activates the newly created doc').toBe(otherId);
    const before = snap();
    st().movePage(0, 1);
    expectRevs('STR-10b movePage', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
    expect(st().doc.id, 'STR-10b: active id unchanged by movePage').toBe(activeId);

    const before2 = snap();
    const legacyBefore2 = st().rev;
    const rec = record();
    st().removePage(inactiveId);
    rec.stop();
    expect(rec.publishes.length, 'STR-10b: removePage(non-active) publishes exactly once').toBe(1);
    const after2 = snap();
    expect(after2.structureRev, 'STR-10b: structureRev +1 on removePage').toBe((before2.structureRev as number) + 1);
    expect(after2.selectionRev, 'STR-10b: selectionRev flat on removePage').toBe(before2.selectionRev);
    expect(st().rev, 'STR-10b: legacy rev unchanged on removePage(non-active)').toBe(legacyBefore2);
    expect(st().doc.id, 'STR-10b: active id remains the new doc').toBe(activeId);
    expect(st().project.pages.some((p) => p.id === inactiveId), 'STR-10b: inactive page removed').toBe(false);
  });

  it('STR-10c: selectPage(same page)/invalid movePage/removePage(last page or unknown id) publish nothing', () => {
    resetDoc();
    const activePage = st().doc.id;
    const before = snap();
    expect(typeof before.structureRev, 'STR-10c: structureRev must be a number').toBe('number');
    const rec = record();
    st().selectPage(activePage);
    st().movePage(5, 6);
    st().removePage(activePage); // only page: must be a no-op
    st().removePage('does-not-exist');
    rec.stop();
    expect(rec.publishes.length, 'STR-10c: no publish').toBe(0);
    expect(st().structureRev).toBe(before.structureRev);
  });

  it('STR-11: bump() bumps legacy rev but must not move selectionRev/structureRev', () => {
    resetDoc();
    const before = snap();
    st().bump();
    const after = snap();
    expect(after.rev, 'STR-11 legacy rev +1').toBe(before.rev + 1);
    expectRevs('STR-11', after, before.selectionRev as number, before.structureRev as number);
  });

  it('STR-12: tool/brush/color/viewport/onion/playback settings leave both counters flat', () => {
    resetDoc();
    const before = snap();
    st().setTool('eraser');
    st().setBrush({ size: 3 });
    st().setPrimary({ r: 1, g: 2, b: 3, a: 255 });
    st().setViewport({ zoom: 2 } as never);
    st().setOnionSkin(true);
    st().setPlaybackMode('once');
    expectRevs('STR-12', snap(), before.selectionRev as number, before.structureRev as number);
  });

  // ---- HIS rows ----
  it('HIS-1: undo/redo of a pixel edit each bump legacy rev; both counters stay monotonic', () => {
    resetDoc();
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 200, g: 0, b: 0, a: 255 });
    st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
    st().endStroke();
    const before = snap();
    const rec = record();
    st().undo();
    rec.stop();
    assertInvariants('HIS-1 undo', before, rec.publishes);
    const afterUndo = rec.publishes[rec.publishes.length - 1];
    expect(afterUndo.rev, 'HIS-1 legacy rev +1 on undo').toBe(before.rev + 1);
    expect(rec.publishes.length, 'HIS-1 undo publishes exactly once').toBe(1);
    expectRevs('HIS-1 undo', afterUndo, before.selectionRev as number, before.structureRev as number);

    const rec2 = record();
    st().redo();
    rec2.stop();
    assertInvariants('HIS-1 redo', afterUndo, rec2.publishes);
    const afterRedo = rec2.publishes[rec2.publishes.length - 1];
    expect(afterRedo.rev, 'HIS-1 legacy rev +1 on redo').toBe(afterUndo.rev + 1);
    expect(rec2.publishes.length, 'HIS-1 redo publishes exactly once').toBe(1);
    expectRevs('HIS-1 redo', afterRedo, afterUndo.selectionRev as number, afterUndo.structureRev as number);
  });

  it('HIS-2: undo/redo of a layer add on the focused frame each bump structureRev', () => {
    resetDoc();
    const before = snap();
    st().addLayer();
    expectRevs('HIS-2 add', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
    const afterAdd = snap();
    st().undo();
    expectRevs('HIS-2 undo', snap(), before.selectionRev as number, (afterAdd.structureRev as number) + 1);
    const afterUndo = snap();
    st().redo();
    expectRevs('HIS-2 redo', snap(), before.selectionRev as number, (afterUndo.structureRev as number) + 1);
  });

  it('HIS-3: rejected undo/redo (returns a string decline), no-history undo/redo publish nothing', () => {
    resetDoc();
    const before = snap();
    const rec = record();
    const undoResult = st().undo();
    const redoResult = st().redo();
    rec.stop();
    expect(typeof undoResult === 'undefined' || typeof undoResult === 'string').toBe(true);
    expect(typeof redoResult === 'undefined' || typeof redoResult === 'string').toBe(true);
    expect(rec.publishes.length, 'HIS-3: empty history undo/redo publish nothing').toBe(0);
    expect(typeof before.structureRev, 'HIS-3: structureRev must be a number').toBe('number');
    expect(typeof before.selectionRev, 'HIS-3: selectionRev must be a number').toBe('number');
    expect(st().structureRev).toBe(before.structureRev);
    expect(st().selectionRev).toBe(before.selectionRev);
  });

  it('HIS-4: edit -> undo -> redo -> undo never revisits a past counter value', () => {
    resetDoc();
    const id = st().doc.activeLayerId!;
    const seen: Array<{ s: number; t: number }> = [];
    const push = () => seen.push({ s: st().selectionRev as number, t: st().structureRev as number });
    push();
    st().setLayerProps(id, { name: 'a' });
    push();
    st().undo();
    push();
    st().redo();
    push();
    st().undo();
    push();
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].s, `HIS-4[${i}] selectionRev non-decreasing`).toBeGreaterThanOrEqual(seen[i - 1].s);
      expect(seen[i].t, `HIS-4[${i}] structureRev non-decreasing`).toBeGreaterThanOrEqual(seen[i - 1].t);
    }
  });

  it('HIS-5a: undo targeting a non-focused frame after navigating away makes no new-counter publishes', () => {
    setupFocusedFrame1FloodFill();
    st().gotoAnimFrame(0);
    const before = snap();
    const { publishes, stop } = record();
    st().undo();
    stop();

    assertInvariants('HIS-5a', before, publishes);
    expect(publishes.length, 'HIS-5a: no publishes').toBe(0);
    expectRevs('HIS-5a: revs flat', snap(), before.selectionRev as number, before.structureRev as number);
  });

  it('HIS-5b: redo for an owning-frame undo, after navigating away, publishes once with selectionRev flat', () => {
    setupFocusedFrame1FloodFill();
    st().undo(); // HIS-1: undo performed on the owning (then-focused) frame
    st().gotoAnimFrame(0);
    const before = snap();
    const { publishes, stop } = record();
    st().redo();
    stop();

    assertInvariants('HIS-5b', before, publishes);
    expect(publishes.length, 'HIS-5b: exactly one publish').toBe(1);

    const after = snap();
    expect(after.selectionRev, 'HIS-5b: selectionRev flat').toBe(before.selectionRev);

    const structDelta = (after.structureRev as number) - (before.structureRev as number);
    expect([0, 1], 'HIS-5b: structureRev delta in {0,1}, not asserted to a fixed value').toContain(structDelta);
  });

  // ---- PUB rows ----
  it('PUB-1: an updater that throws (e.g. Duplicate page ID) leaves counters and identity untouched', () => {
    resetDoc();
    const otherPageId = st().addPage({ width: 8, height: 8 });
    const firstPageId = st().project.pages.find((p) => p.id !== otherPageId)!.id;
    st().selectPage(firstPageId);
    const before = st();
    const beforeSnap = snap();
    expect(() => setStateLoose({ doc: { ...before.doc, id: otherPageId } })).toThrow(/Duplicate page ID/);
    expect(st()).toBe(before);
    expect(st().selectionRev).toBe(beforeSnap.selectionRev);
    expect(st().structureRev).toBe(beforeSnap.structureRev);
  });

  it('PUB-2: a throwing subscriber does not block the counter update or double-apply it', () => {
    resetDoc();
    const id = st().doc.activeLayerId!;
    const before = snap();
    const failing = useStore.subscribe(() => {
      throw new Error('Injected observer exception');
    });
    try {
      expect(() => st().setLayerProps(id, { visible: false })).toThrow(/Injected/);
    } finally {
      failing();
    }
    expectRevs('PUB-2', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
  });

  it('PUB-3: reentrant publish of a different event type (outer structural, inner selection) notifies once each', () => {
    resetDoc();
    const otherId = st().doc.activeLayerId!;
    st().addLayer();
    expect(st().doc.activeLayerId, 'PUB-3: addLayer changed active id').not.toBe(otherId);
    const before = snap();
    let fired = false;
    const unsub = useStore.subscribe(() => {
      if (fired) return;
      fired = true;
      st().selectRect({ x: 0, y: 0, w: 2, h: 2 });
    });
    try {
      st().selectLayer(otherId);
    } finally {
      unsub();
    }
    expectRevs('PUB-3', snap(), (before.selectionRev as number) + 1, (before.structureRev as number) + 1);
  });

  it('PUB-3b: reentrant publish of the same event type (outer and inner structural) notifies twice, non-decreasing', () => {
    resetDoc();
    st().addLayer();
    const idA = st().doc.activeLayerId!;
    st().addLayer();
    const idB = st().doc.activeLayerId!;
    st().selectLayer(idA);
    expect(st().doc.activeLayerId, 'PUB-3b: selectLayer(idA) changed active id').toBe(idA);
    const before = snap();
    const seen: number[] = [];
    let fired = false;
    const unsub = useStore.subscribe(() => {
      seen.push(st().structureRev as number);
      if (fired) return;
      fired = true;
      st().selectLayer(idA);
    });
    try {
      st().selectLayer(idB);
    } finally {
      unsub();
    }
    expect(seen.length, 'PUB-3b: two publishes observed').toBe(2);
    expect(seen[1], 'PUB-3b: non-decreasing within the nested call').toBeGreaterThanOrEqual(seen[0]);
    expectRevs('PUB-3b', snap(), before.selectionRev as number, (before.structureRev as number) + 2);
  });

  it('PUB-3c: reentrant outer literal merge advances structureRev and selectionRev per publication', () => {
    const { baseline, records } = runReentrantPublication(false);
    const n = baseline.structureRev ?? 0;
    const m = baseline.selectionRev ?? 0;

    expect(records).toHaveLength(3);
    expect(records[0].structureRev).toBe(n + 1);
    expect(records[0].selectionRev).toBe(m);
    expect(records[1].structureRev).toBe(n + 1);
    expect(records[1].selectionRev).toBe(m + 1);
    expect(records[2].structureRev).toBe(n + 2);
    expect(records[2].selectionRev).toBe(m + 2);
  });

  it('PUB-3d: reentrant outer identity merge still advances structureRev and selectionRev per publication', () => {
    const { baseline, records } = runReentrantPublication(true);
    const n = baseline.structureRev ?? 0;
    const m = baseline.selectionRev ?? 0;

    expect(records).toHaveLength(3);
    expect(records[0].structureRev).toBe(n + 1);
    expect(records[0].selectionRev).toBe(m);
    expect(records[1].structureRev).toBe(n + 1);
    expect(records[1].selectionRev).toBe(m + 1);
    expect(records[2].structureRev).toBe(n + 2);
    expect(records[2].selectionRev).toBe(m + 2);

    const finalState = records[2].state;
    expect(finalState).not.toBe(baseline);

    const { structureRev: _finalS, selectionRev: _finalSel, ...finalRest } =
      finalState as RevisionState;
    const { structureRev: _baseS, selectionRev: _baseSel, ...baselineRest } =
      baseline as RevisionState;
    expect(finalRest).toEqual(baselineRest);
  });

  it('PUB-4: a public setState({doc:{...doc, selection}}) bumps selectionRev only (object and function form)', () => {
    resetDoc();
    const before = snap();
    setStateLoose({ doc: { ...st().doc, selection: { mask: fullMask(8, 8), width: 8, height: 8 } } });
    expectRevs('PUB-4 object', snap(), (before.selectionRev as number) + 1, before.structureRev as number);

    const before2 = snap();
    setStateLoose((s: BaseState) => ({ doc: { ...s.doc, selection: null } }));
    expectRevs('PUB-4 function', snap(), (before2.selectionRev as number) + 1, before2.structureRev as number);
  });

  it('PUB-4b: a public setState({doc:{...doc, layers: reordered}}) bumps structureRev only', () => {
    resetDoc();
    st().addLayer();
    const before = snap();
    const doc = st().doc;
    setStateLoose({ doc: { ...doc, layers: [...doc.layers].reverse() } });
    expectRevs('PUB-4b', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
  });

  it('PUB-4c: setState({pageSession: current + 1}) with doc/project/timeline references reused bumps structureRev only', () => {
    resetDoc();
    const before = snap();
    const { doc, project, timeline, pageSession } = st();
    const rec = record();
    setStateLoose({ pageSession: pageSession + 1, doc, project, timeline });
    rec.stop();
    expect(rec.publishes.length, 'PUB-4c: exactly one publish').toBe(1);
    const after = rec.publishes[0];
    expect(after.doc, 'PUB-4c: doc reference unchanged').toBe(before.doc);
    expect(after.project, 'PUB-4c: project reference unchanged').toBe(before.project);
    expect(after.timeline, 'PUB-4c: timeline reference unchanged').toBe(before.timeline);
    expect(after.rev, 'PUB-4c: legacy rev unchanged').toBe(before.rev);
    expect(after.previewRev, 'PUB-4c: legacy previewRev unchanged').toBe(before.previewRev);
    expect(after.isStroking, 'PUB-4c: legacy isStroking unchanged').toBe(before.isStroking);
    expectRevs('PUB-4c', after, before.selectionRev as number, (before.structureRev as number) + 1);
  });

  it('PUB-4c-decrease: a pageSession write to a lower value still bumps structureRev (value comparison, not monotonic input)', () => {
    resetDoc();
    const before = snap();
    setStateLoose({ pageSession: before.pageSession - 1 });
    expectRevs('PUB-4c-decrease', snap(), before.selectionRev as number, (before.structureRev as number) + 1);
    expect(st().structureRev as number, 'structureRev itself never decreases').toBeGreaterThanOrEqual(before.structureRev as number);
  });

  it('PUB-5: setState(s => s) / setState(getState()) publish nothing', () => {
    resetDoc();
    const before = snap();
    const rec = record();
    setStateLoose((s: BaseState) => s);
    setStateLoose(useStore.getState());
    rec.stop();
    expect(rec.publishes.length, 'PUB-5: no publish for an identity patch').toBe(0);
    expect(typeof before.selectionRev, 'PUB-5: selectionRev must be a number').toBe('number');
    expect(typeof before.structureRev, 'PUB-5: structureRev must be a number').toBe('number');
    expect(st().selectionRev).toBe(before.selectionRev);
    expect(st().structureRev).toBe(before.structureRev);
  });

  it('PUB-5b: setState({}) / setState({doc: same reference}) publish (new container) but counters stay flat', () => {
    resetDoc();
    const before = snap();
    const doc = st().doc;
    const rec = record();
    setStateLoose({});
    setStateLoose({ doc });
    rec.stop();
    // Base evidence (store.ts:775,836): setActiveDocument always calls the
    // underlying zustand setState with replace=true and returns a freshly
    // merged object even for a no-op patch, so a publish does occur here.
    expect(rec.publishes.length, 'PUB-5b: a publish occurs even for a same-content patch').toBeGreaterThan(0);
    for (const p of rec.publishes) {
      expect(p.selectionRev, 'PUB-5b: selectionRev flat').toBe(before.selectionRev);
      expect(p.structureRev, 'PUB-5b: structureRev flat').toBe(before.structureRev);
    }
  });

  it('PUB-6: injected selectionRev/structureRev values in a patch are ignored; a legitimate change still applies', () => {
    resetDoc();
    const baseline = useStore.getState();
    const before = snap();
    const { publishes, stop } = record();
    try {
      setStateLoose({
        selectionRev: 999,
        structureRev: -1,
        primary: { ...baseline.primary, r: (baseline.primary.r + 1) % 256 },
      });
      const expectedPrimary = { ...baseline.primary, r: (baseline.primary.r + 1) % 256 };
      expect(st().primary, 'PUB-6: legitimate primary change still applied').toEqual(expectedPrimary);
      expect(st().doc, 'PUB-6: doc ref unchanged').toBe(baseline.doc);
      expect(st().project, 'PUB-6: project ref unchanged').toBe(baseline.project);
      expect(st().timeline, 'PUB-6: timeline ref unchanged').toBe(baseline.timeline);
      expectRevs('PUB-6', snap(), before.selectionRev as number, before.structureRev as number);
      expect(publishes.length, 'PUB-6: exactly one publication').toBe(1);
    } finally {
      stop();
      setStateLoose(baseline, true);
    }
  });

  it('PUB-7: setState(state, true) full-replace scenarios keep both new counters numeric and non-decreasing', () => {
    resetDoc();
    const baseline = useStore.getState();
    try {
      // Scenario A: replace with a genuinely past full-state snapshot captured before further edits.
      const pastState = useStore.getState();
      st().setLayerProps(st().doc.activeLayerId!, { name: 'pub7-a' });
      let before = snap();
      const rec1 = record();
      setStateLoose(pastState, true);
      rec1.stop();
      assertInvariants('PUB-7 past-state replace', before, rec1.publishes);
      expect(st().doc.id, 'PUB-7: doc valid after past-state replace').toBe(pastState.doc.id);
      expect(st().project.id, 'PUB-7: project valid after past-state replace').toBe(pastState.project.id);
      expect(st().timeline.currentIndex, 'PUB-7: timeline valid after past-state replace').toBe(pastState.timeline.currentIndex);

      // Scenario B: replace with the store's own initial state.
      before = snap();
      const rec2 = record();
      setStateLoose(useStore.getInitialState(), true);
      rec2.stop();
      assertInvariants('PUB-7 getInitialState replace', before, rec2.publishes);
      expect(st().doc, 'PUB-7: doc valid after getInitialState replace').toBeDefined();
      expect(st().project, 'PUB-7: project valid after getInitialState replace').toBeDefined();
      expect(st().timeline, 'PUB-7: timeline valid after getInitialState replace').toBeDefined();

      // Scenario C: replace with a fresh captured copy that has the (not-yet-existing on base) new keys removed.
      resetDoc();
      const activeId = st().doc.activeLayerId!;
      st().setLayerProps(activeId, { name: 'pub7-c-legacy' });
      const fresh = useStore.getState() as RevisionState;
      const { selectionRev: _sr, structureRev: _str, ...withoutNewKeys } = fresh;
      before = snap();
      const rec3 = record();
      setStateLoose(withoutNewKeys, true);
      rec3.stop();
      assertInvariants('PUB-7 keys-removed replace', before, rec3.publishes);
      expect(
        st().doc.layers.find((l) => l.id === activeId)?.name,
        'PUB-7: supplied legacy value retained after replace',
      ).toBe('pub7-c-legacy');
      expect(st().project.id, 'PUB-7: project valid after keys-removed replace').toBe(fresh.project.id);
      expect(st().timeline.currentIndex, 'PUB-7: timeline valid after keys-removed replace').toBe(fresh.timeline.currentIndex);

      for (const pubs of [rec1.publishes, rec2.publishes, rec3.publishes]) {
        for (const p of pubs) {
          expect(typeof p.selectionRev, 'PUB-7: selectionRev numeric per publication').toBe('number');
          expect(typeof p.structureRev, 'PUB-7: structureRev numeric per publication').toBe('number');
        }
      }
    } finally {
      setStateLoose(baseline, true);
    }
  });

  // ---- ASY rows ----
  describe('ASY-2: pending load invalidated by selection-only and structure-only edits', () => {
    type Scenario = { label: string; edit: () => void; dSel: number; dStruct: number };

    const scenarios: Scenario[] = [
      {
        label: 'ASY-2a selectRect',
        edit: () => st().selectRect({ x: 2, y: 2, w: 2, h: 2 }),
        dSel: 1,
        dStruct: 0,
      },
      {
        label: 'ASY-2b selectLayer(other id)',
        edit: () => {
          const otherLayerId = st().doc.layers.find(l => l.id !== st().doc.activeLayerId)!.id;
          st().selectLayer(otherLayerId);
        },
        dSel: 0,
        dStruct: 1,
      },
    ];

    it.each(scenarios)('$label', async ({ label, edit, dSel, dStruct }) => {
      resetDoc();
      const pendingDoc = { ...st().doc, name: 'should-not-load' };
      let resolveLoad!: (doc: BaseState['doc']) => void;
      const pending = new Promise<BaseState['doc']>(resolve => { resolveLoad = resolve; });
      const loadResult = st().loadDocumentAsync(pending);

      // Edit phase: exactly one publication, counters advanced as expected, legacy rev untouched.
      const before = snap();
      const editRec = record();
      try {
        edit();
      } finally {
        editRec.stop();
      }
      expect(editRec.publishes).toHaveLength(1);
      assertInvariants(label, before, editRec.publishes);
      const expectedSel = (before.selectionRev as number) + dSel;
      const expectedStruct = (before.structureRev as number) + dStruct;
      expectRevs(label, snap(), expectedSel, expectedStruct);
      expect(snap().rev).toBe(before.rev);

      const editedDoc = st().doc;
      const editedSelection = editedDoc.selection;
      const editedActiveLayerId = editedDoc.activeLayerId;

      // Load phase: resolve with a valid (non-null) doc; must still be rejected as stale.
      const loadRec = record();
      let loaded: boolean;
      try {
        resolveLoad(pendingDoc);
        loaded = await loadResult;
      } finally {
        loadRec.stop();
      }
      expect(loaded).toBe(false);
      expect(loadRec.publishes).toHaveLength(0);

      // Edited state fully retained.
      expect(st().doc).toBe(editedDoc);
      expect(st().doc.name).not.toBe('should-not-load');
      expect(st().doc.selection).toBe(editedSelection);
      expect(st().doc.activeLayerId).toBe(editedActiveLayerId);
      expectRevs(`${label} after load`, snap(), expectedSel, expectedStruct);
      expect(snap().rev).toBe(before.rev);
    });
  });

  it('ASY-4: an applied load (resolved, matches the current race token) bumps structureRev exactly once, for sync, re-saved, and async loads', async () => {
    resetDoc();
    const beforeSync = snap();
    const recSync = record();
    st().loadDocument(st().doc);
    recSync.stop();
    expect(recSync.publishes.length, 'ASY-4 sync: exactly one publish').toBe(1);
    expectRevs('ASY-4 sync', recSync.publishes[0], beforeSync.selectionRev as number, (beforeSync.structureRev as number) + 1);

    const savedJson = st().saveBookJson();
    const beforeReload1 = snap();
    const recReload1 = record();
    st().loadBookJson(savedJson);
    recReload1.stop();
    expect(recReload1.publishes.length, 'ASY-4 reload 1: exactly one publish').toBe(1);
    expectRevs('ASY-4 reload 1', recReload1.publishes[0], beforeReload1.selectionRev as number, (beforeReload1.structureRev as number) + 1);

    const beforeReload2 = snap();
    const recReload2 = record();
    st().loadBookJson(savedJson);
    recReload2.stop();
    expect(recReload2.publishes.length, 'ASY-4 reload 2: exactly one publish').toBe(1);
    expectRevs('ASY-4 reload 2', recReload2.publishes[0], beforeReload2.selectionRev as number, (beforeReload2.structureRev as number) + 1);

    const before = snap();
    const nextDoc = { ...st().doc, name: 'async-loaded' };
    const pending = Promise.resolve(nextDoc);
    const rec = record();
    const applied = await st().loadDocumentAsync(pending);
    rec.stop();
    expect(applied).toBe(true);
    expect(rec.publishes.length, 'ASY-4 async: exactly one publish for an applied load').toBe(1);
    expectRevs('ASY-4 async', rec.publishes[0], before.selectionRev as number, (before.structureRev as number) + 1);
  });
});

describe('P1-REV-A COMPAT: legacy rev/previewRev/isStroking/canUndo/canRedo (expected green on 737d7f5)', () => {
  it('SEL rows: legacy rev and previewRev stay flat across every selection op', () => {
    resetDoc();
    const before = { rev: st().rev, previewRev: st().previewRev };
    st().selectRect({ x: 0, y: 0, w: 2, h: 2 });
    st().clearSelection();
    st().setSelection(null, 'subtract');
    expect(st().rev).toBe(before.rev);
    expect(st().previewRev).toBe(before.previewRev);
  });

  it('PRV-1/2/3: beginStroke/extendStroke bump previewRev only; endStroke bumps rev and clears isStroking', () => {
    resetDoc();
    st().setTool('brush');
    st().setBrush({ size: 2, tip: undefined, pressureSize: false, pressureOpacity: false });
    st().setPrimary({ r: 1, g: 2, b: 3, a: 255 });
    const beforeRev = st().rev;
    const beforePreview = st().previewRev;
    st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
    expect(st().previewRev).toBe(beforePreview + 1);
    expect(st().rev).toBe(beforeRev);
    expect(st().isStroking).toBe(true);
    st().extendStroke({ x: 2, y: 2, pressure: 1, t: 1 });
    expect(st().previewRev).toBe(beforePreview + 2);
    st().endStroke();
    expect(st().rev).toBe(beforeRev + 1);
    expect(st().isStroking).toBe(false);
  });

  it('STR-6/6b: selectLayer never bumps legacy rev regardless of target', () => {
    resetDoc();
    st().addLayer();
    const otherId = st().doc.layers.find((l) => l.id !== st().doc.activeLayerId)!.id;
    const before = st().rev;
    st().selectLayer(otherId);
    st().selectLayer(otherId);
    expect(st().rev).toBe(before);
  });

  it('STR-9/9b/9c: addAnimFrame/insertTweenFrames/captureCurrentFrame keep legacy rev flat; gotoAnimFrame/removeAnimFrame bump it', () => {
    resetDoc();
    const before = st().rev;
    st().addAnimFrame();
    expect(st().rev).toBe(before);
    st().insertTweenFrames(0, 1);
    expect(st().rev).toBe(before);
    st().captureCurrentFrame();
    expect(st().rev).toBe(before);
    st().gotoAnimFrame(0);
    expect(st().rev).toBe(before + 1);
    st().addAnimFrame();
    const beforeRemove = st().rev;
    st().removeAnimFrame(1);
    expect(st().rev).toBe(beforeRemove + 1);
  });

  it('PUB-1: a Duplicate-page-ID patch throws and leaves the exact prior state object in place', () => {
    resetDoc();
    const otherPageId = st().addPage({ width: 8, height: 8 });
    const firstPageId = st().project.pages.find((p) => p.id !== otherPageId)!.id;
    st().selectPage(firstPageId);
    const before = st();
    expect(() => setStateLoose({ doc: { ...before.doc, id: otherPageId } })).toThrow(/Duplicate page ID/);
    expect(st()).toBe(before);
    expect(st().doc).toBe(before.doc);
    expect(st().project).toBe(before.project);
  });

  it('PUB-5: setState(s => s) / setState(getState()) do not notify subscribers', () => {
    resetDoc();
    let notified = false;
    const unsub = useStore.subscribe(() => { notified = true; });
    try {
      setStateLoose((s: BaseState) => s);
      setStateLoose(useStore.getState());
    } finally {
      unsub();
    }
    expect(notified).toBe(false);
  });

  it('PUB-5b: setState({}) / setState({doc: same reference}) do notify subscribers (replace=true always, store.ts:775)', () => {
    resetDoc();
    let notifications = 0;
    const unsub = useStore.subscribe(() => { notifications++; });
    try {
      setStateLoose({});
      setStateLoose({ doc: st().doc });
    } finally {
      unsub();
    }
    expect(notifications).toBeGreaterThan(0);
  });

  it('PUB-4c: setState({pageSession}) does not disturb legacy rev/previewRev/isStroking, preserves doc/project/timeline references, and publishes once', () => {
    resetDoc();
    const before = { rev: st().rev, previewRev: st().previewRev, isStroking: st().isStroking, doc: st().doc, project: st().project, timeline: st().timeline };
    let notifications = 0;
    const unsub = useStore.subscribe(() => { notifications++; });
    try {
      setStateLoose({ pageSession: st().pageSession + 1 });
    } finally {
      unsub();
    }
    expect(notifications).toBe(1);
    expect(st().rev).toBe(before.rev);
    expect(st().previewRev).toBe(before.previewRev);
    expect(st().isStroking).toBe(before.isStroking);
    expect(st().doc, 'PUB-4c: doc reference unchanged').toBe(before.doc);
    expect(st().project, 'PUB-4c: project reference unchanged').toBe(before.project);
    expect(st().timeline, 'PUB-4c: timeline reference unchanged').toBe(before.timeline);
  });

  it('PUB-3c: reentrant outer literal merge publishes exactly three times with legacy rollback', () => {
    const { records } = runReentrantPublication(false);
    expect(records).toHaveLength(3);

    expect(records[0].refsSame).toEqual([true, true, true]);
    expect(records[0].pageSessionDelta).toBe(1);
    expect(records[0].hasSelection).toBe(false);
    expect(records[0].primarySame).toBe(true);
    expect(records[0].rev).toBe(0);
    expect(records[0].previewRev).toBe(0);
    expect(records[0].isStroking).toBe(false);

    expect(records[1].refsSame).toEqual([false, false, true]);
    expect(records[1].pageSessionDelta).toBe(1);
    expect(records[1].hasSelection).toBe(true);
    expect(records[1].primarySame).toBe(true);
    expect(records[1].rev).toBe(0);
    expect(records[1].previewRev).toBe(0);
    expect(records[1].isStroking).toBe(false);

    expect(records[2].refsSame).toEqual([true, true, true]);
    expect(records[2].pageSessionDelta).toBe(0);
    expect(records[2].hasSelection).toBe(false);
    expect(records[2].primarySame).toBe(false);
    expect(records[2].rev).toBe(0);
    expect(records[2].previewRev).toBe(0);
    expect(records[2].isStroking).toBe(false);
  });

  it('PUB-3d: reentrant outer identity merge publishes exactly three times and restores legacy state', () => {
    const { baseline, records } = runReentrantPublication(true);
    expect(records).toHaveLength(3);

    expect(records[0].refsSame).toEqual([true, true, true]);
    expect(records[0].pageSessionDelta).toBe(1);
    expect(records[0].hasSelection).toBe(false);
    expect(records[0].primarySame).toBe(true);
    expect(records[0].rev).toBe(0);
    expect(records[0].previewRev).toBe(0);
    expect(records[0].isStroking).toBe(false);

    expect(records[1].refsSame).toEqual([false, false, true]);
    expect(records[1].pageSessionDelta).toBe(1);
    expect(records[1].hasSelection).toBe(true);
    expect(records[1].primarySame).toBe(true);
    expect(records[1].rev).toBe(0);
    expect(records[1].previewRev).toBe(0);
    expect(records[1].isStroking).toBe(false);

    expect(records[2].refsSame).toEqual([true, true, true]);
    expect(records[2].pageSessionDelta).toBe(0);
    expect(records[2].hasSelection).toBe(false);
    expect(records[2].primarySame).toBe(true);
    expect(records[2].rev).toBe(0);
    expect(records[2].previewRev).toBe(0);
    expect(records[2].isStroking).toBe(false);

    const finalState = records[2].state as unknown as Record<string, unknown>;
    const baselineState = baseline as unknown as Record<string, unknown>;
    const counterKeys = new Set(['structureRev', 'selectionRev']);
    for (const key of Object.keys(baselineState)) {
      if (counterKeys.has(key)) continue;
      expect(finalState[key]).toBe(baselineState[key]);
    }
  });

  it('HIS-5a (compat): undo targeting a non-focused frame, after navigating away, is a legacy no-op', () => {
    setupFocusedFrame1FloodFill();
    st().gotoAnimFrame(0);
    const before = snap();
    const { publishes, stop } = record();
    const result = st().undo();
    stop();

    expect(result, 'HIS-5a: undo() return value').toBeUndefined();
    expect(publishes.length, 'HIS-5a: no publishes').toBe(0);
    expect(st().historyNotice, 'HIS-5a: no historyNotice').toBeNull();
    expect(st().doc, 'HIS-5a: doc identity unchanged').toBe(before.doc);
    expect(st().project, 'HIS-5a: project identity unchanged').toBe(before.project);
    expect(st().timeline, 'HIS-5a: timeline identity unchanged').toBe(before.timeline);
    expect(st().rev, 'HIS-5a: rev unchanged').toBe(before.rev);
    expect(st().previewRev, 'HIS-5a: previewRev unchanged').toBe(before.previewRev);
    expect(st().isStroking, 'HIS-5a: isStroking unchanged').toBe(before.isStroking);
    expect(st().timeline.currentIndex, 'HIS-5a: focus unchanged').toBe(0);
  });

  it('HIS-5b (compat): redo for an owning-frame undo, after navigating away, raises an owner-frame historyNotice without moving focus', () => {
    setupFocusedFrame1FloodFill();
    const ownerFrameId = st().timeline.frames[1].id;
    st().undo();
    st().gotoAnimFrame(0);
    const before = snap();
    const { publishes, stop } = record();
    const result = st().redo();
    stop();

    expect(result, 'HIS-5b: redo() return value').toBeUndefined();
    expect(publishes.length, 'HIS-5b: exactly one publish').toBe(1);
    expect(st().historyNotice, 'HIS-5b: historyNotice present').not.toBeNull();
    expect(st().historyNotice?.frameId, 'HIS-5b: historyNotice targets owning frame').toBe(ownerFrameId);
    expect(st().timeline.currentIndex, 'HIS-5b: focus unchanged').toBe(0);
    expect(st().rev, 'HIS-5b: rev increments by 1').toBe((before.rev as number) + 1);
    expect(st().previewRev, 'HIS-5b: previewRev unchanged').toBe(before.previewRev);
    expect(st().isStroking, 'HIS-5b: isStroking unchanged').toBe(before.isStroking);
    expect(st().doc, 'HIS-5b: doc identity unchanged').toBe(before.doc);
    expect(st().project, 'HIS-5b: project identity unchanged').toBe(before.project);
    expect(st().timeline, 'HIS-5b: timeline identity changed').not.toBe(before.timeline);
  });

  it('ASY-1: a stale/superseded loadDocumentAsync resolves to false and does not mutate the live doc', async () => {
    resetDoc();
    const docBefore = st().doc;
    let resolveLoser!: (value: BaseState['doc'] | null) => void;
    const loserPending = new Promise<BaseState['doc'] | null>((resolve) => { resolveLoser = resolve; });
    const loserPromise = st().loadDocumentAsync(loserPending);
    st().loadDocument({ ...st().doc, name: 'winner' }); // supersedes the pending loser via workspaceRevision
    resolveLoser({ ...docBefore, name: 'loser' });
    const loserApplied = await loserPromise;
    expect(loserApplied).toBe(false);
    expect(st().doc.name).toBe('winner');
  });

  it('ASY-3: changing only tool/viewport settings while a load is pending does not block the load from applying', async () => {
    resetDoc();
    let resolvePending!: (value: BaseState['doc'] | null) => void;
    const pending = new Promise<BaseState['doc'] | null>((resolve) => { resolvePending = resolve; });
    const loadPromise = st().loadDocumentAsync(pending);
    st().setTool('eraser');
    st().setViewport({ zoom: 3 } as never);
    resolvePending({ ...st().doc, name: 'tool-only-pending-load' });
    const applied = await loadPromise;
    expect(applied).toBe(true);
    expect(st().doc.name).toBe('tool-only-pending-load');
  });

  it('ASY-5: loading malformed project JSON throws and leaves the workspace unchanged', () => {
    resetDoc();
    const before = st();
    expect(() => st().loadProjectJson('{not valid json')).toThrow();
    expect(st()).toBe(before);
  });
});

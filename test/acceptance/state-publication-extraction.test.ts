import { afterEach, describe, expect, it } from 'vitest';
import { getActiveStroke, useStore } from '../../src/state/store';
import { deserializePaintBook } from '../../src/io/book';
import { deserializeProject } from '../../src/io/project';

type State = ReturnType<typeof useStore.getState>;
const st = useStore.getState;
const deltaKeys = ['rev', 'previewRev', 'selectionRev', 'structureRev'] as const;
const deltas = (after: State, before: State) => deltaKeys.map((key) => after[key] - before[key]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function active(doc: State['doc']) {
  const layer = doc.layers.find((item) => item.id === doc.activeLayerId);
  if (!layer) throw new Error('Expected an active layer in the fixture');
  return layer;
}

const stageSet = useStore.setState as unknown as (
  update: Partial<State> | ((state: State) => Partial<State>),
  replace?: boolean,
  stage?: { commit?: () => void },
) => void;

describe('C10-C13 publication invariants', () => {
  describe('C10 diagnostic scenarios', () => {
    type Observation = { delta: number[]; alias: boolean; selection: boolean; stroke: boolean };
    const observations: Observation[] = [];
    let unsubscribe: (() => void) | undefined;
    afterEach(() => {
      unsubscribe?.();
      unsubscribe = undefined;
      observations.length = 0;
    });
    function record() {
      unsubscribe = useStore.subscribe((after, before) => {
        const page = after.project.pages.find((item) => item.id === after.project.activePageId);
        observations.push({
          delta: deltas(after, before),
          alias: page === after.doc,
          selection: Boolean(after.doc.selection),
          stroke: after.isStroking,
        });
      });
      return unsubscribe;
    }
    const take = () => observations.splice(0);

    it('ignores a no-op setState', () => {
      st().newDocument(8, 8, 'publication edge');
      const off = record();
      const initial = st();
      useStore.setState(state => state);
      expect(st()).toBe(initial);
      expect(take()).toEqual([]);
      off();
    });

    it('emits aliased, pre- and post-assignment events for a reentrant selectRect inside setState', () => {
      st().newDocument(8, 8, 'publication edge');
      const off = record();
      useStore.setState(state => {
        st().selectRect({ x: 1, y: 1, w: 3, h: 3 });
        return state;
      });
      expect(take()).toEqual([
        { delta: [0, 0, 1, 0], alias: true, selection: true, stroke: false },
        { delta: [0, 0, 1, 0], alias: true, selection: false, stroke: false },
      ]);
      off();
    });

    it('rejects a malformed assignment and later applies a queued async load once resolved', async () => {
      st().newDocument(8, 8, 'queued load');
      const rejected = deferred<State['doc']>();
      const pending = st().loadDocumentAsync(rejected.promise);
      const off = record();
      const beforeMalformed = st();
      expect(() =>
        useStore.setState({ project: { ...st().project, activePageId: 'absent' } })
      ).toThrow(/Missing active page/);
      expect(st()).toBe(beforeMalformed);
      expect(take()).toEqual([]);
      rejected.resolve({ ...st().doc, name: 'fresh after failed publication' });
      expect(await pending).toBe(true);
      expect(take()).toEqual([
        { delta: [1, 0, 0, 1], alias: true, selection: false, stroke: false },
      ]);
      off();
      expect(st().doc.name).toBe('fresh after failed publication');
    });

    it('propagates a reentrant subscriber throw while still applying its state change and keeping cleanup guaranteed', () => {
      st().newDocument(8, 8, 'listener failure');
      const off = record();
      const listenerError = new Error('listener after assignment');
      let called = false;
      const reentrant = useStore.subscribe(() => {
        if (called) return;
        called = true;
        st().setTool('eraser');
        throw listenerError;
      });
      try {
        expect(() => st().selectRect({ x: 0, y: 0, w: 2, h: 2 })).toThrow(listenerError);
      } finally {
        reentrant();
        off();
      }
      expect(take()).toEqual([
        { delta: [0, 0, 1, 0], alias: true, selection: true, stroke: false },
        { delta: [0, 0, 0, 0], alias: true, selection: true, stroke: false },
      ]);
      expect(Boolean(st().doc.selection)).toBe(true);
      expect(st().tool).toBe('eraser');
    });

    it('rejects a malformed assignment mid-stroke without altering the mask, then continues the gesture to completion', () => {
      st().newDocument(8, 8, 'gesture during rejected replacement');
      st().setTool('eraser');
      st().setMaskEditMode(true);
      st().setBrush({ size: 2, opacity: 1, flow: 1 });
      st().addLayerMask(active(st().doc).id);
      st().beginStroke({ x: 1, y: 1, pressure: 1, t: 0 });
      expect(st().isStroking).toBe(true);
      const activeState = st();
      const firstMask = active(activeState.doc).mask;
      const off = record();
      expect(() =>
        useStore.setState({ project: { ...st().project, activePageId: 'absent' } })
      ).toThrow(/Missing active page/);
      expect(st()).toBe(activeState);
      expect(active(st().doc).mask).toBe(firstMask);
      expect(take()).toEqual([]);
      st().extendStroke({ x: 4, y: 4, pressure: 1, t: 1 });
      st().endStroke();
      expect(take()).toEqual([
        { delta: [1, 0, 0, 0], alias: true, selection: false, stroke: true },
        { delta: [0, 0, 0, 0], alias: true, selection: false, stroke: false },
      ]);
      expect(st().isStroking).toBe(false);
      off();
    });
  });

  describe('C11 rejected state publications leave the store untouched', () => {
    const pixels = (): number[] => Array.from(active(st().doc).pixels ?? []);
    const message = (re: RegExp) => (caught: unknown): void => {
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof Error ? caught.message : '').toMatch(re);
    };

    const check = (reject: (before: State, b: string) => void, verify: (caught: unknown) => void): void => {
      st().newDocument(8, 8, 'A');
      const a = st().doc.id;
      const b = st().addPage({ width: 8, height: 8, name: 'B' });
      st().selectPage(a);
      expect(b).not.toBe(a);
      expect(st().doc.id).toBe(a);
      expect(st().canUndo).toBe(false);
      const initial = pixels();
      expect(initial.length).toBe(8 * 8 * 4);
      expect(initial.every((v) => v === 0)).toBe(true);

      st().floodFillAt(1, 1);
      const filled = pixels();
      expect(filled).not.toEqual(initial);

      const before = st();
      const json = before.saveBookJson();
      const canUndo = before.canUndo;
      expect(canUndo).toBe(true);

      let notifications = 0;
      let caught: unknown;
      const unsubscribe = useStore.subscribe(() => {
        notifications += 1;
      });
      try {
        try {
          reject(before, b);
        } catch (e) {
          caught = e;
        }
      } finally {
        unsubscribe();
      }

      verify(caught);
      expect(st()).toBe(before);
      expect(notifications).toBe(0);
      expect(st().canUndo).toBe(canUndo);
      expect(st().saveBookJson()).toBe(json);
      expect(pixels()).toEqual(filled);

      st().undo();
      expect(pixels()).toEqual(initial);
      expect(st().canUndo).toBe(false);
    };

    it('C11 rejects a publication whose active page is missing', () => {
      check((before) => {
        useStore.setState({ project: { ...before.project, activePageId: 'not present' } });
      }, message(/Missing active page/));
    });

    it('C11 rejects a publication that duplicates an inactive page ID', () => {
      check((before, b) => {
        useStore.setState({ doc: { ...before.doc, id: b } });
      }, message(/Duplicate page ID/));
    });

    it('C11 propagates the exact error thrown by an updater', () => {
      const error = new Error('C11 updater failure');
      check(() => {
        useStore.setState(() => {
          throw error;
        });
      }, (caught) => expect(caught).toBe(error));
    });
  });

  describe('C12 function updater commit/publish ordering', () => {
    it('runs commit against the pre-update reference, notifies with the new reference, and bumps the revision exactly once', () => {
      st().newDocument(8, 8, 'c12 ordering');
      const before = st();
      const order: string[] = [];
      let refAtCommit: State | undefined;
      let revAtCommit: number | undefined;
      let refAtSubscriber: State | undefined;
      const unsub = useStore.subscribe(after => {
        order.push('subscriber');
        refAtSubscriber = after;
      });
      stageSet(
        s => {
          order.push('updater');
          return { rev: s.rev + 1 };
        },
        false,
        {
          commit: () => {
            order.push('commit');
            refAtCommit = st();
            revAtCommit = st().rev;
          },
        }
      );
      unsub();

      expect(order).toEqual(['updater', 'commit', 'subscriber']);
      expect(refAtCommit).toBe(before);
      expect(revAtCommit).toBe(before.rev);
      expect(refAtSubscriber).toBe(st());
      expect(refAtSubscriber).not.toBe(before);
      expect(st().rev).toBe(before.rev + 1);
    });
  });

  describe('C13 commit throw suppresses publication', () => {
    it('does not publish on commit throw, preserves the current revision, and still resolves a previously pending load as false', async () => {
      st().newDocument(8, 8, 'c13 commit throw');
      const { promise, resolve } = deferred<State['doc']>();
      const pending = st().loadDocumentAsync(promise);
      const before = st();
      const revBefore = st().rev;
      let subscriberCalls = 0;
      const unsub = useStore.subscribe(() => { subscriberCalls += 1; });
      const commitError = new Error('commit failure');

      try {
        expect(() =>
          stageSet(s => ({ rev: s.rev + 1 }), false, {
            commit: () => {
              throw commitError;
            },
          })
        ).toThrow(commitError);

        expect(st()).toBe(before);
        expect(st().rev).toBe(revBefore);
        expect(subscriberCalls).toBe(0);

        resolve(active(st().doc) as unknown as State['doc']);
        expect(await pending).toBe(false);
      } finally {
        unsub();
      }
    });
  });
});

describe('C14-C19 store behavior', () => {
  it('C14/C15 initial eraser mask dab exposes no preview leakage and commits nothing extra', () => {
    st().newDocument(8, 8, 'C14 C15');
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({ size: 2, hardness: 1, opacity: 1, flow: 1 });

    const observed: Array<{
      preview: number | null;
      canonical: number | null;
      project: number | null;
      book: number | null;
    }> = [];
    let count = 0;

    const off = useStore.subscribe((state) => {
      count++;
      if (count !== 1) return;
      const preview = active(state.doc).mask?.[36] ?? null;
      let canonical: number | null = null;
      let extraNotifications = 0;
      const innerOff = useStore.subscribe(() => {
        extraNotifications++;
      });
      try {
        stageSet((inner) => {
          canonical = active(inner.doc).mask?.[36] ?? null;
          return inner;
        });
      } finally {
        innerOff();
      }
      expect(extraNotifications).toBe(0);

      const project = deserializeProject(st().saveProjectJson());
      const book = deserializePaintBook(st().saveBookJson());
      const page = book.pages.find((p) => p.id === book.activePageId);
      observed.push({
        preview,
        canonical,
        project: active(project).mask?.[36] ?? null,
        book: page ? active(page).mask?.[36] ?? null : null,
      });
    });

    try {
      st().beginStroke({ x: 4, y: 4, pressure: 1, t: 0 });
    } finally {
      off();
    }

    expect(count).toBe(1);
    expect(observed).toEqual([{ preview: 0, canonical: null, project: null, book: null }]);
    st().endStroke();
  });

  it('C16 mask begin clears prior unmasked stroke and reports exact deltas', () => {
    st().newDocument(8, 8, 'C16');
    st().setMaskEditMode(false);
    st().setTool('brush');
    st().beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
    expect(getActiveStroke()).not.toBeNull();

    st().setMaskEditMode(true);
    st().setTool('eraser');
    st().setBrush({ size: 2, hardness: 1, opacity: 1, flow: 1 });

    const records: number[][] = [];
    const off = useStore.subscribe((after, prior) => {
      records.push(deltaKeys.map((k) => after[k] - prior[k]));
    });

    let beginResult: unknown, extendResult: unknown, endResult: unknown;
    try {
      beginResult = st().beginStroke({ x: 4, y: 4, pressure: 1, t: 1 });
      expect(getActiveStroke()).toBeNull();
      extendResult = st().extendStroke({ x: 6, y: 6, pressure: 1, t: 2 });
      endResult = st().endStroke();
    } finally {
      off();
    }

    expect(st().isStroking).toBe(false);
    expect(beginResult).toBeUndefined();
    expect(extendResult).toBeUndefined();
    expect(endResult).toBeUndefined();
    expect(records).toEqual([
      [1, 1, 0, 1],
      [1, 0, 0, 0],
      [0, 0, 0, 0],
    ]);
  });

  it('C17 undo triggered from a subscriber during page selection restores old page history', () => {
    st().newDocument(8, 8, 'C17 A');
    const pageA = st().doc.id;
    st().setTool('fill');
    st().floodFillAt(2, 2);
    expect(st().canUndo).toBe(true);

    const pageB = st().addPage({ width: 8, height: 8, name: 'C17 B' });
    expect(st().canUndo).toBe(false);

    let first: { undo: boolean; activeSame: boolean } | undefined;
    let after: { undo: boolean; redo: boolean; pixel: number } | undefined;

    const off = useStore.subscribe((state) => {
      if (first || state.project.activePageId !== pageA) return;
      first = {
        undo: state.canUndo,
        activeSame: state.doc === state.project.pages.find((p) => p.id === pageA),
      };
      st().undo();
      after = {
        undo: st().canUndo,
        redo: st().canRedo,
        pixel: active(st().doc).pixels![3],
      };
    });

    try {
      st().selectPage(pageA);
    } finally {
      off();
    }

    expect(first).toEqual({ undo: true, activeSame: true });
    expect(after).toEqual({ undo: false, redo: true, pixel: 0 });

    const otherPage = st().project.pages.find((p) => p.id === pageB)!;
    expect(active(otherPage).pixels![3]).toBe(0);
  });

  it('C18 raw doc.id change during pending load invalidates it', async () => {
    st().newDocument(8, 8, 'C18 A');
    const { promise, resolve } = deferred<State['doc']>();
    const pending = st().loadDocumentAsync(promise);
    const before = st();

    let count = 0;
    const off = useStore.subscribe(() => {
      count++;
    });

    try {
      stageSet((s) => ({ doc: { ...s.doc, id: s.doc.id + '-changed' } }));
      resolve({ ...before.doc, name: 'late' });

      expect(await pending).toBe(false);
      expect(st().doc).toEqual({ ...before.doc, id: before.doc.id + '-changed' });
    } finally {
      off();
    }
  });

  it('C18 real penPath change during pending load invalidates it', async () => {
    st().newDocument(8, 8, 'C18 B');
    const { promise, resolve } = deferred<State['doc']>();
    const pending = st().loadDocumentAsync(promise);
    const before = st();

    st().addPenPoint(1, 1);
    resolve({ ...before.doc, name: 'late' });

    expect(await pending).toBe(false);
  });

  it('C18 tool change alone during pending load does not invalidate it', async () => {
    st().newDocument(8, 8, 'C18 C');
    const { promise, resolve } = deferred<State['doc']>();
    const pending = st().loadDocumentAsync(promise);
    const before = st();
    const priorTool = st().tool;
    const nextTool = priorTool === 'eraser' ? 'brush' : 'eraser';

    let count = 0;
    const off = useStore.subscribe(() => {
      count++;
    });

    try {
      st().setTool(nextTool);
      expect(count).toBe(1);
      expect(st().tool).toBe(nextTool);
      resolve({ ...before.doc, name: 'late' });

      expect(await pending).toBe(true);
    } finally {
      off();
    }
  });

  it('C19 raw setter with identical state reference yields no notifications', () => {
    st().newDocument(8, 8, 'C19 identity');
    const before = st();
    let count = 0;
    const off = useStore.subscribe(() => {
      count++;
    });
    try {
      stageSet(before);
    } finally {
      off();
    }
    expect(count).toBe(0);
    expect(st()).toBe(before);
  });

  it('C19 empty patch yields exactly one notification', () => {
    st().newDocument(8, 8, 'C19 empty');
    const before = st();
    let count = 0;
    const off = useStore.subscribe(() => {
      count++;
    });
    try {
      stageSet({});
    } finally {
      off();
    }
    expect(count).toBe(1);
    expect(st()).toEqual(before);
  });

  it('C19 complete replacement clamps forged lower revision counters to be nondecreasing', () => {
    st().newDocument(8, 8, 'C19 replace');
    st().selectRect({ x: 0, y: 0, w: 2, h: 2 });
    const replaceState = st();

    stageSet({ ...replaceState, selectionRev: -200, structureRev: -200 }, true);

    expect(st().selectionRev).toBe(replaceState.selectionRev);
    expect(st().structureRev).toBe(replaceState.structureRev);
    expect(Object.keys(st()).length).toBe(Object.keys(replaceState).length);
  });
});

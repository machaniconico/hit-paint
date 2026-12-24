import { describe, it, expect } from 'vitest';
import { useStore } from '../../src/state/store';

const st = useStore.getState;
type State = ReturnType<typeof st>;
type Doc = State['doc'];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((fulfill, decline) => {
    resolve = fulfill;
    reject = decline;
  });
  return { promise, resolve, reject };
}

const revisionKeys = ['rev', 'previewRev', 'selectionRev', 'structureRev'] as const;

function watch() {
  const events: {
    name: string;
    revisions: number[];
    session: number;
    undo: boolean;
    onion: boolean;
    frames: number;
  }[] = [];
  const off = useStore.subscribe((after, before) => {
    expect(after.doc).toBe(after.project.pages.find((page) => page.id === after.project.activePageId));
    events.push({
      name: after.doc.name,
      revisions: revisionKeys.map((key) => after[key] - before[key]),
      session: after.pageSession - before.pageSession,
      undo: after.canUndo,
      onion: after.onionSkinEnabled,
      frames: after.timeline.frames.length,
    });
  });
  return { events, off };
}


describe('Page lifecycle extraction (PL-01–PL-06)', () => {
  it('PL-01 malformed synchronous JSON invalidates pending load without state publication', async () => {
    st().newDocument(8, 8, 'PL-01');
    const before = st();
    const pending = deferred<Doc>();
    const completion = before.loadDocumentAsync(pending.promise);
    const { events, off } = watch();
    try {
      expect(() => before.loadProjectJson('[')).toThrow();
      pending.resolve({ ...before.doc, name: 'superseded' });
      expect(await completion).toBe(false);
    } finally {
      off();
    }
    expect(st()).toBe(before);
    expect(events).toEqual([]);
  });

  it('PL-02 malformed synchronous JSON invalidates pending load without state publication', async () => {
    st().newDocument(8, 8, 'PL-02');
    const before = st();
    const pending = deferred<Doc>();
    const completion = before.loadDocumentAsync(pending.promise);
    const { events, off } = watch();
    try {
      expect(() => before.loadBookJson('[')).toThrow();
      pending.resolve({ ...before.doc, name: 'superseded' });
      expect(await completion).toBe(false);
    } finally {
      off();
    }
    expect(st()).toBe(before);
    expect(events).toEqual([]);
  });

  it('PL-03 rethrows the current load rejection by reference while superseded or null loads settle false with no notification', async () => {
    st().newDocument(8, 8, 'PL-03');
    const before = st();

    const pendingA = deferred<Doc>();
    const pendingB = deferred<Doc>();
    const completionA = before.loadDocumentAsync(pendingA.promise);
    const completionB = before.loadDocumentAsync(pendingB.promise);

    const { events, off } = watch();
    try {
      const staleError = new Error('stale load failed');
      pendingA.reject(staleError);
      expect(await completionA).toBe(false);

      const currentError = new Error('current load failed');
      pendingB.reject(currentError);
      await expect(completionB).rejects.toBe(currentError);
      expect(st()).toBe(before);

      const pendingNull = deferred<Doc | null>();
      const completionNull = before.loadDocumentAsync(pendingNull.promise);
      pendingNull.resolve(null);
      expect(await completionNull).toBe(false);
    } finally {
      off();
    }
    expect(events).toEqual([]);
    expect(st()).toBe(before);
  });

  it('PL-04 captures the load method reference at call start so a later handler swap does not affect in-flight resolution', async () => {
    async function run<T>(
      method: 'loadDocument' | 'loadBookJson',
      asyncMethod: 'loadDocumentAsync' | 'loadBookJsonAsync',
      makeValue: (before: State) => T,
    ) {
      st().newDocument(8, 8, `PL-04-${method}`);
      const before = st();
      const original = before[method];
      const calls: Array<['original' | 'replacement', T]> = [];
      try {
        useStore.setState({ [method]: (value: T) => calls.push(['original', value]) } as unknown as Partial<State>);
        const pending = deferred<T>();
        const completion = (st()[asyncMethod] as unknown as (p: Promise<T>) => Promise<boolean>)(pending.promise);
        useStore.setState({ [method]: (value: T) => calls.push(['replacement', value]) } as unknown as Partial<State>);
        const value = makeValue(before);
        pending.resolve(value);
        expect(await completion).toBe(true);
        expect(calls).toEqual([['original', value]]);
        expect(calls[0][1]).toBe(value);
      } finally {
        useStore.setState({ [method]: original } as unknown as Partial<State>);
      }
    }

    await run<Doc>('loadDocument', 'loadDocumentAsync', (before) => ({ ...before.doc, name: 'PL-04-loaded' }));
    await run<string>('loadBookJson', 'loadBookJsonAsync', () => 'book text');
  });

  it('PL-05 doc replacement, rev+1 and timeline replacement each invalidate a pending load; setOnionSkin(true) alone does not', async () => {
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    async function expectInvalidated(
      label: string,
      invalidate: (before: State) => void,
      confirmInvalidated: (before: State, after: State) => void,
    ) {
      st().newDocument(8, 8, `PL-05-${label}`);
      const before = st();
      const pending = deferred<Doc>();
      const completion = before.loadDocumentAsync(pending.promise);

      invalidate(before);
      const afterInvalidation = st();
      confirmInvalidated(before, afterInvalidation);

      let publications = 0;
      const unsubscribe = useStore.subscribe(() => {
        publications += 1;
      });
      try {
        pending.resolve({ ...before.doc, name: `${label}-late` });
        expect(await completion).toBe(false);
        await settle();

        expect(publications).toBe(0);
        expect(st()).toBe(afterInvalidation);
        expect(st().doc).toBe(afterInvalidation.doc);
        expect(st().timeline).toBe(afterInvalidation.timeline);
        expect(st().rev).toBe(afterInvalidation.rev);
        expect(st().doc.name).not.toBe(`${label}-late`);
      } finally {
        unsubscribe();
      }
    }

    await expectInvalidated(
      'doc',
      (before) => {
        useStore.setState({ doc: { ...before.doc } } as unknown as Partial<State>);
      },
      (before, after) => {
        expect(after.doc).not.toBe(before.doc);
      },
    );

    await expectInvalidated(
      'rev',
      (before) => {
        useStore.setState({ rev: before.rev + 1 } as unknown as Partial<State>);
      },
      (before, after) => {
        expect(after.rev).toBe(before.rev + 1);
      },
    );

    await expectInvalidated(
      'timeline',
      (before) => {
        useStore.setState({ timeline: { ...before.timeline } } as unknown as Partial<State>);
      },
      (before, after) => {
        expect(after.timeline).not.toBe(before.timeline);
      },
    );

    st().newDocument(8, 8, 'PL-05-live');
    const beforeLive = st();
    expect(beforeLive.onionSkinEnabled).toBe(false);
    const pendingLive = deferred<Doc>();
    const completionLive = beforeLive.loadDocumentAsync(pendingLive.promise);

    st().setOnionSkin(true);
    const waiting = st();
    expect(waiting.onionSkinEnabled).toBe(true);
    expect(waiting.doc).toBe(beforeLive.doc);
    expect(waiting.rev).toBe(beforeLive.rev);
    expect(waiting.timeline).toBe(beforeLive.timeline);

    let livePublications = 0;
    const unsubscribeLive = useStore.subscribe(() => {
      livePublications += 1;
    });
    try {
      pendingLive.resolve({ ...beforeLive.doc, name: 'PL-05-applied' });
      expect(await completionLive).toBe(true);
      await settle();

      expect(livePublications).toBe(1);
      const applied = st();
      expect(applied).not.toBe(waiting);
      expect(applied.doc).not.toBe(waiting.doc);
      expect(applied.doc.name).toBe('PL-05-applied');
      expect(applied.onionSkinEnabled).toBe(false);
    } finally {
      unsubscribeLive();
    }
  });

  it('PL-06 a nested subscriber can switch pages back during the outer page-switch notification', () => {
    st().newDocument(8, 8, 'PL-06-first');
    const first = st().doc.id;
    const second = st().addPage({ name: 'PL-06-second' });
    st().addAnimFrame();
    st().addLayer();
    expect(st().canUndo).toBe(true);
    st().setOnionSkin(true);
    const secondBefore = st();
    st().selectPage(first);
    expect(st().canUndo).toBe(false);

    const { events, off } = watch();
    const seen: Array<{ onion: boolean; frames: number; aliases: boolean; timeline: boolean }> = [];
    const reenter = useStore.subscribe((state) => {
      if (state.doc.id !== second || seen.length) return;
      seen.push({
        onion: state.onionSkinEnabled,
        frames: state.timeline.frames.length,
        aliases: state.doc === secondBefore.doc,
        timeline: state.timeline === secondBefore.timeline,
      });
      st().selectPage(first);
    });
    try {
      expect(st().selectPage(second)).toBe(true);
    } finally {
      reenter();
      off();
    }
    expect(st().doc.id).toBe(first);
    expect(seen).toEqual([{ onion: true, frames: 2, aliases: true, timeline: true }]);
    expect(events).toEqual([
      { name: 'PL-06-second', revisions: [1, 0, 0, 1], session: 1, undo: true, onion: true, frames: 2 },
      { name: 'PL-06-first', revisions: [1, 0, 0, 1], session: 1, undo: false, onion: false, frames: 1 },
    ]);
  });
});

describe('page lifecycle extraction acceptance (PL-07..PL-13)', () => {
  it('PL-07 undo during a page switch notification targets the newly active page, and the previous page keeps its own undo/frame/onion state', () => {
    st().newDocument(8, 8, 'old');
    st().setTool('brush');
    const oldId = st().doc.id;
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    expect(st().canUndo).toBe(true);
    const oldLayerId = st().doc.activeLayerId;

    const nextId = st().addPage({ name: 'new' });
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    expect(st().canUndo).toBe(true);
    const nextLayerId = st().doc.activeLayerId;

    expect(st().selectPage(oldId)).toBe(true);

    let sawDuringSwitch: { before: [boolean, boolean]; after?: [boolean, boolean, boolean] } | null = null;
    const unsub = useStore.subscribe((state) => {
      if (state.doc.id !== nextId || sawDuringSwitch) return;
      sawDuringSwitch = { before: [state.canUndo, state.doc.layers.some((layer) => layer.id === nextLayerId)] };
      st().undo();
      sawDuringSwitch.after = [st().canUndo, st().canRedo, st().doc.layers.some((layer) => layer.id === nextLayerId)];
    });
    try {
      expect(st().selectPage(nextId)).toBe(true);
    } finally {
      unsub();
    }

    expect(sawDuringSwitch).toEqual({ before: [true, true], after: [false, true, false] });

    expect(st().selectPage(oldId)).toBe(true);
    expect(st().canUndo).toBe(true);
    expect(st().timeline.frames.length).toBe(2);
    expect(st().onionSkinEnabled).toBe(true);
    expect(st().doc.layers.some((layer) => layer.id === oldLayerId)).toBe(true);
  });

  it('PL-08 active-page removal selects min(index, len-1) and a raw re-inserted page gets fresh history', () => {
    st().newDocument(8, 8, 'p0');
    st().setTool('brush');
    const p1 = st().addPage({ name: 'p1' });
    const p2 = st().addPage({ name: 'p2' });
    expect(st().doc.id).toBe(p2);
    expect(st().removePage(p2)).toBe(true);
    expect(st().doc.id).toBe(p1);

    st().newDocument(8, 8, 'q0');
    const q1 = st().addPage({ name: 'q1' });
    const q2 = st().addPage({ name: 'q2' });
    expect(st().selectPage(q1)).toBe(true);
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    expect(st().canUndo).toBe(true);
    expect(st().timeline.frames.length).toBe(2);
    expect(st().onionSkinEnabled).toBe(true);
    const q1DocBefore = st().doc;

    expect(st().removePage(q1)).toBe(true);
    expect(st().doc.id).toBe(q2);
    expect(st().selectPage(q1)).toBe(false);

    const removed = st();
    useStore.setState({ project: { ...removed.project, pages: [...removed.project.pages, q1DocBefore] } });
    expect(st().selectPage(q1)).toBe(true);
    expect(st().canUndo).toBe(false);
    expect(st().timeline.frames.length).toBe(1);
    expect(st().onionSkinEnabled).toBe(false);
  });

  it('PL-09 inactive-page removal does not touch the active page alias, a bogus id is a no-op, and a raw re-inserted page gets fresh history', () => {
    st().newDocument(8, 8, 'first');
    st().setTool('brush');
    const first = st().doc.id;
    const second = st().addPage({ name: 'second' });
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    expect(st().canUndo).toBe(true);
    expect(st().timeline.frames.length).toBe(2);
    expect(st().onionSkinEnabled).toBe(true);

    expect(st().selectPage(first)).toBe(true);

    const secondPageDoc = st().project.pages.find((page) => page.id === second);
    if (!secondPageDoc) throw new Error('expected second page to exist');

    expect(st().removePage('no-such-seeded-page-id')).toBe(false);

    const docBefore = st().doc;
    const timelineBefore = st().timeline;
    const w = watch();
    try {
      expect(st().removePage(second)).toBe(true);
    } finally {
      w.off();
    }

    expect(w.events.length).toBe(1);
    expect(w.events[0]).toEqual({
      name: 'first', revisions: [0, 0, 0, 1], session: 0, undo: false, onion: false, frames: 1,
    });
    expect(st().doc).toBe(docBefore);
    expect(st().timeline).toBe(timelineBefore);

    const removed = st();
    useStore.setState({ project: { ...removed.project, pages: [...removed.project.pages, secondPageDoc] } });
    expect(st().selectPage(second)).toBe(true);
    expect(st().canUndo).toBe(false);
    expect(st().timeline.frames.length).toBe(1);
    expect(st().onionSkinEnabled).toBe(false);
  });

  it('PL-10 loading a book whose active page shares a parked page id clears every parked page, not just the matching one', () => {
    st().newDocument(8, 8, 'base');
    st().setTool('brush');
    const base = st().doc.id;

    const parkedOne = st().addPage({ name: 'parkedOne' });
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    expect(st().selectPage(base)).toBe(true);

    const target = st().addPage({ name: 'target duplicate id' });
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    const savedRaw = JSON.parse(st().saveBookJson()) as { id: string };
    const originalBookId = savedRaw.id;
    savedRaw.id = `${originalBookId}-reloaded`;
    const savedJson = JSON.stringify(savedRaw);

    expect(st().selectPage(base)).toBe(true);
    const sessionBefore = st().pageSession;

    const w = watch();
    try {
      st().loadBookJson(savedJson);
    } finally {
      w.off();
    }

    expect(st().project.id).toBe(savedRaw.id);
    expect(st().project.id).not.toBe(originalBookId);
    expect(st().doc.id).toBe(target);
    expect(st().canUndo).toBe(false);
    expect(st().timeline.frames.length).toBe(1);
    expect(st().onionSkinEnabled).toBe(false);
    expect(w.events.length).toBe(1);
    expect(st().pageSession).toBe(sessionBefore + 1);

    expect(st().selectPage(parkedOne)).toBe(true);
    expect(st().canUndo).toBe(false);
    expect(st().timeline.frames.length).toBe(1);
    expect(st().onionSkinEnabled).toBe(false);
  });

  it('PL-11 parked state is already cleared by the time a load notification fires, so reintroducing an old page id cannot resurrect it', () => {
    st().newDocument(8, 8, 'base');
    st().setTool('brush');
    const base = st().doc.id;

    const extra = st().addPage({ name: 'extra' });
    st().addAnimFrame();
    st().addLayer();
    st().setOnionSkin(true);
    const extraDocBefore = st().doc;
    expect(st().selectPage(base)).toBe(true);

    let guarded = false;
    let observedCanUndo: boolean | null = null;
    let observedFrames: number | null = null;
    let observedOnion: boolean | null = null;
    const unsub = useStore.subscribe((state) => {
      if (guarded || state.doc.id !== base) return;
      guarded = true;
      useStore.setState({ project: { ...state.project, pages: [...state.project.pages, extraDocBefore] } });
      expect(st().selectPage(extra)).toBe(true);
      observedCanUndo = st().canUndo;
      observedFrames = st().timeline.frames.length;
      observedOnion = st().onionSkinEnabled;
      expect(st().selectPage(base)).toBe(true);
    });
    try {
      st().loadDocument({ ...st().doc });
    } finally {
      unsub();
    }

    expect(guarded).toBe(true);
    expect(observedCanUndo).toBe(false);
    expect(observedFrames).toBe(1);
    expect(observedOnion).toBe(false);
  });

  it('PL-12 loadRepairs resets to [] on loadDocument, carries collected repairs from both legacy JSON entrypoints, and survives inactive-page deletion', () => {
    st().newDocument(8, 8, 'legacy repairs');
    st().setTool('brush');
    st().addShapeLayer({ shape: 'star', x: 0, y: 0, width: 5, height: 5, sides: 5 });
    const raw = JSON.parse(st().saveProjectJson()) as { layers: { shapeData?: { sides: number } }[] };
    const shapeLayer = raw.layers.find((layer) => layer.shapeData);
    if (!shapeLayer?.shapeData) throw new Error('expected a star shape layer in the saved project');
    shapeLayer.shapeData.sides = 32768;
    const fixture = JSON.stringify(raw);

    for (const method of ['loadProjectJson', 'loadBookJson'] as const) {
      st()[method](fixture);
      const repairs = st().loadRepairs;
      expect(repairs).toEqual([expect.objectContaining({ originalSides: 32768, repairedSides: 32767 })]);

      const original = st().doc;
      const removable = st().addPage({ name: 'remove me' });
      st().addPage({ name: 'untouched' });
      const untouched = st().project.pages.slice(-1)[0];
      expect(st().selectPage(original.id)).toBe(true);

      expect(st().removePage(removable)).toBe(true);
      expect(st().project.pages.slice(-1)[0]).toBe(untouched);
      expect(st().doc).toBe(original);
      expect(st().loadRepairs).toBe(repairs);

      st().loadDocument(original);
      expect(st().loadRepairs).toEqual([]);
      expect(st().project.pages.find((page) => page.id === st().project.activePageId)).toBe(st().doc);
    }
  });

  it('PL-13 an eraser preview mask started mid-stroke is excluded from a page loaded while that stroke is still live', () => {
    st().newDocument(8, 8, 'mask preview');
    st().setTool('eraser');
    st().setMaskEditMode(true);
    st().setBrush({ size: 2, hardness: 1, opacity: 1, flow: 1 });

    let maskLoad: { preview: number | undefined; after?: number | undefined; stroking?: boolean } | null = null;
    const unsub = useStore.subscribe((state) => {
      if (maskLoad || !state.isStroking) return;
      const layer = state.doc.layers.find((candidate) => candidate.id === state.doc.activeLayerId);
      maskLoad = { preview: layer?.mask?.[36] };
      st().loadDocument(state.doc);
      const reloadedLayer = st().doc.layers.find((candidate) => candidate.id === state.doc.activeLayerId);
      maskLoad.after = reloadedLayer?.mask?.[36];
      maskLoad.stroking = st().isStroking;
    });
    try {
      st().beginStroke({ x: 4, y: 4, pressure: 1, t: 0 });
    } finally {
      unsub();
      if (st().isStroking) st().endStroke();
      st().setMaskEditMode(false);
    }

    expect(maskLoad).toStrictEqual({ preview: 0, after: undefined, stroking: false });
  });
});

import { beforeEach, describe, expect, it } from 'vitest';

import { deserializeProject, serializeProject } from '../../src/io/project';
import { deserializePaintBook, serializePaintBook } from '../../src/io/book';
import { getActiveStroke, useStore } from '../../src/state/store';
import type { Layer, PaintDocument } from '../../src/types';

function rasterLayer(partial: Partial<Layer> = {}): Layer {
  return {
    id: 'layer-raster',
    name: 'Raster',
    kind: 'raster',
    visible: true,
    opacity: 1,
    blendMode: 'normal',
    locked: false,
    clipping: false,
    ...partial,
  };
}

function bytes(values: number[]): Uint8ClampedArray {
  return new Uint8ClampedArray(values);
}

function pageDoc(id: string, partial: Partial<PaintDocument> = {}): PaintDocument {
  const width = partial.width ?? 2;
  const height = partial.height ?? 2;
  const layers = partial.layers ?? [
    rasterLayer({ id: `${id}-layer`, pixels: new Uint8ClampedArray(width * height * 4).fill(23) }),
  ];
  return {
    id,
    name: partial.name ?? `page-${id}`,
    width,
    height,
    dpi: partial.dpi ?? 72,
    layers,
    activeLayerId: partial.activeLayerId ?? (layers[0]?.id ?? null),
    selection: partial.selection ?? null,
  };
}

function book(pages: PaintDocument[], activePageId?: string, overrides: Record<string, unknown> = {}) {
  return {
    version: 2 as const,
    id: 'book-mp',
    name: 'MP Book',
    pages,
    activePageId: activePageId ?? pages[0]!.id,
    ...overrides,
  };
}

describe('MP-01: 単ページ v1 の継続と作品読込口での 1 ページ化', () => {
  it('単ページ v1 の serializeProject/deserializeProject は変化しない', () => {
    const pixels = bytes([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160]);
    const mask = bytes([0, 64, 128, 255]);
    const doc = pageDoc('solo-v1', { layers: [rasterLayer({ id: 'solo-layer', pixels, mask })] });

    const restored = deserializeProject(serializeProject(doc));

    expect(restored.width).toBe(doc.width);
    expect(restored.height).toBe(doc.height);
    expect(restored.layers).toHaveLength(1);
    expect(Array.from(restored.layers[0].pixels!)).toEqual(Array.from(pixels));
    expect(Array.from(restored.layers[0].mask!)).toEqual(Array.from(mask));
  });

  it('loadDocument は単ページ PaintDocument をそのまま受け取れる', () => {
    const pixels = bytes([5, 6, 7, 8]);
    const doc = pageDoc('solo-load', { width: 1, height: 1, layers: [rasterLayer({ id: 'l', pixels })] });

    useStore.getState().loadDocument(doc);

    expect(useStore.getState().doc.id).toBe('solo-load');
    expect(Array.from(useStore.getState().doc.layers[0].pixels!)).toEqual(Array.from(pixels));
  });

  it('作品読込口(deserializePaintBook)に v1 JSON を渡すと 1 ページの作品として開く', () => {
    const pixels = bytes([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 11, 12, 13, 14, 15, 16]);
    const v1Doc = pageDoc('legacy-v1', { layers: [rasterLayer({ id: 'legacy-layer', pixels })] });
    const v1Json = serializeProject(v1Doc);

    const opened = deserializePaintBook(v1Json);

    expect(opened.pages).toHaveLength(1);
    expect(opened.activePageId).toBe(opened.pages[0].id);
    expect(opened.pages[0].id).toBe('legacy-v1');
    expect(Array.from(opened.pages[0].layers[0].pixels!)).toEqual(Array.from(pixels));
  });

  it('既定の1280×720のv1文書を画素付きで保存して再読込できる', () => {
    const doc = pageDoc('production-sized-v1', { width: 1280, height: 720 });
    const expected = doc.layers[0].pixels!;
    expected[123] = 99;
    const json = serializeProject(doc);

    const page = deserializeProject(json);
    expect(page.layers[0].pixels).toBeInstanceOf(Uint8ClampedArray);
    expect(page.layers[0].pixels?.byteLength).toBe(expected.byteLength);
    expect(page.layers[0].pixels?.[123]).toBe(99);
    expect(serializeProject(page)).toBe(json);
    expect(deserializePaintBook(json).pages).toHaveLength(1);
  });

  it('壊れた v1 JSON は作品読込口でも Error を投げる', () => {
    expect(() => deserializePaintBook('{not json')).toThrow(Error);
  });
});

describe('MP-02: ページの追加・ID 一意性・並べ替え・選択・削除', () => {
  beforeEach(() => {
    useStore.getState().newDocument(4, 4, 'mp02-base');
  });

  it('初期 1 ページへ 2 ページ追加しても ID が重複しない', () => {
    const store = useStore.getState();
    const initialPageId = store.doc.id;

    const secondId = useStore.getState().addPage();
    const thirdId = useStore.getState().addPage();

    const ids = [initialPageId, secondId, thirdId];
    expect(new Set(ids).size).toBe(3);
  });

  it('addPage された新ページが選択され、公開ストアの doc とアクティブページが同一参照になる', () => {
    const newId = useStore.getState().addPage();
    const state = useStore.getState();

    const activePage = state.project.pages.find((p) => p.id === state.project.activePageId);
    expect(state.project.activePageId).toBe(newId);
    expect(activePage).toBe(state.doc);
  });

  it('movePage で並べ替えができる(0 基準の添字)', () => {
    const idB = useStore.getState().addPage();
    const idC = useStore.getState().addPage();
    const idA = useStore.getState().project.pages[0]!.id;

    const ok = useStore.getState().movePage(0, 2);

    expect(ok).toBe(true);
    expect(useStore.getState().project.pages.map((p) => p.id)).toEqual([idB, idC, idA]);
  });

  it('selectPage で未知の ID は false を返し状態を変えない', () => {
    const before = useStore.getState().project.activePageId;

    const ok = useStore.getState().selectPage('does-not-exist');

    expect(ok).toBe(false);
    expect(useStore.getState().project.activePageId).toBe(before);
  });

  it('最後の 1 ページの削除は状態を変えない', () => {
    const before = useStore.getState().project;
    const onlyPageId = before.pages[0]!.id;

    const ok = useStore.getState().removePage(onlyPageId);

    expect(ok).toBe(false);
    expect(useStore.getState().project.pages).toHaveLength(1);
    expect(useStore.getState().project.pages[0]!.id).toBe(onlyPageId);
  });

  it('アクティブページを削除すると隣接ページが選ばれる', () => {
    const firstId = useStore.getState().project.pages[0]!.id;
    const secondId = useStore.getState().addPage();
    useStore.getState().addPage();
    useStore.getState().selectPage(secondId);

    const ok = useStore.getState().removePage(secondId);

    expect(ok).toBe(true);
    const state = useStore.getState();
    expect(state.project.pages.some((p) => p.id === secondId)).toBe(false);
    expect(state.project.activePageId).not.toBe(secondId);
    expect([firstId, state.project.pages[1]?.id]).toContain(state.project.activePageId);
  });
});

describe('MP-03: ページごとの編集データ保持と独立性', () => {
  beforeEach(() => {
    useStore.getState().newDocument(4, 4, 'mp03-base');
  });

  it('ページ間で型付き配列(pixels)は共有しない', () => {
    const firstPixels = useStore.getState().doc.layers[0]!.pixels;
    useStore.getState().addPage();

    const secondPixels = useStore.getState().doc.layers[0]!.pixels;

    expect(secondPixels).not.toBe(firstPixels);
  });

  it('ページ切替時に別ページへストロークや画素変更を適用しない', () => {
    const firstId = useStore.getState().project.pages[0]!.id;
    const firstLayerId = useStore.getState().doc.activeLayerId!;
    const secondId = useStore.getState().addPage();
    const secondLayerId = useStore.getState().doc.activeLayerId!;

    // second page のアクティブレイヤーだけを塗る
    useStore.setState((s) => ({
      doc: {
        ...s.doc,
        layers: s.doc.layers.map((l) =>
          l.id === secondLayerId ? { ...l, pixels: bytes(new Array(64).fill(200)) } : l,
        ),
      },
    }));
    const paintedSecondPixels = Array.from(useStore.getState().doc.layers.find((layer) => layer.id === secondLayerId)!.pixels!);
    expect(paintedSecondPixels.every((value) => value === 200)).toBe(true);

    useStore.getState().selectPage(firstId);
    const firstPixelsAfterSwitch = Array.from(useStore.getState().doc.layers.find((layer) => layer.id === firstLayerId)!.pixels!);

    useStore.getState().selectPage(secondId);
    const secondPixelsAfterSwitchBack = Array.from(useStore.getState().doc.layers.find((layer) => layer.id === secondLayerId)!.pixels!);

    expect(firstPixelsAfterSwitch.every((v) => v !== 200)).toBe(true);
    expect(secondPixelsAfterSwitchBack).toEqual(paintedSecondPixels);
    expect(firstLayerId).not.toBe(secondLayerId);
  });

  it('ページ切替でストローク途中の入力とUndoを別のページに持ち込まない', () => {
    const first = useStore.getState().doc.id;
    const second = useStore.getState().addPage();
    const store = useStore.getState();
    store.selectPage(first);
    store.setTool('brush');
    const point = { x: 1, y: 1, pressure: 1, t: 0 };
    store.beginStroke(point);
    store.endStroke();
    expect(useStore.getState().canUndo).toBe(true);
    store.beginStroke({ ...point, x: 2, t: 10 });
    expect(getActiveStroke()).not.toBeNull();

    store.selectPage(second);
    expect(useStore.getState().doc.id).toBe(second);
    expect(getActiveStroke()).toBeNull();
    expect(useStore.getState().canUndo).toBe(false);
  });

  it('ページごとに選択範囲・レイヤーマスク・寸法を独立して保持する', () => {
    useStore.getState().addPage({ width: 8, height: 6, name: 'second' });
    const secondId = useStore.getState().project.activePageId;
    const mask = new Uint8ClampedArray(48).fill(255);
    useStore.setState((s) => ({
      doc: {
        ...s.doc,
        layers: s.doc.layers.map((l, i) => (i === 0 ? { ...l, mask } : l)),
        selection: { mask: bytes(new Array(48).fill(255)), width: 8, height: 6 },
      },
    }));

    const firstId = useStore.getState().project.pages.find((p) => p.id !== secondId)!.id;
    useStore.getState().selectPage(firstId);

    const firstPageState = useStore.getState();
    expect(firstPageState.doc.width).not.toBe(8);
    expect(firstPageState.doc.selection).toBeNull();
    expect(firstPageState.doc.layers[0]!.mask).toBeUndefined();
  });

  it('テキスト・シェイプ・ベクター等の編集用データをページごとに保持する', () => {
    const secondId = useStore.getState().addPage();
    useStore.setState((s) => ({
      doc: {
        ...s.doc,
        layers: s.doc.layers.map((l, i) =>
          i === 0
            ? {
                ...l,
                textData: { text: 'second-page', x: 0, y: 0, color: { r: 0, g: 0, b: 0, a: 255 }, scale: 1, letterSpacing: 0 },
              }
            : l,
        ),
      },
    }));
    const firstId = useStore.getState().project.pages.find((p) => p.id !== secondId)!.id;

    useStore.getState().selectPage(firstId);
    expect(useStore.getState().doc.layers[0]!.textData).toBeUndefined();

    useStore.getState().selectPage(secondId);
    expect(useStore.getState().doc.layers[0]!.textData?.text).toBe('second-page');
  });
});

describe('MP-04: v2 作品ファイルの保存・再読込と編集継続', () => {
  it('serializePaintBook/deserializePaintBook が ID・名前・順序・アクティブページ・全ページを往復する', () => {
    const pageA = pageDoc('page-a', { width: 1, height: 1, layers: [rasterLayer({ id: 'a-layer', pixels: bytes([1, 2, 3, 4]) })] });
    const pageB = pageDoc('page-b', { width: 1, height: 1, layers: [rasterLayer({ id: 'b-layer', pixels: bytes([9, 9, 9, 9]) })] });
    const src = book([pageA, pageB], 'page-b', { name: '往復テスト' });

    const restored = deserializePaintBook(serializePaintBook(src));

    expect(restored.version).toBe(2);
    expect(restored.id).toBe(src.id);
    expect(restored.name).toBe('往復テスト');
    expect(restored.activePageId).toBe('page-b');
    expect(restored.pages.map((p) => p.id)).toEqual(['page-a', 'page-b']);
    expect(Array.from(restored.pages[1].layers[0].pixels!)).toEqual([9, 9, 9, 9]);
  });

  it('再読込後も編集を継続できる(別ページの画素変更が保持される)', () => {
    const pageA = pageDoc('cont-a');
    const pageB = pageDoc('cont-b', { width: 1, height: 1, layers: [rasterLayer({ id: 'cont-b-layer', pixels: bytes([1, 1, 1, 1]) })] });
    const json = serializePaintBook(book([pageA, pageB], 'cont-a'));

    useStore.getState().loadBookJson(json);
    const bLayerId = useStore.getState().project.pages.find((p) => p.id === 'cont-b')!.layers[0].id;
    useStore.getState().selectPage('cont-b');
    useStore.setState((s) => ({
      doc: {
        ...s.doc,
        layers: s.doc.layers.map((l) => (l.id === bLayerId ? { ...l, pixels: bytes([5, 5, 5, 5]) } : l)),
      },
    }));

    const roundTripped = deserializePaintBook(useStore.getState().saveBookJson());
    const roundTrippedB = roundTripped.pages.find((p) => p.id === 'cont-b')!;
    expect(Array.from(roundTrippedB.layers[0].pixels!)).toEqual([5, 5, 5, 5]);
  });
});

describe('MP-05: 読込時の検証失敗と非同期読込の競合', () => {
  beforeEach(() => {
    useStore.getState().newDocument(4, 4, 'mp05-base');
  });

  it('壊れた JSON は例外を投げ、現在の作品を書き換えない', () => {
    const { project: before, doc: previousDoc } = useStore.getState();

    expect(() => useStore.getState().loadBookJson('{broken')).toThrow(Error);

    expect(useStore.getState().project).toBe(before);
    expect(useStore.getState().doc).toBe(previousDoc);
  });

  it('不正な寸法(0 以下)は例外を投げ、現在の作品を書き換えない', () => {
    const { project: before, doc: previousDoc } = useStore.getState();
    const encoded = JSON.parse(serializePaintBook(book([pageDoc('bad-dim')])));
    encoded.pages[0].width = 0;
    const json = JSON.stringify(encoded);

    expect(() => useStore.getState().loadBookJson(json)).toThrow(Error);
    expect(useStore.getState().project).toBe(before);
    expect(useStore.getState().doc).toBe(previousDoc);
  });

  it('レイヤー画素サイズが寸法と不整合なら例外を投げ、現在の作品を書き換えない', () => {
    const { project: before, doc: previousDoc } = useStore.getState();
    const encoded = JSON.parse(serializePaintBook(book([pageDoc('bad-pixels')])));
    encoded.pages[0].layers[0].pixels = 'AQIDBA==';
    const json = JSON.stringify(encoded);

    expect(() => useStore.getState().loadBookJson(json)).toThrow(Error);
    expect(useStore.getState().project).toBe(before);
    expect(useStore.getState().doc).toBe(previousDoc);
  });

  it('重複 ID のページは例外を投げ、現在の作品を書き換えない', () => {
    const { project: before, doc: previousDoc } = useStore.getState();
    const encoded = JSON.parse(serializePaintBook(book([pageDoc('dup')])));
    encoded.pages.push(encoded.pages[0]);
    const json = JSON.stringify(encoded);

    expect(() => useStore.getState().loadBookJson(json)).toThrow(Error);
    expect(useStore.getState().project).toBe(before);
    expect(useStore.getState().doc).toBe(previousDoc);
  });

  it('存在しないアクティブページ ID は例外を投げ、現在の作品を書き換えない', () => {
    const { project: before, doc: previousDoc } = useStore.getState();
    const encoded = JSON.parse(serializePaintBook(book([pageDoc('only')])));
    encoded.activePageId = 'ghost-page-id';
    const json = JSON.stringify(encoded);

    expect(() => useStore.getState().loadBookJson(json)).toThrow(Error);
    expect(useStore.getState().project).toBe(before);
    expect(useStore.getState().doc).toBe(previousDoc);
  });

  it('複数の読込が重なったら後のリクエストが優先され、先の解決は false を返す', async () => {
    const pageOld = pageDoc('race-old');
    const pageNew = pageDoc('race-new');
    const jsonOld = serializePaintBook(book([pageOld]));
    const jsonNew = serializePaintBook(book([pageNew]));

    let resolveOld!: (v: string) => void;
    let resolveNew!: (v: string) => void;
    const oldPromise = new Promise<string>((res) => {
      resolveOld = res;
    });
    const newPromise = new Promise<string>((res) => {
      resolveNew = res;
    });

    const oldResultP = useStore.getState().loadBookJsonAsync(oldPromise);
    const newResultP = useStore.getState().loadBookJsonAsync(newPromise);

    // 新しい方を先に解決させ、古い方を後から解決させても古い方が勝ってはならない。
    resolveNew(jsonNew);
    await newResultP.then((applied) => expect(applied).toBe(true));
    expect(useStore.getState().project.pages[0]!.id).toBe('race-new');

    resolveOld(jsonOld);
    const oldApplied = await oldResultP;
    expect(oldApplied).toBe(false);
    expect(useStore.getState().project.pages[0]!.id).toBe('race-new');
  });

  it('読込待ちの間に作品を編集した場合、待ち行列の古い結果でその編集を上書きしない', async () => {
    const pageStale = pageDoc('stale-load');
    const jsonStale = serializePaintBook(book([pageStale]));

    let resolveStale!: (v: string) => void;
    const stalePromise = new Promise<string>((res) => {
      resolveStale = res;
    });

    const staleResultP = useStore.getState().loadBookJsonAsync(stalePromise);

    // 読込待ちの間にユーザーがページを追加編集する。
    const editedPageId = useStore.getState().addPage({ name: 'edited-during-load' });

    resolveStale(jsonStale);
    const applied = await staleResultP;

    expect(applied).toBe(false);
    expect(useStore.getState().project.pages.some((p) => p.id === editedPageId)).toBe(true);
    expect(useStore.getState().project.pages.some((p) => p.id === 'stale-load')).toBe(false);
  });
});

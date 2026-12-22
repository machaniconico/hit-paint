import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { createDocument } from '../../src/core/document';
import { createVectorLayer } from '../../src/domain/layer-factories';
import { createPaintBook, deserializePaintBook, serializePaintBook } from '../../src/io/book';
import { exportCLIP, importCLIP } from '../../src/io/clip';
import { serializeProject, deserializeProject } from '../../src/io/project';
import { shapeToSvg, vectorLayerToSvg } from '../../src/io/svg';
import { useStore } from '../../src/state/store';
import type { VectorLayerData, VectorPath, VectorStroke } from '../../src/types';
import { ActiveLayerInspectors } from '../../src/ui/palettes/ActiveLayerInspectors';
import { rasterizeFill, rasterizeStroke } from '../../src/vector/path';
import { rotationMat, scaleMat } from '../../src/vector/path-transform';
import { rasterizeVectorStrokeMask, variableOutline } from '../../src/vector/pressure-vector';
import { applyVectorTaper, restyleVectorLayer } from '../../src/vector/vector-correction';
import { rasterizeVectorLayer } from '../../src/vector/vector-layer';
import {
  computeSubpathsBounds, deleteSubpaths, duplicateSubpaths, hitTestSubpath,
  moveBezierHandle, transformSubpaths, translateSubpaths,
} from '../../src/vector/vector-object-ops';

const stroke: VectorStroke = { width: 12, color: { r: 5, g: 7, b: 9, a: 255 } };
const lines = (): VectorLayerData => ({
  subpaths: [
    { stroke, path: { closed: false, points: [{ x: 20, y: 30 }, { x: 100, y: 30 }] } },
    { stroke, path: { closed: false, points: [
      { x: 20, y: 100, outX: 20, outY: 60, pressure: 0.7, opacity: 0.8 },
      { x: 100, y: 100, inX: 100, inY: 60 },
    ] } },
  ],
});

describe('vector objects', () => {
  it('includes half the stroke width in the selection tolerance', () => {
    expect(hitTestSubpath(lines(), 60, 35, 0)).toBe(0);
    expect(hitTestSubpath(lines(), 60, 37, 1)).toBe(0);
    expect(hitTestSubpath(lines(), 60, 38, 1)).toBeNull();
  });

  it('finds the nearest cubic segment and bounds only requested objects', () => {
    const d = lines();
    expect(hitTestSubpath(d, 60, 70, 1)).toBe(1);
    expect(hitTestSubpath(d, 60, 40, 50)).toBe(0);
    expect(hitTestSubpath(d, 60, 100, 1)).toBeNull();
    expect(computeSubpathsBounds(d, [1])).toEqual({ x: 20, y: 70, width: 80, height: 30, cx: 60, cy: 85 });
    for (const ids of [[], [-1, 2]]) {
      expect(computeSubpathsBounds(d, ids)).toBeNull();
      expect(translateSubpaths(d, ids, 1, 2)).toBe(d);
      expect(deleteSubpaths(d, ids)).toBe(d);
      expect(duplicateSubpaths(d, ids).duplicatedIndices).toEqual([]);
    }
    expect(hitTestSubpath({ subpaths: [] }, 0, 0, 1)).toBeNull();
  });

  it('transforms handles, preserves pressure and deep copies each selected path once', () => {
    const d = lines();
    const moved = translateSubpaths(d, [1], 2, 3);
    const scaled = transformSubpaths(moved, [1], scaleMat(2, 3));
    expect(scaled.subpaths[0]).toBe(d.subpaths[0]);
    const rotated = transformSubpaths(scaled, [1], rotationMat(0.7));
    const p = transformSubpaths(rotated, [1], rotationMat(-0.7)).subpaths[1].path.points[0];
    expect(p.x).toBeCloseTo(44);
    expect(p.y).toBeCloseTo(309);
    expect(p.outY).toBeCloseTo(189);
    expect(p).toMatchObject({ pressure: 0.7, opacity: 0.8 });
    const copy = duplicateSubpaths(d, [1, 1, 8]);
    expect(copy.duplicatedIndices).toEqual([2]);
    expect(copy.data.subpaths[2].stroke?.color).not.toBe(stroke.color);
    expect(copy.data.subpaths[2].path.points[0]).toMatchObject({ x: 32, y: 112, outX: 32, outY: 72 });
    expect(deleteSubpaths(copy.data, [2])).toEqual(d);
    expect(deleteSubpaths(d, [0, 1]).subpaths).toEqual([]);
  });

  it('mirrors, links unequal arms, breaks symmetry, snaps and pulls out a new handle', () => {
    const d = lines();
    const mirrored = moveBezierHandle(d, 1, 0, 'out', 30, 100);
    expect(mirrored.subpaths[1].path.points[0].inX).toBe(10);
    const linked = moveBezierHandle(mirrored, 1, 0, 'in', 20, 80);
    expect(linked.subpaths[1].path.points[0]).toMatchObject({ outX: 20, outY: 110 });
    const free = moveBezierHandle(linked, 1, 0, 'out', 30, 103, { breakSymmetry: true, snapAngleDeg: 15 });
    const p = free.subpaths[1].path.points[0];
    expect(p.inY).toBe(80);
    expect(Math.atan2(p.outY! - 100, p.outX! - 20)).toBeCloseTo(Math.PI / 12);
    const pulled = moveBezierHandle(d, 0, 0, 'out', 25, 10, { breakSymmetry: true });
    expect(pulled.subpaths[0].path.points[0]).toEqual({ x: 20, y: 30, outX: 25, outY: 10 });
    expect(computeSubpathsBounds(pulled, [0])!.height).toBeGreaterThan(0);
    expect(moveBezierHandle(d, 99, 0, 'in', 3, 4)).toBe(d);
    expect(d).toEqual(lines());
  });

  it('limits taper and style to selection including 0% and 50% boundaries', () => {
    const d = lines();
    const tapered = applyVectorTaper(d, 0.25, 0.5, 0.3, [0]);
    expect(tapered.subpaths[1]).toBe(d.subpaths[1]);
    expect(tapered.subpaths[0].path.points.map(p => [p.x, p.pressure]))
      .toEqual([[20, 0.3], [40, 1], [60, 1], [100, 0.3]]);
    expect(applyVectorTaper(d, 0.5, 0.5, 0).subpaths[0].path.points.map(p => p.pressure)).toEqual([0, 1, 0]);
    expect(applyVectorTaper(d).subpaths[0].path.points[0].pressure).toBe(0.15);
    const styled = restyleVectorLayer(d, { lineJoin: 'miter', lineCap: 'square', brushTip: 'ink', subpathIndices: [1] });
    expect(styled.subpaths[0]).toBe(d.subpaths[0]);
    expect(styled.subpaths[1].path).toBe(d.subpaths[1].path);
    expect(restyleVectorLayer(styled, { lineJoin: null, lineCap: null, brushTip: null })).toEqual(d);
  });
});

describe('stroke rendering and persistence', () => {
  const path = { closed: false, points: [{ x: 12, y: 20 }, { x: 40, y: 20 }, { x: 40, y: 48 }] };
  const mask = (patch: Partial<VectorStroke>) => rasterizeVectorStrokeMask(path, { ...stroke, ...patch }, 64, 64);
  const fillOutlines = (path: VectorPath, style: VectorStroke, size: number) => {
    const pixels = new Uint8ClampedArray(size * size);
    for (const ring of variableOutline(path, style, true)!) {
      const fill = rasterizeFill(ring, size, size);
      fill.forEach((alpha, i) => { pixels[i] = Math.max(pixels[i], alpha); });
    }
    return pixels;
  };
  it('exports round caps and joins for unstyled vector strokes', () => {
    const svg = vectorLayerToSvg({ subpaths: [lines().subpaths[0]] });
    expect(svg).toContain('stroke-linecap="round"');
    expect(svg).toContain('stroke-linejoin="round"');
  });

  it('keeps unspecified cap and join attributes absent on shapes', () => {
    const svg = shapeToSvg({ shape: 'rect', x: 0, y: 0, width: 10, height: 10, style: { stroke } });
    expect(svg).toContain('stroke-width="12"');
    expect(svg).not.toContain('stroke-linecap');
    expect(svg).not.toContain('stroke-linejoin');
  });

  it('joins the closing segment at the first pressure anchor regardless of cap', () => {
    const square = { closed: true, points: [
      { x: 20, y: 20, pressure: 0.5 }, { x: 60, y: 20 }, { x: 60, y: 60 }, { x: 20, y: 60 },
    ] };
    const outline = (lineJoin: VectorStroke['lineJoin'], lineCap: VectorStroke['lineCap']) => {
      const rings = variableOutline(square, { ...stroke, lineJoin, lineCap })!;
      expect(rings).toHaveLength(1);
      return rings[0].points;
    };
    expect(outline('miter', 'butt')).toContainEqual({ x: 17, y: 17 });
    for (const join of ['miter', 'bevel', 'round'] as const) {
      const points = outline(join, 'square');
      expect(points).toEqual(outline(join, 'round'));
      const fill = rasterizeFill({ closed: true, points }, 80, 80);
      const mask = rasterizeVectorStrokeMask(square, { ...stroke, lineJoin: join }, 80, 80);
      for (const x of [17, 18, 19]) expect(fill[17 * 80 + x]).toBe(mask[17 * 80 + x]);
      expect(fill[40 * 80 + 40]).toBe(0);
    }
  });

  it('distinguishes caps and joins at the outer edge and respects miter limit', () => {
    const round = mask({});
    expect(mask({ lineCap: 'butt' })[20*64+9]).toBe(0);
    expect(round[20*64+9]).toBe(255);
    expect(round[14*64+6]).toBe(0);
    expect(mask({ lineCap: 'square' })[14*64+6]).toBe(255);
    expect(mask({ lineJoin: 'miter' })[14*64+45]).toBe(255);
    expect(round[14*64+45]).toBe(0);
    expect(round[16*64+43]).toBe(255);
    expect(mask({ lineJoin: 'bevel' })[16*64+43]).toBe(0);
    const sharp = { ...path, points: [...path.points.slice(0, 2), { x: 12, y: 25 }] };
    const acute = (lineJoin: VectorStroke['lineJoin']) => rasterizeVectorStrokeMask(sharp, { ...stroke, lineJoin }, 64, 64);
    expect(acute('miter')).toEqual(acute('bevel'));
  });

  it('joins coincident vertices without painting a zero-length segment', () => {
    const corner = { x: 40, y: 20 };
    const elbow = { closed: false, points: [{ x: 10, y: 20 }, corner, { x: 40, y: 50 }] };
    for (const dashArray of [undefined, [40, 10]]) {
      const style = { ...stroke, lineJoin: 'miter' as const, dashArray };
      const repeated = { ...elbow, points: [elbow.points[0], corner, { ...corner }, elbow.points[2]] };
      const pixels = rasterizeVectorStrokeMask(repeated, style, 64, 64);
      expect(pixels[20 * 64 + 50]).toBe(0);
      expect(pixels[14 * 64 + 45]).toBe(255);
      expect(pixels).toEqual(rasterizeVectorStrokeMask(elbow, style, 64, 64));
      repeated.points[2] = { x: 40 + 5e-10, y: 20 };
      expect(rasterizeVectorStrokeMask(repeated, style, 64, 64)).toEqual(pixels);
    }
  });

  it.each([
    { kind: 'solid', dashArray: undefined },
    { kind: 'dashed', dashArray: [36, 8] },
  ])('preserves an opacity step at coincident vertices in a $kind stroke', ({ dashArray }) => {
    const path = { closed: false, points: [
      { x: 10, y: 32, opacity: 0 }, { x: 32, y: 32, opacity: 0 },
      { x: 32, y: 32, opacity: 1 }, { x: 54, y: 32, opacity: 1 },
    ] };
    const pixels = rasterizeVectorStrokeMask(path, { ...stroke, dashArray }, 64, 64);
    expect(pixels[32 * 64 + 21]).toBe(0);
    expect(pixels[32 * 64 + 43]).toBe(255);
  });

  it('preserves a pressure step at coincident vertices', () => {
    const path = { closed: false, points: [
      { x: 10, y: 32, pressure: 1 }, { x: 32, y: 32, pressure: 0 },
      { x: 32, y: 32, pressure: 1 }, { x: 54, y: 32, pressure: 1 },
    ] };
    const pixels = rasterizeVectorStrokeMask(path, stroke, 64, 64);
    expect(pixels[27 * 64 + 25]).toBe(0);
    expect(pixels[27 * 64 + 43]).toBe(255);
  });

  it.each([
    { kind: 'solid', dashArray: undefined },
    { kind: 'dashed', dashArray: [36, 8] },
  ])('preserves both sides of a pressure step in a $kind outline', ({ dashArray }) => {
    const path = { closed: false, points: [
      { x: 10, y: 32, pressure: 1 }, { x: 32, y: 32, pressure: 0 },
      { x: 32, y: 32, pressure: 1 }, { x: 54, y: 32, pressure: 1 },
    ] };
    const pixels = fillOutlines(path, { ...stroke, dashArray }, 64);
    expect(pixels[27 * 64 + 25]).toBe(0);
    expect(pixels[27 * 64 + 36]).toBe(255);
  });

  it('preserves the outgoing width after a pressure step in a closed solid outline', () => {
    const path = { closed: true, points: [
      { x: 20, y: 20, pressure: 1 }, { x: 60, y: 20, pressure: 0 },
      { x: 60, y: 20, pressure: 1 }, { x: 60, y: 60 }, { x: 20, y: 60 },
    ] };
    const index = 25 * 80 + 65;
    const mask = rasterizeVectorStrokeMask(path, stroke, 80, 80);
    expect(mask[index]).toBe(255);
    expect(fillOutlines(path, stroke, 80)[index]).toBe(mask[index]);
  });

  it('preserves a pressure step on the closing edge of a solid outline', () => {
    const path = { closed: true, points: [
      { x: 60, y: 20, pressure: 1 }, { x: 60, y: 60 }, { x: 20, y: 60 },
      { x: 20, y: 20, pressure: 1 }, { x: 60, y: 20, pressure: 0 },
    ] };
    const pixels = fillOutlines(path, { ...stroke, lineCap: 'butt' }, 80);
    expect(pixels[25 * 80 + 65]).toBe(255);
    expect(pixels[16 * 80 + 55]).toBe(0);
  });

  it('omits a one-point fragment before a leading pressure step', () => {
    const path = { closed: false, points: [
      { x: 10, y: 32, pressure: 1 }, { x: 10, y: 32, pressure: 0.1 }, { x: 54, y: 32, pressure: 0.1 },
    ] };
    expect(fillOutlines(path, stroke, 64)[27 * 64 + 10]).toBe(0);
  });

  it('keeps the closing and opening opacity separate from the closed miter join', () => {
    const seam = { x: 20, y: 20, opacity: 0 };
    const path = { closed: true, points: [
      seam, { ...seam, opacity: 0.5 },
      { x: 44, y: 20, opacity: 0 }, { x: 44, y: 44 }, { x: 20, y: 44, opacity: 0 },
      seam, { ...seam, opacity: 1 }, { ...seam, opacity: 0.25 },
    ] };
    for (const dashArray of [undefined, [100, 10]]) {
      const pixels = rasterizeVectorStrokeMask(path, { ...stroke, lineJoin: 'miter', dashArray }, 64, 64);
      expect(pixels[32 * 64 + 20]).toBe(0);
      expect(pixels[20 * 64 + 32]).toBe(0);
      expect(pixels[14 * 64 + 14]).toBe(255);
    }
  });

  it('joins a closed miter at a repeated start point without extending past the corner', () => {
    const square = { closed: true, points: [
      { x: 44, y: 20 }, { x: 44, y: 44 }, { x: 20, y: 44 }, { x: 20, y: 20 },
    ] };
    const repeated = { ...square, points: [...square.points, { ...square.points[0] }] };
    for (const dashArray of [undefined, [120, 10]]) {
      const style = { ...stroke, lineJoin: 'miter' as const, dashArray };
      const pixels = rasterizeVectorStrokeMask(repeated, style, 64, 64);
      expect(pixels[14 * 64 + 49]).toBe(255);
      expect(pixels[20 * 64 + 54]).toBe(0);
      expect(pixels).toEqual(rasterizeVectorStrokeMask(square, style, 64, 64));
    }
  });

  it('preserves a dot when every vertex coincides', () => {
    const point = { x: 20, y: 20 };
    const points = [{ ...point, pressure: 0 }, { ...point, opacity: 0.25 }, { ...point, pressure: 0.25 }];
    for (const closed of [false, true]) {
      const pixels = rasterizeVectorStrokeMask({ closed, points }, {
        ...stroke, lineJoin: 'miter', lineCap: 'butt',
      }, 64, 64);
      expect(pixels[20 * 64 + 24]).toBe(255);
      expect(pixels[20 * 64 + 30]).toBe(0);
      expect(fillOutlines({ closed, points }, stroke, 64)[20 * 64 + 24]).toBe(255);
    }
  });

  it('renders five distinct deterministic tips, keeping round bit-exact', () => {
    const tips = ['round', 'flat', 'calligraphy', 'chalk', 'ink'] as const;
    const results = tips.map(brushTip => {
      const pixels = mask({ brushTip });
      expect(mask({ brushTip })).toEqual(pixels);
      return pixels;
    });
    expect(new Set(results.map(r => r.join(','))).size).toBe(5);
    expect(results[0]).toEqual(rasterizeStroke(path, 64, 64, stroke.width));
    expect(results[1][13*64+20]).toBe(255);
    expect(results[3].some(v => v > 0 && v < 255)).toBe(true);
    expect(results[4][20*64+20]).toBeLessThan(results[4][15*64+20]);
    const layer = (patch: Partial<VectorStroke>) => rasterizeVectorLayer({ subpaths: [
      { path, stroke: { ...stroke, ...patch } },
    ] }, 64, 64);
    expect(layer({ brushTip: 'round', lineCap: 'round', lineJoin: 'round' })).toEqual(layer({}));
    expect(layer({ lineJoin: 'miter' })[(14*64+45)*4+3]).toBe(255);
    expect(layer({ lineCap: 'butt' })[(20*64+9)*4+3]).toBe(0);
    expect(layer({ brushTip: 'chalk' })).not.toEqual(layer({}));
  });

  it('preserves thick vertical and thin horizontal calligraphic strokes and identical local textures', () => {
    const horizontal = lines().subpaths[0].path;
    const vertical = { closed: false, points: horizontal.points.map(({ x, y }) => ({ x: y, y: x })) };
    const pen = { ...stroke, brushTip: 'calligraphy' as const };
    const area = (p: typeof horizontal) => rasterizeVectorStrokeMask(p, pen, 128, 128).filter(Boolean).length;
    expect(area(vertical)).toBeGreaterThan(area(horizontal));
    for (const brushTip of ['chalk', 'ink'] as const) {
      const style = { ...stroke, brushTip };
      const pixels = rasterizeVectorLayer({ subpaths: [{ stroke: style, path: horizontal }] }, 128, 128);
      expect(pixels.filter((_, i) => i % 4 === 3)).toEqual(rasterizeVectorStrokeMask(horizontal, style, 128, 128));
    }
  });

  it('keeps dash gaps in a tapered SVG and in the outline rings', () => {
    const data = restyleVectorLayer(applyVectorTaper(lines(), 0.25, 0.25, 0.2), {
      lineCap: 'butt', dashArray: [12, 8],
    });
    const first = data.subpaths[0];
    const rings = variableOutline(first.path, first.stroke!);
    expect(rings).toHaveLength(4);
    expect(rings!.map(r => Math.min(...r.points.map(p => p.x)))).toEqual([20, 40, 60, 80]);
    expect(vectorLayerToSvg({ subpaths: [first] }).match(/M /g)).toHaveLength(4);
  });

  it('round trips JSON, v2 book and HIT Paint CLIP, validates enums and exports SVG', async () => {
    const doc = createDocument(128, 128);
    const data = restyleVectorLayer(lines(), { lineCap: 'square', lineJoin: 'bevel', brushTip: 'chalk' });
    const layer = createVectorLayer(128, 128, data);
    doc.layers.push(layer);
    const json = serializePaintBook(createPaintBook(doc));
    for (const page of [deserializeProject(serializeProject(doc)), deserializePaintBook(json).pages[0],
      (await importCLIP(await exportCLIP(doc))).doc]) {
      expect(page.layers.find(l => l.id === layer.id)?.vectorData).toEqual(data);
    }
    for (const value of ['square', 'bevel', 'chalk']) {
      expect(() => deserializePaintBook(json.replace(`"${value}"`, '"invalid"'))).toThrow();
    }
    expect(vectorLayerToSvg(data)).toContain('stroke-linecap="square"');
    expect(vectorLayerToSvg(data)).toContain('stroke-linejoin="bevel"');
  });
});

describe('VectorCorrectionOverlay with inspector', () => {
  function withOverlay(run: (stage: HTMLElement) => void) {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = useStore.getState();
    store.newDocument(160, 160, 'correction');
    store.setTool('brush');
    store.setViewport({ zoom: 1, rotation: 0, panX: 0, panY: 0 });
    store.addVectorLayer(lines());
    const host = document.body.appendChild(document.createElement('div'));
    const stage = document.body.appendChild(document.createElement('div'));
    stage.className = 'stage';
    function Harness() {
      const activeVectorData = useStore(s => s.doc.layers.find(l => l.id === s.doc.activeLayerId)?.vectorData);
      return createElement(ActiveLayerInspectors, { activeVectorData });
    }
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(Harness)));
      run(stage);
    } finally {
      act(() => root.unmount());
      stage.remove();
      host.remove();
    }
  }
  const current = () => {
    const { doc } = useStore.getState();
    return doc.layers.find(l => l.id === doc.activeLayerId)!.vectorData!.subpaths;
  };
  const click = (name: string) => act(() => {
    Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)!.click();
  });
  const key = (key: string, init: KeyboardEventInit = {}) => act(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  });
  function pointer(type: string, x: number, y: number, init: MouseEventInit = {}, selector = '.vector-correction-overlay') {
    const ev = new MouseEvent('pointer' + type, { bubbles: true, cancelable: true, clientX: x, clientY: y,
      buttons: type === 'up' ? 0 : 1, ...init });
    Object.defineProperty(ev, 'pointerId', { value: 1 });
    act(() => { document.querySelector(selector)!.dispatchEvent(ev); });
  }

  it('announces the current line while paging in either direction', () => withOverlay(stage => {
    click('オブジェクト選択');
    key('PageDown');
    key('PageDown');
    expect(stage.querySelector('[aria-live="polite"]')?.textContent).toContain('線 2/2');
    key('PageUp');
    expect(stage.querySelector('[aria-live="polite"]')?.textContent).toContain('線 1/2');
  }));

  it('keeps the actual west edge fixed when dragging a padded east grip', () => withOverlay(() => {
    act(() => { useStore.getState().addVectorLayer({ subpaths: [
      { stroke, path: { closed: false, points: [{ x: 20, y: 30 }, { x: 30, y: 30 }] } },
    ] }); });
    click('オブジェクト選択');
    key('PageDown');
    pointer('down', 45, 30, {}, '[data-handle="e"]');
    pointer('up', 85, 30);
    expect(current()[0].path.points).toEqual([{ x: 20, y: 30 }, { x: 70, y: 30 }]);
  }));

  it('rotates a long handle by 15 degrees without changing its radius', () => withOverlay(stage => {
    act(() => { useStore.getState().addVectorLayer({ subpaths: [
      { stroke, path: { closed: false, points: [{ x: 0, y: 0, outX: 40, outY: 0 }, { x: 80, y: 50 }] } },
    ] }); });
    click('制御点移動');
    pointer('down', 0, 0);
    pointer('up', 0, 0);
    act(() => {
      stage.querySelector('[data-bezier="out"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
    });
    const { outX, outY } = current()[0].path.points[0];
    expect(Math.atan2(outY!, outX!)).toBeCloseTo(Math.PI / 12);
    expect(Math.hypot(outX!, outY!)).toBeCloseTo(40);
  }));

  it('selects, previews, moves, scopes style, duplicates and deletes with input/modal guards', () => withOverlay(stage => {
    click('オブジェクト選択');
    pointer('down', 50, 30);
    pointer('move', 60, 35);
    expect(current()[0].path.points[0].x).toBe(20);
    expect(stage.textContent).toContain('移動中');
    pointer('up', 60, 35);
    expect(current()[0].path.points[0]).toMatchObject({ x: 30, y: 35 });
    expect(stage.querySelectorAll('[data-handle]')).toHaveLength(9);
    click('平筆');
    expect(current().map(sp => sp.stroke?.brushTip)).toEqual(['flat', undefined]);
    pointer('down', 60, 70, { shiftKey: true });
    expect(stage.querySelectorAll('[data-selected]')).toHaveLength(2);
    pointer('down', 60, 70, { shiftKey: true });
    key('d', { ctrlKey: true });
    expect(current()[2].path.points[0]).toMatchObject({ x: 42, y: 47 });
    const field = stage.appendChild(document.createElement('input'));
    field.focus();
    key('Delete');
    field.remove();
    const modal = stage.appendChild(document.createElement('div'));
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    key('Backspace');
    expect(current()).toHaveLength(3);
    modal.remove();
    key('Delete');
    expect(current()).toHaveLength(2);
    expect(stage.querySelector('.vc-box')).toBeNull();
  }));

  it('scales about center, rotates with snap, cancels and clears selection', () => withOverlay(stage => {
    click('オブジェクト選択');
    pointer('down', 60, 30);
    pointer('up', 60, 30);
    pointer('down', 100, 30, {}, '[data-handle="e"]');
    pointer('up', 110, 30, { altKey: true, shiftKey: true });
    expect(current()[0].path.points.map(p => p.x)).toEqual([10, 110]);
    pointer('down', 60, -18, {}, '[data-handle="rotate"]');
    pointer('up', 108, 32, { shiftKey: true });
    expect(current()[0].path.points[0].x).toBeCloseTo(60);
    expect(current()[0].path.points[0].y).toBeCloseTo(-20);
    pointer('down', 60, 30);
    pointer('move', 90, 30);
    pointer('cancel', 90, 30);
    expect(current()[0].path.points[0].x).toBeCloseTo(60);
    pointer('down', 140, 140);
    expect(stage.querySelector('.vc-box')).toBeNull();
  }));

  it('uses the same tapered contour for SVG and the selected outline', () => withOverlay(() => {
    click('オブジェクト選択');
    key('PageDown');
    click('突出');
    click('ベベル');
    click('入り抜き適用');
    const [first, second] = current();
    expect(first.stroke).toMatchObject({ lineCap: 'square', lineJoin: 'bevel' });
    expect(first.path.points.map(p => p.pressure)).toEqual([0.15, 1, 1, 0.15]);
    const svg = vectorLayerToSvg({ subpaths: [first] });
    expect(svg).toContain('M 20 30.9');
    expect(svg).toContain('stroke-linecap="square"');
    click('アウトライン化');
    expect(current()).toHaveLength(3);
    expect(current()[1].path.closed).toBe(true);
    expect(Math.min(...current()[1].path.points.map(p => p.x))).toBeCloseTo(19.1);
    expect(current()[2]).toEqual(second);
  }));

  it('navigates anchors and nudges independent handles from the keyboard', () => withOverlay(stage => {
    click('制御点移動');
    const overlay = stage.querySelector<HTMLElement>('.vector-correction-overlay')!;
    const send = (target: Element, key: string, altKey = false) => act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, altKey }));
    });
    send(overlay, 'PageDown');
    send(overlay, 'ArrowUp', true);
    const knob = overlay.querySelector('[data-bezier="out"]')!;
    send(knob, 'ArrowRight', true);
    expect(current()[0].path.points[0]).toMatchObject({ x: 20, y: 30, outX: 21, outY: 29 });
  }));

  it('exposes and drags a Bézier knob, then pulls out an independent arm', () => withOverlay(stage => {
    click('制御点移動');
    pointer('down', 20, 100);
    pointer('up', 20, 100);
    expect(stage.querySelector('.vc-handle-line')).toBeTruthy();
    pointer('down', 20, 60, { shiftKey: true }, '.vc-handle');
    pointer('move', 60, 101, { shiftKey: true });
    expect(stage.querySelectorAll('.vc-handle')).toHaveLength(2);
    pointer('up', 60, 101, { shiftKey: true });
    expect(current()[1].path.points[0].outY).toBeCloseTo(100);
    pointer('down', 20, 30, { altKey: true });
    pointer('up', 35, 10, { altKey: true });
    expect(current()[0].path.points[0]).toMatchObject({ x: 20, y: 30, outX: 35, outY: 10 });
  }));
});

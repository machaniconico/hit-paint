import { describe, expect, it } from 'vitest';
import { closeAndFill, fillUnfilledAreas, floodFillAdvanced } from '../../src/tools/smart-fill';
import { eraseVectorLayer } from '../../src/vector/vector-eraser';
import { adjustVectorWidth, pinchVectorPath } from '../../src/vector/vector-edit';
import { renderFocusLines, renderSpeedLines } from '../../src/domain/manga/effect-lines';
import { applyStoryEdits, extractStoryEntries, replaceStoryText } from '../../src/domain/manga/story-editor';
import { renderMannequinToGBuffer } from '../../src/domain/scene3d/scene3d-software-gbuffer';
import { createDefaultMannequin } from '../../src/domain/scene3d/mannequin';
import { convertLtRegion } from '../../src/domain/scene3d/lt-conversion';
import {
  AutoActionRecorder,
  deserializeAutoAction,
  playAutoAction,
  serializeAutoAction,
} from '../../src/domain/workflow/auto-action';
import { TimelapseRecorder } from '../../src/domain/workflow/timelapse';
import { buildIntermediateColorGrid, ColorHistory, mixPaintColors } from '../../src/color/color-mixer';
import {
  applyBorderEffect,
  applyExpressionColor,
  createSelectionFromLayerAlpha,
  selectionToQuickMaskOverlay,
} from '../../src/domain/workflow/layer-expression';
import { createDocument } from '../../src/core/document';
import type { PaintBook, RGBA, VectorLayerData } from '../../src/types';

const RED: RGBA = { r: 255, g: 0, b: 0, a: 255 };
const BLUE: RGBA = { r: 0, g: 0, b: 255, a: 255 };

describe('EX Diff Wave 1: Smart Fill & Vector Line Editing', () => {
  it('fills using reference layer with gap closing and area scaling without leaking through lineart gap', () => {
    const w = 40, h = 40;
    const ref = new Uint8ClampedArray(w * h * 4);
    const target = new Uint8ClampedArray(w * h * 4);

    // Draw a 20×20 box outline on ref layer with a 4px gap on the right wall
    for (let x = 10; x <= 30; x += 1) {
      ref[(10 * w + x) * 4 + 3] = 255;
      ref[(30 * w + x) * 4 + 3] = 255;
    }
    for (let y = 10; y <= 30; y += 1) {
      ref[(y * w + 10) * 4 + 3] = 255;
      if (y < 18 || y > 21) ref[(y * w + 30) * 4 + 3] = 255; // 4px gap at y=18..21
    }

    // Without gapClose, leaks to corner (0, 0)
    const leakTarget = new Uint8ClampedArray(w * h * 4);
    floodFillAdvanced(leakTarget, ref, w, h, 20, 20, RED, { gapClosePx: 0 });
    expect(leakTarget[3]).toBe(255); // leaked outside!

    // With gapClosePx: 3, stays cleanly inside the box!
    const count = floodFillAdvanced(target, ref, w, h, 20, 20, RED, { gapClosePx: 3, areaScalingPx: 1 });
    expect(count).toBeGreaterThan(200);
    expect(target[3]).toBe(0); // corner (0,0) untouched!
    expect(target[(20 * w + 20) * 4]).toBe(255); // interior painted red
  });

  it('supports Close & Fill (囲って塗る) and Fill Unfilled Areas (塗り残し部分に塗る)', () => {
    const w = 32, h = 32;
    const ref = new Uint8ClampedArray(w * h * 4);
    const target = new Uint8ClampedArray(w * h * 4);
    // Closed small 8×8 box at [12..19, 12..19]
    for (let i = 12; i <= 19; i += 1) {
      ref[(12 * w + i) * 4 + 3] = 255;
      ref[(19 * w + i) * 4 + 3] = 255;
      ref[(i * w + 12) * 4 + 3] = 255;
      ref[(i * w + 19) * 4 + 3] = 255;
    }

    const filled = closeAndFill(target, ref, w, h, [
      { x: 6, y: 6 }, { x: 26, y: 6 }, { x: 26, y: 26 }, { x: 6, y: 26 },
    ], BLUE);
    expect(filled).toBe(36); // 6×6 interior
    expect(target[(15 * w + 15) * 4 + 2]).toBe(255);
    expect(target[(8 * w + 8) * 4 + 3]).toBe(0); // exterior inside lasso stays transparent

    // Fill unfilled small island
    const t2 = new Uint8ClampedArray(w * h * 4);
    const unfilledCount = fillUnfilledAreas(t2, ref, w, h, RED, 64);
    expect(unfilledCount).toBe(36);
  });

  it('erases vector stroke strictly up to nearest intersection (交点まで消去), adjusts width, and pinches path', () => {
    // Cross of two lines: horizontal y=50 (x: 0..100) and vertical x=50 (y: 0..100)
    const vec: VectorLayerData = {
      subpaths: [
        { path: { points: [{ x: 0, y: 50 }, { x: 100, y: 50 }], closed: false }, stroke: { color: RED, width: 2 } },
        { path: { points: [{ x: 50, y: 0 }, { x: 50, y: 100 }], closed: false }, stroke: { color: RED, width: 2 } },
      ],
    };

    // Erase right wing of horizontal line at (75, 50) in intersection mode -> keeps [0..50] and full vertical line!
    const erased = eraseVectorLayer(vec, 75, 50, 5, 'intersection');
    expect(erased.subpaths.length).toBe(2);
    const horiz = erased.subpaths[0].path.points;
    expect(horiz[0].x).toBeCloseTo(0, 4);
    expect(horiz[horiz.length - 1].x).toBeCloseTo(50, 4);

    // Thicken & Pinch
    const thicker = adjustVectorWidth(erased, 25, 50, 60, 'thicken', 3);
    expect(thicker.subpaths[0].stroke!.width).toBe(5);

    const pinched = pinchVectorPath(thicker, 50, 50, 50, 70, 20);
    expect(pinched.subpaths[0].path.points[1].y).toBeCloseTo(70, 4);
  });
});

describe('EX Diff Wave 2: Focus/Speed Lines & Story Editor', () => {
  it('renders deterministic focus lines (集中線) and speed lines (流線) with clear center', () => {
    const focus = renderFocusLines({
      width: 128, height: 128, centerX: 64, centerY: 64, innerRadiusPx: 30, lineCount: 60, maxThicknessPx: 3, seed: 7,
    });
    // Center pixel must remain clear (alpha === 0)
    expect(focus[(64 * 128 + 64) * 4 + 3]).toBe(0);
    let ink = 0;
    for (let i = 3; i < focus.length; i += 4) if (focus[i] === 255) ink += 1;
    expect(ink).toBeGreaterThan(500);

    const speed = renderSpeedLines({ width: 128, height: 128, angleDeg: 15, lineCount: 40, maxThicknessPx: 3, seed: 7 });
    let sInk = 0;
    for (let i = 3; i < speed.length; i += 4) if (speed[i] === 255) sInk += 1;
    expect(sInk).toBeGreaterThan(300);
  });

  it('extracts, edits, and batch-replaces text across all pages in Story Editor', () => {
    const p1 = createDocument(32, 32, 'P1');
    p1.id = 'p1';
    p1.layers[0].textData = { text: '主人公の名前は太郎だ', x: 0, y: 0, color: RED, vertical: true };
    const p2 = createDocument(32, 32, 'P2');
    p2.id = 'p2';
    p2.layers[0].textData = { text: '太郎、行くぞ！', x: 0, y: 0, color: RED, vertical: true };
    const book: PaintBook = { version: 2, id: 'b1', name: 'Story', pages: [p1, p2], activePageId: 'p1' };

    expect(extractStoryEntries(book).length).toBe(2);
    const { book: replaced, updatedCount } = replaceStoryText(book, '太郎', '健太');
    expect(updatedCount).toBe(2);
    expect(extractStoryEntries(replaced).map((e) => e.text)).toEqual(['主人公の名前は健太だ', '健太、行くぞ！']);

    const { book: edited } = applyStoryEdits(replaced, [{ pageId: 'p1', layerId: p1.layers[0].id, text: '完了' }]);
    expect(edited.pages[0].layers[0].textData?.text).toBe('完了');
  });
});

describe('EX Diff Wave 3: Zero-Dependency 3D Mannequin -> Software G-Buffer -> LT Conversion', () => {
  it('renders mannequin bones to G-Buffer and extracts LT lineart & tone bands', () => {
    const scene = createDefaultMannequin('hero');
    const gbuf = renderMannequinToGBuffer(scene, 128, 128);
    const lt = convertLtRegion(gbuf, 0, 0, 128, 128, { toneLevels: 3 });

    let linePx = 0;
    for (let i = 0; i < lt.lineMask.length; i += 1) if (lt.lineMask[i] === 255) linePx += 1;
    expect(linePx).toBeGreaterThan(50);
    expect(lt.vectorPolylines.length).toBeGreaterThan(0);
  });
});

describe('EX Diff Wave 4: Auto Action, Timelapse, Color Mixer, Expression Color & Border Effect', () => {
  it('records, serializes, and replays Auto Actions deterministically', async () => {
    const rec = new AutoActionRecorder();
    rec.start();
    rec.record('addLayer', { name: 'Tone' });
    rec.record('expressionColor', { mode: 'monochrome' });
    const set = rec.stop('a1', 'Manga Finish');

    const roundtrip = deserializeAutoAction(serializeAutoAction(set));
    const log: string[] = [];
    const count = await playAutoAction(roundtrip, (action) => { log.push(action); });
    expect(count).toBe(2);
    expect(log).toEqual(['addLayer', 'expressionColor']);
  });

  it('captures downscaled Timelapse frames within maxFrames ring cap', () => {
    const tl = new TimelapseRecorder(64, 12);
    tl.setEnabled(true);
    const src = new Uint8ClampedArray(256 * 256 * 4).fill(200);
    for (let r = 1; r <= 15; r += 1) {
      tl.capture(src, 256, 256, r, r * 100);
    }
    expect(tl.frameCount).toBeLessThanOrEqual(12);
    expect(tl.getFrames()[0].width).toBe(64);
  });

  it('tracks Color History, mixes paint colors, and converts expression color / border effect / alpha selection', () => {
    const hist = new ColorHistory(4);
    hist.push(RED);
    hist.push(BLUE);
    hist.push(RED);
    expect(hist.colors.length).toBe(2);
    expect(hist.colors[0]).toEqual(RED);

    const mid = mixPaintColors(RED, BLUE, 0.5);
    expect(mid.r).toBe(128);
    expect(mid.b).toBe(128);
    expect(buildIntermediateColorGrid(RED, BLUE, BLUE, RED, 3, 3).length).toBe(9);

    // Expression color monochrome produces strictly {0, 255}
    const px = new Uint8ClampedArray(16 * 16 * 4);
    px[(8 * 16 + 8) * 4] = 200;
    px[(8 * 16 + 8) * 4 + 3] = 255;
    const mono = applyExpressionColor(px, 'monochrome', 128);
    expect(mono[(8 * 16 + 8) * 4]).toBe(0); // 0.299 * 200 = 60 < 128 -> black

    // Border effect adds outline around opaque center pixel
    const bordered = applyBorderEffect(px, 16, 16, 2, BLUE);
    expect(bordered[(8 * 16 + 9) * 4 + 2]).toBe(255);

    // Alpha selection & Quick Mask
    const sel = createSelectionFromLayerAlpha(px, 16, 16);
    expect(sel[8 * 16 + 8]).toBe(255);
    expect(sel[0]).toBe(0);
    const qm = selectionToQuickMaskOverlay(sel);
    expect(qm[(8 * 16 + 8) * 4]).toBe(255);
  });
});

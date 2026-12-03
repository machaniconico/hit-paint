import { describe, expect, it, vi } from 'vitest';
import {
  dragBalloonHandle,
  dragPanelGutterHandle,
  extractBalloonHandles,
  extractPanelGutterHandles,
  hitTestCanvasHandles,
} from '../../src/domain/canvas-handles';
import { generatePanelLayout } from '../../src/domain/manga/panel-auto-layout';
import type { BalloonSpec } from '../../src/domain/manga/balloon';
import { createBuiltinCubeProp, parseObjMesh } from '../../src/domain/scene3d/mesh-loader';
import { renderMeshToGBuffer } from '../../src/domain/scene3d/software-mesh-rasterizer';
import { convertLtRegion } from '../../src/domain/scene3d/lt-conversion';
import {
  cmykToSoftProofRgb,
  rgbaToDeviceCmykBytes,
  rgbToCmyk,
  softProofRgbaBuffer,
} from '../../src/color/cmyk';
import { exportStreamingPdf } from '../../src/io/pdf';
import {
  getDesktopAppInfo,
  isTauriDesktop,
  readBinaryFileNative,
  saveBinaryFileNative,
} from '../../src/platform/browser/tauri-bridge';

describe('Pillar 1: Direct Canvas Handle Manipulation', () => {
  it('hit-tests and drags shared panel gutter handles while preserving gutter width', () => {
    const panels = generatePanelLayout({ width: 400, height: 600, template: '4koma', gutterY: 20 });
    const handles = extractPanelGutterHandles(panels, 20);
    expect(handles.length).toBeGreaterThanOrEqual(3);

    const hit = hitTestCanvasHandles(handles, handles[0].x + 2, handles[0].y - 1, 12);
    expect(hit).not.toBeNull();

    const dragged = dragPanelGutterHandle(panels, hit!, hit!.x, hit!.y + 24, 20);
    expect(dragged[0].h).toBeCloseTo(panels[0].h + 24, 4);
    expect(dragged[1].y - (dragged[0].y + dragged[0].h)).toBeCloseTo(20, 4);
  });

  it('drags speech balloon center and tail-tip handles interactively', () => {
    const balloon: BalloonSpec = {
      id: 'b1',
      shape: 'ellipse',
      cx: 100,
      cy: 100,
      rx: 40,
      ry: 30,
      tails: [{ style: 'straight', baseAngleRad: Math.PI / 2, baseWidthPx: 14, tipX: 100, tipY: 160 }],
      fillColor: { r: 255, g: 255, b: 255, a: 255 },
      strokeColor: { r: 0, g: 0, b: 0, a: 255 },
      strokeWidth: 2,
      text: 'テスト',
      vertical: true,
    };

    const handles = extractBalloonHandles(balloon);
    expect(handles.length).toBe(2);

    const movedBody = dragBalloonHandle(balloon, handles[0], 130, 120);
    expect(movedBody.cx).toBe(130);
    expect(movedBody.tails[0].tipX).toBe(130);
    expect(movedBody.tails[0].tipY).toBe(180);

    const movedTail = dragBalloonHandle(movedBody, extractBalloonHandles(movedBody)[1], 180, 120);
    expect(movedTail.tails[0].tipX).toBe(180);
    expect(movedTail.tails[0].baseAngleRad).toBeCloseTo(0, 5);
  });
});

describe('Pillar 2: Zero-Dependency OBJ Mesh Loader & Software 3D Rasterizer -> LT', () => {
  it('parses Wavefront OBJ quads & groups into triangulated Mesh3D and extracts LT lines', () => {
    const obj = `
      # Simple quad wall
      o Wall
      v -1 -1 0
      v  1 -1 0
      v  1  1 0
      v -1  1 0
      f 1 2 3 4
    `;
    const mesh = parseObjMesh(obj);
    expect(mesh.name).toBe('Wall');
    expect(mesh.indices.length).toBe(6); // 1 quad -> 2 triangles

    const cube = createBuiltinCubeProp(1.2);
    const { gbuffer, shadedRgba } = renderMeshToGBuffer(cube, 96, 96, {
      yawDeg: 35,
      pitchDeg: 22,
      distanceM: 3.2,
    });
    let lit = 0;
    for (let i = 3; i < shadedRgba.length; i += 4) if (shadedRgba[i] === 255) lit += 1;
    expect(lit).toBeGreaterThan(200);

    const lt = convertLtRegion(gbuffer, 0, 0, 96, 96, { toneLevels: 3 });
    expect(lt.vectorPolylines.length).toBeGreaterThan(0);
  });
});

describe('Pillar 3: CMYK Conversion (TAC <= 300%), Soft Proof & DeviceCMYK PDF', () => {
  it('enforces TAC <= 300% ink limit, soft-proofs gamut, and emits valid /DeviceCMYK PDF', () => {
    const deep = rgbToCmyk(10, 15, 20, { gcr: 0.75, maxTac: 3.0 });
    expect(deep.c + deep.m + deep.y + deep.k).toBeLessThanOrEqual(3.0 + 1e-6);

    const proof = cmykToSoftProofRgb(rgbToCmyk(0, 255, 255));
    expect(proof.a).toBe(255);

    const rgba = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 20; rgba[i + 1] = 200; rgba[i + 2] = 240; rgba[i + 3] = 255;
    }
    const soft = softProofRgbaBuffer(rgba);
    expect(soft.length).toBe(rgba.length);

    const cmykBytes = rgbaToDeviceCmykBytes(rgba);
    expect(cmykBytes.length).toBe(16 * 16 * 4);

    const pdf = exportStreamingPdf(
      [{
        id: 'p1',
        widthPx: 16,
        heightPx: 16,
        dpi: 300,
        renderBand: (_y0, rows) => rgba.subarray(0, 16 * rows * 4),
      }],
      { colorSpace: 'cmyk', maxTac: 3.0 },
    );
    const pdfStr = new TextDecoder('latin1').decode(pdf.bytes);
    expect(pdfStr).toContain('/ColorSpace /DeviceCMYK');
    expect(pdfStr).toContain('/TrimBox');
  });
});

describe('Pillar 4: Rust / Tauri v2 Native IPC Bridge', () => {
  it('gracefully detects browser mode and invokes Tauri IPC when desktop internals are present', async () => {
    expect(isTauriDesktop()).toBe(false);
    expect(await getDesktopAppInfo()).toBeNull();

    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'app_info') {
        return { name: 'HIT Paint EX', version: '0.1.0', os: 'linux', arch: 'x86_64', runtime: 'Rust / Tauri v2' };
      }
      if (cmd === 'save_binary_file') return 4;
      if (cmd === 'read_binary_file') return [80, 75, 3, 4];
      return null;
    });

    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    try {
      expect(isTauriDesktop()).toBe(true);
      const info = await getDesktopAppInfo();
      expect(info?.runtime).toBe('Rust / Tauri v2');
      expect(await saveBinaryFileNative('/tmp/a.hitbook', new Uint8Array([1, 2, 3, 4]))).toBe(4);
      expect(await readBinaryFileNative('/tmp/a.hitbook')).toEqual(new Uint8Array([80, 75, 3, 4]));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { createDocument } from '../../src/core/document';
import { composite } from '../../src/core/compositor';
import '../../src/core/adjustments-ex';
import { applyLiquifyDab } from '../../src/tools/liquify-ex';
import { layoutVerticalJapanese, parseRubyText } from '../../src/domain/manga/japanese-typeset';
import { DEFAULT_JAPANESE_MANGA_FONTS, listAvailableJapaneseFonts } from '../../src/platform/browser/font-catalog';
import { createDefaultMannequin } from '../../src/domain/scene3d/mannequin';
import {
  projectMannequinGizmos,
  renderMannequinToGBuffer,
} from '../../src/domain/scene3d/scene3d-software-gbuffer';
import { parseGlbMesh } from '../../src/domain/scene3d/mesh-loader';
import { encodePcm16Wav, synthesizeCueAudioTrack } from '../../src/io/audio-wav';
import { exportSyncedMovieBundle } from '../../src/io/video';
import { readZip64 } from '../../src/io/hitbook';
import { exportPSD, importPSD } from '../../src/io/psd';

describe('Gap 1: Extended Liquify (Twirl/Reconstruct) & Non-Destructive Adjustment Layers', () => {
  it('applies non-destructive tone-curve and gradient-map adjustment layers in compositor', () => {
    const doc = createDocument(8, 8, 'Adj Test');
    const base = doc.layers[0];
    base.pixels!.fill(0);
    for (let i = 0; i < base.pixels!.length; i += 4) {
      base.pixels![i] = 100;
      base.pixels![i + 1] = 100;
      base.pixels![i + 2] = 100;
      base.pixels![i + 3] = 255;
    }

    // Tone curve lifting midtones
    doc.layers.push({
      id: 'adj-curve',
      name: 'Curve',
      kind: 'adjustment',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      clipping: false,
      adjustment: { type: 'tone-curve', curvePoints: [[0, 0], [100, 180], [255, 255]] },
    });
    const lifted = composite(doc);
    expect(lifted.data[0]).toBeGreaterThan(170);
    // Base raster pixels remain untouched (non-destructive)
    expect(base.pixels![0]).toBe(100);

    // Gradient map remapping luminance to dark-blue -> warm-gold
    doc.layers[doc.layers.length - 1] = {
      id: 'adj-gmap',
      name: 'GradMap',
      kind: 'adjustment',
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      locked: false,
      clipping: false,
      adjustment: {
        type: 'gradient-map',
        gradientStops: [
          { pos: 0, r: 0, g: 0, b: 255 },
          { pos: 1, r: 255, g: 0, b: 0 },
        ],
      },
    };
    const mapped = composite(doc);
    expect(mapped.data[0]).toBeGreaterThan(80); // R component from gradient
    expect(mapped.data[2]).toBeGreaterThan(100); // B component from gradient
  });

  it('twirls and reconstructs pixels smoothly with applyLiquifyDab', () => {
    const w = 16;
    const h = 16;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        pixels[i] = x < 8 ? 255 : 0;
        pixels[i + 3] = 255;
      }
    }
    const orig = pixels.slice();
    applyLiquifyDab(pixels, w, h, { mode: 'twirl-cw', x: 8, y: 8, radius: 6, strength: 0.9 });
    let diffAfterTwirl = 0;
    for (let i = 0; i < pixels.length; i += 4) diffAfterTwirl += Math.abs(pixels[i] - orig[i]);
    expect(diffAfterTwirl).toBeGreaterThan(200);

    applyLiquifyDab(pixels, w, h, {
      mode: 'reconstruct',
      x: 8,
      y: 8,
      radius: 8,
      strength: 1.0,
      originalSnapshot: orig,
    });
    let diffAfterRecon = 0;
    for (let i = 0; i < pixels.length; i += 4) diffAfterRecon += Math.abs(pixels[i] - orig[i]);
    expect(diffAfterRecon).toBeLessThan(diffAfterTwirl);
  });
});

describe('Gap 2: Japanese Vertical Typesetting (Ruby, Kinsoku, Tatechuyoko, Local Fonts)', () => {
  it('parses ruby & tatechuyoko and enforces kinsoku shori line breaks', async () => {
    const tokens = parseRubyText('｜超電磁砲《レールガン》12!?。');
    expect(tokens.some((t) => t.base === '超電磁砲' && t.ruby === 'レールガン')).toBe(true);
    expect(tokens.some((t) => t.base === '12' && t.isTatechuyoko)).toBe(true);
    expect(tokens.some((t) => t.base === '!?' && t.isTatechuyoko)).toBe(true);

    const layout = layoutVerticalJapanese('漢字《かんじ》あいう。', {
      fontSizePx: 20,
      maxColumnHeightPx: 100, // 5 chars max -> '。' must hang on column 0 instead of starting column 1
      enableKinsoku: true,
    });
    const period = layout.glyphs.find((g) => g.text === '。');
    expect(period).toBeDefined();
    expect(period!.columnIndex).toBe(0);
    expect(layout.glyphs.some((g) => g.isRuby)).toBe(true);

    const fonts = await listAvailableJapaneseFonts();
    expect(fonts.length).toBeGreaterThanOrEqual(DEFAULT_JAPANESE_MANGA_FONTS.length);
  });
});

describe('Gap 3: 3D Body Morphs, Bone Gizmo Projection, Ground Shadow & Binary GLB/VRM Loader', () => {
  it('morphs mannequin proportions, projects bone gizmos, casts ground shadow, and parses GLB/VRM', () => {
    const scene = createDefaultMannequin('morph-test');
    const gizmosNormal = projectMannequinGizmos(scene, 128, 128);
    const gizmosWide = projectMannequinGizmos(scene, 128, 128, { shoulderWidth: 1.5, headScale: 1.3 });
    expect(gizmosNormal.length).toBe(scene.bones.length);
    const armNormal = gizmosNormal.find((g) => g.id === 'upperArmL')!;
    const armWide = gizmosWide.find((g) => g.id === 'upperArmL')!;
    expect(Math.abs(armWide.x - 64)).toBeGreaterThan(Math.abs(armNormal.x - 64));

    const gbufShadow = renderMannequinToGBuffer(scene, 96, 96, { groundShadow: true });
    let shadowPixels = 0;
    for (let i = 0; i < gbufShadow.objectId.length; i++) {
      if (gbufShadow.objectId[i] === 0 && (gbufShadow.luminance?.[i] ?? 1) < 0.99) shadowPixels++;
    }
    expect(shadowPixels).toBeGreaterThan(10);

    // Construct a minimal valid binary GLB/VRM file (header + JSON chunk + BIN chunk)
    const verts = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const binPadLen = Math.ceil(verts.byteLength / 4) * 4;
    const jsonObj = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: binPadLen }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: verts.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ name: 'VrmAvatar', primitives: [{ attributes: { POSITION: 0 } }] }],
    };
    let jsonStr = JSON.stringify(jsonObj);
    while (jsonStr.length % 4 !== 0) jsonStr += ' ';
    const jsonBytes = new TextEncoder().encode(jsonStr);
    const totalLen = 12 + 8 + jsonBytes.byteLength + 8 + binPadLen;
    const glb = new Uint8Array(totalLen);
    const dv = new DataView(glb.buffer);
    dv.setUint32(0, 0x46546c67, true); // 'glTF'
    dv.setUint32(4, 2, true); // version 2
    dv.setUint32(8, totalLen, true);
    dv.setUint32(12, jsonBytes.byteLength, true);
    dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
    glb.set(jsonBytes, 20);
    const binOff = 20 + jsonBytes.byteLength;
    dv.setUint32(binOff, binPadLen, true);
    dv.setUint32(binOff + 4, 0x004e4942, true); // 'BIN\0'
    glb.set(new Uint8Array(verts.buffer), binOff + 8);

    const parsed = parseGlbMesh(glb);
    expect(parsed.name).toBe('VrmAvatar');
    expect(parsed.indices.length).toBe(3);
    expect(parsed.positions[3]).toBeCloseTo(1, 5);
  });
});

describe('Gap 4: Audio-Synchronized WAV & Movie Export Bundle', () => {
  it('encodes valid RIFF/WAVE PCM16 and bundles frames + audio.wav + FFmpeg script in ZIP64', () => {
    const pcm = synthesizeCueAudioTrack(0.25, 48_000, [0, 0.1]);
    const wav = encodePcm16Wav(pcm, 48_000, 1);
    expect(new TextDecoder('ascii').decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(new TextDecoder('ascii').decode(wav.subarray(8, 12))).toBe('WAVE');

    const bundle = exportSyncedMovieBundle(
      {
        width: 8,
        height: 8,
        rate: { num: 24000, den: 1001 },
        totalFrames: 3,
        requireStrictCfr: true,
        includeAudio: true,
        renderFrame: () => new Uint8ClampedArray(8 * 8 * 4).fill(255),
      },
      pcm,
      48_000,
    );
    const entries = readZip64(bundle.archiveBytes);
    expect(entries.has('audio.wav')).toBe(true);
    expect(entries.has('manifest.json')).toBe(true);
    expect(entries.has('encode_mp4.sh')).toBe(true);
    const script = new TextDecoder().decode(entries.get('encode_mp4.sh')!.data);
    expect(script).toContain('24000/1001');
  });
});

describe('Gap 5: PSD All-28 Blend Modes & Adjustment Layer Roundtrip', () => {
  it('roundtrips extended blend modes (vivid-light, luminosity) and adjustment layers in PSD', async () => {
    const doc = createDocument(8, 8, 'PSD EX Roundtrip');
    doc.layers[0].blendMode = 'vivid-light';
    doc.layers.push({
      id: 'adj-bc',
      name: 'BrightnessAdj',
      kind: 'adjustment',
      visible: true,
      opacity: 0.8,
      blendMode: 'normal',
      locked: false,
      clipping: false,
      adjustment: { type: 'brightness-contrast', opts: { brightness: 20, contrast: 15 } },
    });

    const buf = exportPSD(doc);
    const { doc: imported } = await importPSD(buf);
    const vividLayer = imported.layers.find((l) => l.blendMode === 'vivid-light');
    expect(vividLayer).toBeDefined();
    const adjLayer = imported.layers.find((l) => l.kind === 'adjustment');
    expect(adjLayer).toBeDefined();
    expect(adjLayer!.adjustment?.type).toBe('brightness-contrast');
  });
});

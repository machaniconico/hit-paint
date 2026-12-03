/**
 * PSD Import / Export
 *
 * Uses ag-psd (v21) for binary parsing/serialisation.
 * All pixel data is kept as plain Uint8ClampedArray (useImageData:true) to
 * avoid premultiplied-alpha corruption and to stay headless-friendly.
 */

import { readPsd, writePsd, initializeCanvas } from 'ag-psd';
import type { Layer as AgLayer, Psd } from 'ag-psd';
import { createDocument, createRasterLayer, uid } from '../core/document';
import type { ActiveBlendMode, AdjustmentSpec, BlendMode, ImportResult, Layer, PaintDocument } from '../types';

// ---------------------------------------------------------------------------
// Headless canvas initialisation
//
// ag-psd's default createImageData() calls canvas.getContext('2d').createImageData()
// which fails under jsdom (no canvas). We override it here so that the module
// works both headlessly (tests/Node) and in the browser (where globalThis.ImageData
// is the real DOM class).
// ---------------------------------------------------------------------------
initializeCanvas(
  // createCanvas stub — only used for canvas-based export paths, not our code path
  (w, h) => {
    const el = typeof document !== 'undefined'
      ? document.createElement('canvas')
      : ({ width: w, height: h, getContext: () => null } as unknown as HTMLCanvasElement);
    el.width = w;
    el.height = h;
    return el;
  },
  // createCanvasFromData stub — not used in our code path
  undefined,
  // createImageData override — uses the global ImageData (polyfilled in tests)
  (w, h) => new ImageData(w, h),
);

// ---------------------------------------------------------------------------
// Blend-mode look-up tables
// ---------------------------------------------------------------------------

/** ag-psd blend-mode string → our BlendMode (all 28 + pass-through) */
const AG_TO_OUR: Record<string, BlendMode> = {
  'normal': 'normal',
  'multiply': 'multiply',
  'screen': 'screen',
  'overlay': 'overlay',
  'darken': 'darken',
  'lighten': 'lighten',
  'color dodge': 'color-dodge',
  'color burn': 'color-burn',
  'linear burn': 'linear-burn',
  'hard light': 'hard-light',
  'soft light': 'soft-light',
  'vivid light': 'vivid-light',
  'linear light': 'linear-light',
  'pin light': 'pin-light',
  'hard mix': 'hard-mix',
  'difference': 'difference',
  'exclusion': 'exclusion',
  'linear dodge': 'add',
  'subtract': 'subtract',
  'divide': 'divide',
  'darker color': 'darker-color',
  'lighter color': 'lighter-color',
  'hue': 'hue',
  'saturation': 'saturation',
  'color': 'color',
  'luminosity': 'luminosity',
  'pass through': 'pass-through',
};

/** our BlendMode → ag-psd blend-mode string */
const OUR_TO_AG: Record<ActiveBlendMode, string> & Partial<Record<BlendMode, string>> = {
  'normal': 'normal',
  'multiply': 'multiply',
  'screen': 'screen',
  'overlay': 'overlay',
  'darken': 'darken',
  'lighten': 'lighten',
  'color-dodge': 'color dodge',
  'glow-dodge': 'color dodge',
  'color-burn': 'color burn',
  'linear-burn': 'linear burn',
  'hard-light': 'hard light',
  'soft-light': 'soft light',
  'vivid-light': 'vivid light',
  'linear-light': 'linear light',
  'pin-light': 'pin light',
  'hard-mix': 'hard mix',
  'difference': 'difference',
  'exclusion': 'exclusion',
  'add': 'linear dodge',
  'add-glow': 'linear dodge',
  'subtract': 'subtract',
  'divide': 'divide',
  'darker-color': 'darker color',
  'lighter-color': 'lighter color',
  'hue': 'hue',
  'saturation': 'saturation',
  'color': 'color',
  'luminosity': 'luminosity',
  'pass-through': 'pass through',
};

function importPsdAdjustment(agLayer: AgLayer): AdjustmentSpec | undefined {
  const adj = agLayer.adjustment;
  if (!adj) return undefined;
  if (adj.type === 'brightness/contrast') {
    return {
      type: 'brightness-contrast',
      opts: { brightness: adj.brightness ?? 0, contrast: adj.contrast ?? 0 },
    };
  }
  if (adj.type === 'hue/saturation') {
    return {
      type: 'hue-saturation',
      opts: { hue: adj.master?.a ?? 0, saturation: adj.master?.b ?? 0 },
    };
  }
  if (adj.type === 'invert') {
    return { type: 'invert' };
  }
  if (adj.type === 'levels' && adj.rgb) {
    return {
      type: 'levels',
      opts: {
        inBlack: adj.rgb.shadowInput ?? 0,
        inWhite: adj.rgb.highlightInput ?? 255,
        gamma: adj.rgb.midtoneInput ?? 1,
        outBlack: adj.rgb.shadowOutput ?? 0,
        outWhite: adj.rgb.highlightOutput ?? 255,
      },
    };
  }
  if (adj.type === 'curves' && adj.rgb && adj.rgb.length >= 2) {
    return {
      type: 'tone-curve',
      curvePoints: adj.rgb.map((pt) => [pt.input, pt.output] as [number, number]),
    };
  }
  return undefined;
}

function exportPsdAdjustment(spec: AdjustmentSpec): AgLayer['adjustment'] | undefined {
  if (spec.type === 'brightness-contrast') {
    return {
      type: 'brightness/contrast',
      brightness: spec.opts?.brightness ?? 0,
      contrast: spec.opts?.contrast ?? 0,
    };
  }
  if (spec.type === 'invert') {
    return { type: 'invert' };
  }
  if (spec.type === 'levels') {
    return {
      type: 'levels',
      rgb: {
        shadowInput: spec.opts?.inBlack ?? 0,
        highlightInput: spec.opts?.inWhite ?? 255,
        midtoneInput: spec.opts?.gamma ?? 1,
        shadowOutput: spec.opts?.outBlack ?? 0,
        highlightOutput: spec.opts?.outWhite ?? 255,
      },
    };
  }
  if (spec.type === 'tone-curve' && spec.curvePoints && spec.curvePoints.length >= 2) {
    return {
      type: 'curves',
      rgb: spec.curvePoints.map(([input, output]) => ({ input, output })),
    };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/**
 * Parse a PSD ArrayBuffer and return a PaintDocument.
 *
 * Layer ordering: ag-psd children[0] is the TOP layer (same as the PS panel).
 * Our doc.layers is bottom=index 0. So we reverse the children array during import.
 */
export async function importPSD(buffer: ArrayBuffer): Promise<ImportResult> {
  const warnings: string[] = [];

  const psd = readPsd(buffer, {
    useImageData: true,
    skipCompositeImageData: false,
    skipThumbnail: true,
  });

  const docWidth = psd.width;
  const docHeight = psd.height;

  // Resolve DPI from image resources when available.
  const dpi =
    psd.imageResources?.resolutionInfo?.horizontalResolution ?? 72;

  // Start with a minimal document so we inherit id/selection scaffolding.
  const doc = createDocument(docWidth, docHeight, psd.name ?? '無題', dpi);
  // Remove the two default layers; we will build our own from PSD data.
  doc.layers = [];
  doc.activeLayerId = null;

  const agChildren: AgLayer[] = psd.children ?? [];

  // ag-psd: children[0] = top of panel → reverse to get bottom-first order.
  const bottomFirst = [...agChildren].reverse();

  for (const agLayer of bottomFirst) {
    const layerName = agLayer.name ?? 'レイヤー';

    // Map blend mode; fall back to 'normal' with a warning on unknown values.
    let blendMode: BlendMode = 'normal';
    if (agLayer.blendMode) {
      if (agLayer.blendMode in AG_TO_OUR) {
        blendMode = AG_TO_OUR[agLayer.blendMode];
      } else {
        warnings.push(
          `レイヤー「${layerName}」のブレンドモード「${agLayer.blendMode}」は未対応です。通常に変換しました。`,
        );
      }
    }

    // ag-psd returns opacity already normalised to 0-1 (divides by 0xff internally).
    const opacity = agLayer.opacity !== undefined ? agLayer.opacity : 1;
    const visible = !agLayer.hidden;
    const clipping = agLayer.clipping ?? false;

    // Preserve non-destructive PSD adjustment layers when present
    const importedAdj = importPsdAdjustment(agLayer);
    if (importedAdj) {
      doc.layers.push({
        id: uid('layer'),
        name: layerName,
        kind: 'adjustment',
        visible,
        opacity,
        blendMode,
        locked: false,
        clipping,
        adjustment: importedAdj,
      });
      continue;
    }

    // Layers without imageData (group or empty) get an empty raster + warning.
    if (!agLayer.imageData) {
      warnings.push(
        `レイヤー「${layerName}」に画像データがありません（グループまたは空レイヤー）。空のラスターレイヤーとして読み込みました。`,
      );
      const emptyLayer = createRasterLayer(docWidth, docHeight, layerName);
      emptyLayer.blendMode = blendMode;
      emptyLayer.opacity = opacity;
      emptyLayer.visible = visible;
      emptyLayer.clipping = clipping;
      doc.layers.push(emptyLayer);
      continue;
    }

    // Blit the (potentially smaller) layer image data into a doc-sized buffer.
    const pixels = new Uint8ClampedArray(docWidth * docHeight * 4);
    const layerLeft = agLayer.left ?? 0;
    const layerTop = agLayer.top ?? 0;
    const layerWidth = agLayer.imageData.width;
    const layerHeight = agLayer.imageData.height;
    const src = agLayer.imageData.data as Uint8ClampedArray;

    for (let row = 0; row < layerHeight; row++) {
      const dstY = layerTop + row;
      if (dstY < 0 || dstY >= docHeight) continue;

      for (let col = 0; col < layerWidth; col++) {
        const dstX = layerLeft + col;
        if (dstX < 0 || dstX >= docWidth) continue;

        const srcIdx = (row * layerWidth + col) * 4;
        const dstIdx = (dstY * docWidth + dstX) * 4;

        pixels[dstIdx] = src[srcIdx];
        pixels[dstIdx + 1] = src[srcIdx + 1];
        pixels[dstIdx + 2] = src[srcIdx + 2];
        pixels[dstIdx + 3] = src[srcIdx + 3];
      }
    }

    const layer: Layer = {
      id: uid('layer'),
      name: layerName,
      kind: 'raster',
      visible,
      opacity,
      blendMode,
      locked: false,
      clipping,
      pixels,
    };

    doc.layers.push(layer);
  }

  // Make sure there is always at least one layer, and set an active layer.
  if (doc.layers.length === 0) {
    doc.layers.push(createRasterLayer(docWidth, docHeight));
    warnings.push('PSDにレイヤーが見つかりませんでした。空のレイヤーを作成しました。');
  }

  doc.activeLayerId = doc.layers[doc.layers.length - 1].id;

  return { doc, warnings };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function pixelsWithMaskBakedIntoAlpha(
  pixels: Uint8ClampedArray,
  mask: Uint8ClampedArray | undefined,
  width: number,
  height: number,
): Uint8ClampedArray {
  if (!mask) return pixels;

  const baked = new Uint8ClampedArray(pixels);
  const pixelCount = width * height;

  for (let p = 0; p < pixelCount; p++) {
    const alphaIndex = p * 4 + 3;
    const coverage = mask[p] ?? 0;
    baked[alphaIndex] = Math.round((baked[alphaIndex] * coverage) / 255);
  }

  return baked;
}

/**
 * Serialise a PaintDocument to a PSD ArrayBuffer.
 *
 * Layer ordering: our doc.layers[0] is the BOTTOM layer.
 * ag-psd children[0] is the TOP layer.  So we reverse on export.
 */
export function exportPSD(doc: PaintDocument): ArrayBuffer {
  const { width, height, layers } = doc;

  // Build ag-psd Layer objects in top-first order (reverse of our bottom-first).
  const children: AgLayer[] = [...layers].reverse().map((layer) => {
    const agBlendMode = OUR_TO_AG[layer.blendMode] ?? 'normal';

    // Build an ImageData-compatible object for ag-psd (works headlessly).
    const data = layer.pixels
      ? pixelsWithMaskBakedIntoAlpha(layer.pixels, layer.mask, width, height)
      : undefined;
    const pixelData = layer.pixels
      ? {
          data,
          width,
          height,
        }
      : undefined;

    const exportedAdj = layer.kind === 'adjustment' && layer.adjustment
      ? exportPsdAdjustment(layer.adjustment)
      : undefined;

    return {
      name: layer.name,
      imageData: pixelData,
      ...(exportedAdj ? { adjustment: exportedAdj } : {}),
      // ag-psd expects opacity 0-1 (it converts to 0-255 internally).
      opacity: layer.opacity,
      hidden: !layer.visible,
      blendMode: agBlendMode as AgLayer['blendMode'],
      clipping: layer.clipping,
    } as AgLayer;
  });

  const psd: Psd = {
    width,
    height,
    children,
  };

  return writePsd(psd, { generateThumbnail: false });
}

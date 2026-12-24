/**
 * PSD Import / Export
 *
 * Uses ag-psd (v21) for binary parsing/serialisation.
 * All pixel data is kept as plain Uint8ClampedArray (useImageData:true) to
 * avoid premultiplied-alpha corruption and to stay headless-friendly.
 */

import { readPsd, writePsd, initializeCanvas } from 'ag-psd';
import type { Color, Layer as AgLayer, LayerTextData, Psd } from 'ag-psd';
import { createDocument, createRasterLayer, uid } from '../core/document';
import { clampByte } from '../core/pixel-utils';
import { layoutText } from '../text/text-layout';
import { layoutVerticalText } from '../text/text-vertical';
import type { ActiveBlendMode, AdjustmentSpec, BlendMode, ImportResult, PaintDocument, RGBA, TextLayerData } from '../types';
import { isTextAlign } from './text-data';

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

const DEFAULT_PSD_FONT = 'MyriadPro-Regular';
const BITMAP_GLYPH_HEIGHT = 7;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number > 0 ? number : undefined;
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?|\u0003/g, '\n');
}

function importTextColor(color: Color | undefined): RGBA {
  if (!color || typeof color !== 'object') return { r: 0, g: 0, b: 0, a: 255 };
  const byte = (value: number, fallback = 0) => clampByte(finiteNumber(value) ?? fallback);
  if ('r' in color) {
    return { r: byte(color.r), g: byte(color.g), b: byte(color.b), a: 'a' in color ? byte(color.a, 255) : 255 };
  }
  if ('k' in color) {
    const gray = byte(color.k);
    if ('c' in color) {
      const lightness = 1 - gray / 255;
      return {
        r: byte((255 - byte(color.c)) * lightness),
        g: byte((255 - byte(color.m)) * lightness),
        b: byte((255 - byte(color.y)) * lightness),
        a: 255,
      };
    }
    return { r: gray, g: gray, b: gray, a: 255 };
  }
  return { r: 0, g: 0, b: 0, a: 255 };
}

// In point text the transform locates a baseline and justification anchor.
// Without Photoshop bounds, estimate the extents using HIT Paint's bitmap metrics.
function pointTextBounds(data: TextLayerData, fontSize: number) {
  const { width, height } = data.vertical ? layoutVerticalText(data.text, data) : layoutText(data.text, data);
  const alignOffset = data.align === 'center' ? 0.5 : data.align === 'right' ? 1 : 0;
  const left = data.vertical ? -width : -width * alignOffset;
  const top = data.vertical ? -height * alignOffset : -fontSize;
  return [left, top, left + Math.max(1, width), top + Math.max(1, height)];
}

function usableBounds(bounds: (number | undefined)[] | undefined): bounds is [number, number, number, number] {
  return !!bounds && bounds.length === 4 && bounds.every(Number.isFinite)
    && (bounds[2]! > bounds[0]! || bounds[3]! > bounds[1]!);
}

function descriptorBounds(bounds: LayerTextData['bounds']): number[] | undefined {
  return bounds && [bounds.left.value, bounds.top.value, bounds.right.value, bounds.bottom.value];
}

function importPsdText(text: LayerTextData, layer: AgLayer, warnings: string[]): TextLayerData {
  // PSD text may vary across runs. Use the first run where it overrides the base style.
  const style = { ...text.style, ...text.styleRuns?.[0]?.style };
  const justification = text.paragraphStyleRuns?.[0]?.style.justification ?? text.paragraphStyle?.justification;
  const align = justification === 'center' || justification === 'right'
    ? justification
    : typeof justification === 'string' && justification.startsWith('justify-') ? 'justify' : 'left';
  const transform = text.transform;
  const a = finiteNumber(transform?.[0]) ?? 1;
  const b = finiteNumber(transform?.[1]) ?? 0;
  const c = finiteNumber(transform?.[2]) ?? 0;
  const d = finiteNumber(transform?.[3]) ?? 1;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  const factor = positiveNumber(sx / 2 + sy / 2) ?? 1;
  if (Math.abs(b) > 1e-3 || Math.abs(c) > 1e-3 || Math.abs(sx - sy) > 1e-3 || a < 0 || d < 0) {
    warnings.push(`テキストレイヤー「${layer.name ?? ''}」の回転、傾き、または非均一な拡大縮小を均一な拡大縮小に近似しました。`);
  }
  const baseFontSize = positiveNumber(style.fontSize) ?? BITMAP_GLYPH_HEIGHT;
  const fontSize = positiveNumber(baseFontSize * factor) ?? baseFontSize;
  const tracking = finiteNumber(style.tracking);
  const lineHeight = style.autoLeading ? undefined : positiveNumber((finiteNumber(style.leading) ?? 0) * factor);
  const box = text.shapeType === 'box' ? text.boxBounds : undefined;
  const maxWidth = box ? positiveNumber((box[2] - box[0]) * sx) : undefined;

  const data: TextLayerData = {
    text: normalizeText(text.text),
    x: finiteNumber(layer.left) ?? 0,
    y: finiteNumber(layer.top) ?? 0,
    vertical: text.orientation === 'vertical',
    fontFamily: typeof style.font?.name === 'string' ? style.font.name.trim() || DEFAULT_PSD_FONT : DEFAULT_PSD_FONT,
    fontSize,
    scale: Math.max(1, fontSize / BITMAP_GLYPH_HEIGHT),
    color: importTextColor(style.fillColor),
    align,
    bold: style.fauxBold === true,
    italic: style.fauxItalic === true,
    // Round off EngineData's tracking serialization noise before bitmap layout truncates spacing.
    letterSpacing: tracking === undefined ? 1 : Math.round(tracking * fontSize * 100) / 100_000,
    ...(lineHeight !== undefined ? { lineHeight } : {}),
    ...(maxWidth !== undefined ? { maxWidth } : {}),
  };

  // TySh bounds are in text space. The raster layer rectangle is in document space.
  const tyShBounds = [text.left, text.top, text.right, text.bottom];
  const local = [box, descriptorBounds(text.boundingBox), descriptorBounds(text.bounds), tyShBounds].find(usableBounds);
  const tx = finiteNumber(transform?.[4]);
  const ty = finiteNumber(transform?.[5]);
  if (tx === undefined || ty === undefined) return data;

  // Photoshop may supply layer offsets even for text with no raster channel.
  if (!local && (layer.imageData || data.x !== 0 || data.y !== 0)) return data;

  if (local) {
    const [left, top, right, bottom] = local;
    data.x = finiteNumber(tx + Math.min(a * left, a * right) + Math.min(c * top, c * bottom)) ?? data.x;
    data.y = finiteNumber(ty + Math.min(b * left, b * right) + Math.min(d * top, d * bottom)) ?? data.y;
  } else {
    const [left, top] = pointTextBounds(data, fontSize);
    const pointX = finiteNumber(text.pointBase?.[0]) ?? 0;
    const pointY = finiteNumber(text.pointBase?.[1]) ?? 0;
    data.x = finiteNumber(tx + a * pointX + c * pointY + left) ?? data.x;
    data.y = finiteNumber(ty + b * pointX + d * pointY + top) ?? data.y;
  }
  return data;
}

function exportPsdText(data: TextLayerData, docHeight: number): LayerTextData {
  const scale = positiveNumber(data.scale);
  const fontSize = positiveNumber(data.fontSize) ?? positiveNumber(BITMAP_GLYPH_HEIGHT * (scale ?? 1)) ?? BITMAP_GLYPH_HEIGHT;
  const letterSpacing = finiteNumber(data.letterSpacing) ?? 1;
  const lineHeight = positiveNumber(data.lineHeight);
  const maxWidth = positiveNumber(data.maxWidth);
  const text = normalizeText(typeof data.text === 'string' ? data.text : '');
  const vertical = data.vertical === true;
  const align = isTextAlign(data.align) ? data.align : 'left';
  const x = finiteNumber(data.x) ?? 0;
  const y = finiteNumber(data.y) ?? 0;
  const [left, top, right, bottom] = maxWidth === undefined
    ? pointTextBounds({ ...data, text, scale, vertical, align, maxWidth, letterSpacing }, fontSize)
    : [0, 0, maxWidth, docHeight];
  const px = (value: number) => ({ units: 'Pixels' as const, value });

  return {
    // ag-psd writes CR line breaks in both the TySh descriptor and EngineData.
    text,
    orientation: vertical ? 'vertical' : 'horizontal',
    transform: [1, 0, 0, 1, x - left, y - top],
    // Preserve the layout origin at subpixel precision, even when the raster is canvas-sized.
    bounds: { left: px(left), top: px(top), right: px(right), bottom: px(bottom) },
    style: {
      font: { name: typeof data.fontFamily === 'string' ? data.fontFamily.trim() || DEFAULT_PSD_FONT : DEFAULT_PSD_FONT },
      fontSize,
      fillColor: importTextColor(data.color),
      fauxBold: data.bold === true,
      fauxItalic: data.italic === true,
      // Photoshop tracking is in thousandths of an em. HIT Paint uses pixels.
      tracking: letterSpacing / fontSize * 1000,
      ...(lineHeight !== undefined ? { leading: lineHeight, autoLeading: false } : {}),
    },
    paragraphStyle: { justification: align === 'justify' ? 'justify-all' : align },
    ...(maxWidth !== undefined ? { shapeType: 'box', boxBounds: [0, 0, maxWidth, docHeight] } : {}),
  };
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
    const importedAdj = agLayer.text ? undefined : importPsdAdjustment(agLayer);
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

    const { imageData, text } = agLayer;
    if (!imageData && !text) {
      warnings.push(
        `レイヤー「${layerName}」に画像データがありません（グループまたは空レイヤー）。空のラスターレイヤーとして読み込みました。`,
      );
    }

    // Blit the (potentially smaller) layer image data into a doc-sized buffer.
    const pixels = new Uint8ClampedArray(docWidth * docHeight * 4);
    if (imageData) {
      const layerLeft = agLayer.left ?? 0;
      const layerTop = agLayer.top ?? 0;
      const { width: layerWidth, height: layerHeight, data: src } = imageData;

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
    }

    doc.layers.push({
      id: uid('layer'),
      name: layerName,
      kind: 'raster',
      visible,
      opacity,
      blendMode,
      locked: false,
      clipping,
      pixels,
      ...(text ? { textData: importPsdText(text, agLayer, warnings) } : {}),
    });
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
      ...(layer.textData ? { text: exportPsdText(layer.textData, height) } : {}),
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

/**
 * PSD Import / Export
 *
 * Uses ag-psd (v21) for binary parsing/serialisation.
 * All pixel data is kept as plain Uint8ClampedArray (useImageData:true) to
 * avoid premultiplied-alpha corruption and to stay headless-friendly.
 */

import { readPsd, writePsd, initializeCanvas } from 'ag-psd';
import type { Color, Layer as AgLayer, LayerTextData, LinkedFile, PlacedLayer, Psd } from 'ag-psd';
import {
  CMYK_PRINT_PROFILES,
  rgbaToDeviceCmykBytes,
  type CmykPrintProfileId,
} from '../color/cmyk';
import { composite } from '../core/compositor';
import { createDocument, createRasterLayer, uid } from '../core/document';
import { clampByte } from '../core/pixel-utils';
import { layoutText } from '../text/text-layout';
import { layoutVerticalText } from '../text/text-vertical';
import { rasterizeTextLayer } from '../text/text-layer';
import type { ActiveBlendMode, AdjustmentSpec, BlendMode, ImportResult, Layer, PaintDocument, RGBA, TextLayerData } from '../types';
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

const SMART_OBJECT_TYPES = new Set<'unknown' | 'vector' | 'raster' | 'image stack'>([
  'unknown',
  'vector',
  'raster',
  'image stack',
]);

function importSmartObjectData(agLayer: AgLayer, psd: Psd): Layer['smartObjectData'] | undefined {
  const placed = agLayer.placedLayer;
  if (!placed) return undefined;
  const linked = psd.linkedFiles?.find((file) => file.id === placed.id)
    ?? (placed.placed ? psd.linkedFiles?.find((file) => file.id === placed.placed) : undefined);
  const width = finiteNumber(placed.width);
  const height = finiteNumber(placed.height);
  const transform = Array.isArray(placed.transform)
    ? placed.transform.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    : undefined;
  const type = SMART_OBJECT_TYPES.has(placed.type) ? placed.type : 'unknown';
  return {
    id: placed.id,
    ...(placed.placed !== undefined ? { placedId: placed.placed } : {}),
    type,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(transform ? { transform: [...transform] } : {}),
    ...(linked?.name !== undefined ? { fileName: linked.name } : {}),
    ...(linked?.type !== undefined ? { fileType: linked.type } : {}),
    ...(linked?.data !== undefined ? { fileData: new Uint8Array(linked.data) } : {}),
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

    const smartObjectData = importSmartObjectData(agLayer, psd);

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
        ...(smartObjectData ? { smartObjectData } : {}),
      });
      continue;
    }

    const { imageData, text } = agLayer;
    if (!imageData && !text && !agLayer.placedLayer) {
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
      ...(smartObjectData ? { smartObjectData } : {}),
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

export interface PSDExportOptions {
  /** Resolution in pixels per inch (default 300). */
  dpi?: number;
  /** Color profile name written to XMP metadata. */
  colorProfile?: 'sRGB' | CmykPrintProfileId;
  /** Output color mode (default "rgb"). */
  colorMode?: 'rgb' | 'cmyk';
  /** Vertical text handling (default "rasterize" when options are supplied). */
  verticalTextMode?: 'rasterize' | 'editable';
  /** Print profile used when colorMode is "cmyk". */
  profile?: CmykPrintProfileId;
}

export interface PSDExportReport {
  width: number;
  height: number;
  dpi: number;
  colorProfile: string;
  colorMode: 'rgb' | 'cmyk';
  verticalTextRasterizedCount: number;
  verticalTextEditableCount: number;
  /** Adjustment layers written as PSD adjustments. */
  adjustmentLayerCount: number;
  /** Layer masks baked into exported pixel alpha. */
  maskCount: number;
  /** Smart Object layers written as placed layers. */
  smartObjectCount: number;
  warnings: string[];
}

export interface PSDExportResult {
  buffer: ArrayBuffer;
  report: PSDExportReport;
}

function isCmykProfileId(value: unknown): value is CmykPrintProfileId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CMYK_PRINT_PROFILES, value);
}

function resolveDpi(input: number | undefined, warnings: string[]): number {
  if (input === undefined) return 300;
  // PSD encodes resolution as a signed 16.16 fixed-point value.
  const fixed = Number.isFinite(input) ? Math.trunc(input * 65536) : 0;
  if (fixed > 0 && fixed <= 0x7fffffff) return fixed / 65536;
  warnings.push(`無効な解像度 (${String(input)}) のため既定の 300 DPI を使用しました。`);
  return 300;
}

function buildXmpMetadata(iccProfile: string, label?: string): string {
  const labelAttr = label && label !== iccProfile
    ? ` photoshop:ICCProfileLabel="${label}"`
    : '';
  return '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description rdf:about="" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" ' +
    `photoshop:ICCProfile="${iccProfile}"${labelAttr}/></rdf:RDF></x:xmpmeta>`;
}

function pushUint16BE(target: number[], value: number): void {
  target.push((value >>> 8) & 0xff, value & 0xff);
}

function pushUint32BE(target: number[], value: number): void {
  target.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function appendImageResource(resources: number[], id: number, data: Uint8Array): void {
  resources.push(0x38, 0x42, 0x49, 0x4d); // 8BIM
  pushUint16BE(resources, id);
  resources.push(0, 0); // empty Pascal name padded to even
  pushUint32BE(resources, data.length);
  for (const byte of data) resources.push(byte);
  if (data.length % 2 === 1) resources.push(0);
}

function encodeCmykPressPSD(
  width: number,
  height: number,
  dpi: number,
  profile: (typeof CMYK_PRINT_PROFILES)[CmykPrintProfileId],
  cmykBytes: Uint8Array,
): ArrayBuffer {
  const resolutionData = new Uint8Array(16);
  const resolutionView = new DataView(resolutionData.buffer);
  const fixedDpi = Math.trunc(dpi * 65536);
  resolutionView.setInt32(0, fixedDpi, false);
  resolutionView.setUint16(4, 1, false); // PPI
  resolutionView.setUint16(6, 1, false); // Inches
  resolutionView.setInt32(8, fixedDpi, false);
  resolutionView.setUint16(12, 1, false); // PPI
  resolutionView.setUint16(14, 1, false); // Inches

  const resources: number[] = [];
  appendImageResource(resources, 0x03ed, resolutionData);
  const xmp = new TextEncoder().encode(buildXmpMetadata(profile.id, profile.label));
  appendImageResource(resources, 0x0424, xmp);
  const resourcesBytes = Uint8Array.from(resources);

  const pixelCount = width * height;
  const totalLength = 26 + 4 + 4 + resourcesBytes.length + 4 + 2 + pixelCount * 4;
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  let offset = 0;

  out.set([0x38, 0x42, 0x50, 0x53], offset); // 8BPS
  offset += 4;
  view.setUint16(offset, 1, false); // version
  offset += 2;
  offset += 6; // reserved, already zero
  view.setUint16(offset, 4, false); // 4 channels
  offset += 2;
  view.setUint32(offset, height, false);
  offset += 4;
  view.setUint32(offset, width, false);
  offset += 4;
  view.setUint16(offset, 8, false); // 8-bit depth
  offset += 2;
  view.setUint16(offset, 4, false); // ColorMode.CMYK
  offset += 2;

  // Color mode data: empty.
  view.setUint32(offset, 0, false);
  offset += 4;

  // Image resources: ResolutionInfo + XMP ICCProfile metadata.
  view.setUint32(offset, resourcesBytes.length, false);
  offset += 4;
  out.set(resourcesBytes, offset);
  offset += resourcesBytes.length;

  // Layer and mask info: empty (4 zero bytes total section length).
  view.setUint32(offset, 0, false);
  offset += 4;

  // Image data: Raw compression, 4 planar channels, inverted CMYK convention.
  view.setUint16(offset, 0, false);
  offset += 2;
  for (let channel = 0; channel < 4; channel += 1) {
    const channelOffset = offset + channel * pixelCount;
    for (let p = 0; p < pixelCount; p += 1) {
      out[channelOffset + p] = 255 - cmykBytes[p * 4 + channel];
    }
  }

  return out.buffer;
}

/**
 * Export a document as a flattened native CMYK press PSD (ColorMode=4, 4 planar
 * inverted DeviceCMYK channels, Raw image data, ResolutionInfo + XMP profile).
 */
export function exportCmykPressPSD(
  doc: PaintDocument,
  opts: { dpi?: number; profile?: CmykPrintProfileId } = {},
): PSDExportResult {
  const { width, height } = doc;
  if (!Number.isInteger(width) || width < 1 || width > 30000 ||
      !Number.isInteger(height) || height < 1 || height > 30000) {
    throw new RangeError('PSD v1 width and height must be integers between 1 and 30000.');
  }

  const warnings: string[] = [];
  const dpi = resolveDpi(opts.dpi, warnings);
  let profileId: CmykPrintProfileId = 'JapanColor2001Coated';
  if (opts.profile !== undefined) {
    if (isCmykProfileId(opts.profile)) profileId = opts.profile;
    else warnings.push(`未対応の印刷プロファイル (${String(opts.profile)}) のため JapanColor2001Coated を使用しました。`);
  }
  const profile = CMYK_PRINT_PROFILES[profileId];
  const flattened = composite(doc).data;
  const cmykBytes = rgbaToDeviceCmykBytes(flattened, { gcr: profile.gcr, maxTac: profile.maxTac });
  return {
    buffer: encodeCmykPressPSD(width, height, dpi, profile, cmykBytes),
    report: {
      width,
      height,
      dpi,
      colorProfile: profile.id,
      colorMode: 'cmyk',
      verticalTextRasterizedCount: 0,
      verticalTextEditableCount: 0,
      adjustmentLayerCount: 0,
      maskCount: 0,
      smartObjectCount: 0,
      warnings,
    },
  };
}

function exportPlacedTransform(
  transform: readonly number[] | undefined,
  width: number,
  height: number,
): number[] {
  const values = transform
    ? Array.from(transform, (value) => finiteNumber(value) ?? 0)
    : [0, 0, width, 0, width, height, 0, height];
  while (values.length < 8) values.push(0);
  return values;
}

function buildPsd(doc: PaintDocument, opts?: PSDExportOptions): PSDExportResult {
  if (opts?.colorMode === 'cmyk') {
    const profile = opts.profile ?? (opts.colorProfile === 'sRGB' ? undefined : opts.colorProfile);
    return exportCmykPressPSD(doc, {
      ...(opts.dpi !== undefined ? { dpi: opts.dpi } : {}),
      ...(profile !== undefined ? { profile } : {}),
    });
  }

  const { width, height, layers } = doc;
  const warnings: string[] = [];
  let verticalTextRasterizedCount = 0;
  let verticalTextEditableCount = 0;
  let adjustmentLayerCount = 0;
  let maskCount = 0;
  let smartObjectCount = 0;
  const linkedFiles = new Map<string, LinkedFile>();
  const verticalMode = opts?.verticalTextMode === 'editable'
    ? 'editable'
    : opts
      ? 'rasterize'
      : 'editable';

  // Build ag-psd Layer objects in top-first order (reverse of our bottom-first).
  const children: AgLayer[] = [...layers].reverse().map((layer) => {
    const agBlendMode = OUR_TO_AG[layer.blendMode] ?? 'normal';
    const text = layer.textData;
    const vertical = text?.vertical === true;
    const rasterize = vertical && verticalMode === 'rasterize';
    const pixels = layer.pixels ?? (rasterize ? rasterizeTextLayer(text, width, height) : undefined);
    if (rasterize) {
      verticalTextRasterizedCount += 1;
      warnings.push(`縦書きテキストレイヤー「${layer.name}」は外観を保持するためラスタライズしました。`);
    } else if (vertical && verticalMode === 'editable') {
      verticalTextEditableCount += 1;
    }
    if (layer.mask && pixels) maskCount += 1;
    else if (opts && layer.mask) warnings.push(`レイヤー「${layer.name}」のマスクは書き出せませんでした。`);

    const exportedAdj = layer.kind === 'adjustment' && layer.adjustment
      ? exportPsdAdjustment(layer.adjustment)
      : undefined;
    if (exportedAdj) adjustmentLayerCount += 1;
    else if (opts && layer.kind === 'adjustment') {
      warnings.push(`調整レイヤー「${layer.name}」の設定は書き出せませんでした。`);
    }

    let placedLayer: PlacedLayer | undefined;
    const smartObject = layer.smartObjectData;
    if (smartObject) {
      smartObjectCount += 1;
      const linkedFile: LinkedFile = linkedFiles.get(smartObject.id) ?? {
        id: smartObject.id,
        name: smartObject.fileName ?? '',
      };
      if (!linkedFile.name && smartObject.fileName !== undefined) linkedFile.name = smartObject.fileName;
      if (!linkedFile.type && smartObject.fileType !== undefined) linkedFile.type = smartObject.fileType;
      if (!linkedFile.data?.byteLength && smartObject.fileData?.byteLength) {
        linkedFile.data = new Uint8Array(smartObject.fileData);
      }
      linkedFiles.set(smartObject.id, linkedFile);
      const smartWidth = positiveNumber(smartObject.width) ?? width;
      const smartHeight = positiveNumber(smartObject.height) ?? height;
      placedLayer = {
        id: smartObject.id,
        type: smartObject.type,
        transform: exportPlacedTransform(smartObject.transform, smartWidth, smartHeight),
        width: smartWidth,
        height: smartHeight,
        ...(smartObject.placedId !== undefined ? { placed: smartObject.placedId } : {}),
      };
    }

    return {
      name: layer.name,
      imageData: pixels && { data: pixelsWithMaskBakedIntoAlpha(pixels, layer.mask, width, height), width, height },
      ...(exportedAdj ? { adjustment: exportedAdj } : {}),
      ...(text && !rasterize ? { text: exportPsdText(text, height) } : {}),
      ...(placedLayer ? { placedLayer } : {}),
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
    ...(linkedFiles.size > 0 ? { linkedFiles: [...linkedFiles.values()] } : {}),
  };

  let dpi = 300;
  let colorProfile: string = 'sRGB';
  if (opts) {
    dpi = resolveDpi(opts.dpi, warnings);
    if (opts.colorProfile !== undefined) {
      if (opts.colorProfile === 'sRGB' || isCmykProfileId(opts.colorProfile)) {
        colorProfile = opts.colorProfile;
      } else {
        warnings.push(`未対応のカラープロファイル (${String(opts.colorProfile)}) のため sRGB を使用しました。`);
      }
    }
    psd.imageResources = {
      resolutionInfo: {
        horizontalResolution: dpi,
        horizontalResolutionUnit: 'PPI',
        widthUnit: 'Inches',
        verticalResolution: dpi,
        verticalResolutionUnit: 'PPI',
        heightUnit: 'Inches',
      },
      xmpMetadata: buildXmpMetadata(colorProfile),
    };
  }

  return {
    buffer: writePsd(psd, { generateThumbnail: false }),
    report: {
      width,
      height,
      dpi,
      colorProfile,
      colorMode: 'rgb',
      verticalTextRasterizedCount,
      verticalTextEditableCount,
      adjustmentLayerCount,
      maskCount,
      smartObjectCount,
      warnings,
    },
  };
}

/**
 * Serialise a PaintDocument to a PSD ArrayBuffer.
 *
 * Layer ordering: our doc.layers[0] is the BOTTOM layer.
 * ag-psd children[0] is the TOP layer.  So we reverse on export.
 */
export function exportPSD(doc: PaintDocument): ArrayBuffer {
  return buildPsd(doc).buffer;
}

/** Serialise a PaintDocument with resolution/profile metadata and a diagnostics report. */
export function exportPSDWithReport(
  doc: PaintDocument,
  opts: PSDExportOptions = {},
): PSDExportResult {
  return buildPsd(doc, opts);
}

export const exportDocumentAsCmykPSD = exportCmykPressPSD;

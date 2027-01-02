// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { act, createElement, Fragment, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { analyzeCmykTac, CMYK_PRINT_PROFILES, softProofRgbaBuffer, type CmykPrintProfileId } from '../../src/color/cmyk';
import { softProofWithIccBuffer, type IccRenderingIntent } from '../../src/color/icc-profile';
import { TimelapseRecorder } from '../../src/domain/workflow/timelapse';
import { composite } from '../../src/core/compositor';
import * as compositor from '../../src/core/compositor';
import * as gpuCompositor from '../../src/core/gpu-compositor';
import { activeLayer, createAdjustmentLayer, createDocument, createRasterLayer } from '../../src/core/document';
import { createPaintBook, deserializePaintBook, serializePaintBook } from '../../src/io/book';
import { downloadBlob, pickFile } from '../../src/io/files';
import { deserializeHitbook, openAnyProject, readZip64, serializeHitbook, writeZip64 } from '../../src/io/hitbook';
import { createMemoryAtomicStorage, loadHitbookAtomic, saveHitbookAtomic } from '../../src/io/opfs-storage';
import { exportStreamingPdf, type PdfPageSource } from '../../src/io/pdf';
import { deserializeProject, serializeProject } from '../../src/io/project';
import { exportCmykPressPSD, exportPSDWithReport } from '../../src/io/psd';
import { encodePngRgba } from '../../src/io/timelapse-export';
import { useStore, type AppState } from '../../src/state/store';
import type { PaintBook, PaintDocument, Layer, RGBA } from '../../src/types';
import { Canvas } from '../../src/ui/Canvas';
import { FileMenus } from '../../src/ui/FileMenus';
import { commitDocumentSave, documentSaveSnapshot, isDocumentDirty, markDocumentSaved, subscribeDocumentSaved } from '../../src/ui/document-dirty';
import { getCurrentFilePath, setCurrentFile, clearCurrentFile } from '../../src/ui/desktop-session';
import * as desktopSession from '../../src/ui/desktop-session';
import { startTimelapseCapture } from '../../src/ui/timelapse-capture';
import { getActiveTabId, openNewTab, resetWorkspaceTabsForTest, switchToTab } from '../../src/ui/workspace-tabs';
import { StatusBar } from '../../src/ui/StatusBar';
import { bindToolShortcuts, DEFAULT_TOOL_SHORTCUTS } from '../../src/ui/input/shortcut-service';
import { isModalOpen } from '../../src/ui/menu-popover';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';
import type { ZeroReadbackViewportPresenter } from '../../src/platform/browser/viewport-presenter';

vi.mock('../../src/io/files', async (original) => ({
  ...await original<typeof import('../../src/io/files')>(),
  downloadBlob: vi.fn(),
  pickFile: vi.fn(),
}));

vi.mock('../../src/io/pdf', async (original) => {
  const pdf = await original<typeof import('../../src/io/pdf')>();
  return { ...pdf, exportStreamingPdf: vi.fn(pdf.exportStreamingPdf) };
});

const browser = vi.hoisted(() => ({ presenter: null as ZeroReadbackViewportPresenter | null }));
vi.mock('../../src/ui/canvas-overlays', async (original) => ({
  ...await original<typeof import('../../src/ui/canvas-overlays')>(),
  createBrowserZeroReadbackPresenter: () => browser.presenter,
}));

// Public S6 shapes also let this file type-check against the pre-milestone base.
interface SoftProofSettings {
  readonly profileId: CmykPrintProfileId;
  readonly intent: IccRenderingIntent;
  readonly simulatePaperWhite: boolean;
  readonly simulateBlackPoint: boolean;
  readonly gamutThreshold: number;
  readonly warningColor: Readonly<RGBA>;
}
interface SoftProofFlags {
  readonly enabled: boolean;
  readonly gamutWarning: boolean;
  readonly tacWarning: boolean;
}
interface SoftProofSummary {
  readonly outOfGamutPixels: number;
  readonly tacExceedingPixels: number;
  readonly totalOpaquePixels: number;
  readonly maxObservedTac: number;
  readonly outOfGamutRatio: number;
}
type SoftProofTarget = 'builtin' | 'icc-rgb' | 'icc-cmyk' | 'builtin-fallback';
interface SoftProofFrameKey {
  readonly pageSession: number;
  readonly docId: string;
  readonly frameId: string | undefined;
  readonly rev: number;
  readonly previewRev: number;
  readonly proofRevision: number;
}
type SoftProofPreview =
  | { readonly kind: 'off' }
  | { readonly kind: 'pending' | 'unavailable'; readonly key: SoftProofFrameKey }
  | { readonly kind: 'ready'; readonly key: SoftProofFrameKey; readonly target: SoftProofTarget; readonly summary: SoftProofSummary };
interface SoftProofIccProfile {
  readonly name: string;
  readonly colorSpace: 'CMYK' | 'RGB';
}
interface SoftProofSlice {
  softProof: SoftProofSettings & SoftProofFlags & {
    readonly customIcc: SoftProofIccProfile | null;
    readonly customIccName: string | null;
    readonly revision: number;
  };
  softProofPreview: SoftProofPreview;
  setSoftProofSettings(patch: Partial<SoftProofSettings>): void;
  setSoftProofFlags(patch: Partial<SoftProofFlags>): void;
  toggleSoftProof(): void;
  setSoftProofCustomIcc(profile: SoftProofIccProfile | null): void;
  publishSoftProofPreview(preview: SoftProofPreview): void;
}
interface SoftProofFrame {
  readonly displayRgba: Uint8ClampedArray;
  readonly warningMask: Uint8Array;
  readonly summary: SoftProofSummary;
}
interface SoftProofTransform {
  readonly profileId: CmykPrintProfileId;
  readonly intent: IccRenderingIntent;
  readonly target: SoftProofTarget;
}
type ProofDocument = PaintDocument & { softProofSettings?: SoftProofSettings };
const storedPreset = (doc: ProofDocument) => doc.softProofSettings;

// Keep absent milestone modules out of collection so each case reports its own failure.
function loadContract<T>(path: string): Promise<T> {
  return import(/* @vite-ignore */ path);
}
const settingsApi = () => loadContract<{
  DEFAULT_SOFT_PROOF_SETTINGS: Readonly<SoftProofSettings>;
  normalizeSoftProofSettings(value: unknown): SoftProofSettings;
}>('../../src/color/soft-proof-settings');
const proofApi = () => loadContract<{
  createSoftProofTransform(settings: SoftProofSettings, customIcc?: SoftProofIccProfile | null): SoftProofTransform;
  renderSoftProofRgba(source: Uint8ClampedArray, transform: SoftProofTransform, flags: SoftProofFlags): SoftProofFrame;
}>('../../src/color/soft-proof');
const iccApi = () => loadContract<{
  MAX_SOFT_PROOF_ICC_BYTES: number;
  importSoftProofIcc(bytes: Uint8Array, fileName?: string):
    | { readonly ok: true; readonly profile: SoftProofIccProfile }
    | { readonly ok: false; readonly reason: 'too-large' | 'invalid-profile' | 'unsupported-color-space' };
}>('../../src/color/soft-proof-icc');
const state = () => useStore.getState() as AppState & SoftProofSlice;

const p = (r: number, g: number, b: number, a = 255) => [r, g, b, a];
const rgba = (r: number, g: number, b: number, a = 255): RGBA => ({ r, g, b, a });
const packed = (...pixels: number[][]) => new Uint8ClampedArray(pixels.flat());
const white = p(255, 255, 255);
const black = p(0, 0, 0);
const cyan = p(0, 255, 255);
const magenta = p(255, 0, 255);
const clear = p(0, 0, 0, 0);
const defaultSettings = {
  profileId: 'JapanColor2001Coated', intent: 'relative-colorimetric',
  simulatePaperWhite: false, simulateBlackPoint: false, gamutThreshold: 12,
  warningColor: rgba(255, 0, 255, 192),
} as const satisfies SoftProofSettings;
const off = { enabled: false, gamutWarning: false, tacWarning: false } satisfies SoftProofFlags;
const proofOn = { ...off, enabled: true };
const allOn = { enabled: true, gamutWarning: true, tacWarning: true };
const intents = ['perceptual', 'relative-colorimetric', 'saturation', 'absolute-colorimetric'] as const;
const profiles = {
  JapanColor2001Coated: { label: 'Japan Color 2001 Coated', gcr: 0.75, maxTac: 3, paper: [248, 245, 236], black: [12, 11, 10] },
  JapanColor2002Newspaper: { label: 'Japan Color 2002 Newspaper', gcr: 0.85, maxTac: 2.6, paper: [233, 226, 208], black: [28, 26, 23] },
  SWOPv2: { label: 'SWOP v2', gcr: 0.75, maxTac: 3, paper: [246, 243, 233], black: [14, 13, 12] },
  FOGRA39: { label: 'FOGRA39', gcr: 0.75, maxTac: 3.2, paper: [250, 247, 239], black: [10, 9, 8] },
} as const;
const profileIds = Object.keys(profiles) as (keyof typeof profiles)[];
const settings = (patch: Partial<SoftProofSettings> = {}): SoftProofSettings => ({ ...defaultSettings, ...patch });
const B = packed(p(0, 0, 255), p(10, 10, 10), p(2, 2, 2), p(0, 0, 255, 128), p(200, 7, 99, 0), white);
const bSettings = settings({ profileId: 'JapanColor2002Newspaper', gamutThreshold: 20 });
const bDisplay = [p(0, 5, 235), p(19, 19, 19), p(17, 17, 17), p(127, 130, 245), white, white];
const bMask = Uint8Array.of(1, 2, 3, 0, 0, 0);
const summary = (outOfGamutPixels: number, tacExceedingPixels: number, totalOpaquePixels: number, maxObservedTac: number): SoftProofSummary => ({
  outOfGamutPixels, tacExceedingPixels, totalOpaquePixels, maxObservedTac,
  outOfGamutRatio: totalOpaquePixels ? outOfGamutPixels / totalOpaquePixels : 0,
});
const bSummary = summary(2, 2, 5, 3.6931455986649984);
const E = packed(p(2, 2, 2), p(255, 0, 0), clear, white);
const eFirst = {
  JapanColor2001Coated: [191, 192, 192, 190], JapanColor2002Newspaper: [149, 149, 149, 215],
  SWOPv2: [191, 192, 192, 190], FOGRA39: [208, 209, 209, 190], legacy: [140, 141, 141, 190],
};
const deviceE = (id: keyof typeof eFirst) => Uint8Array.of(...eFirst[id], 0, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const byte = (x: number) => Number.isFinite(x) ? Math.round(Math.max(0, Math.min(255, x))) : 0;
const unit = (x: number) => Math.max(0, Math.min(1, x));

function builtinReference(source: Uint8ClampedArray, preset: SoftProofSettings, flags: SoftProofFlags) {
  const { gcr, maxTac, paper, black: blackPoint } = profiles[preset.profileId];
  const hi = preset.simulatePaperWhite || preset.intent === 'absolute-colorimetric' ? paper : white;
  const lo = preset.simulateBlackPoint ? blackPoint : black;
  const factor = preset.intent === 'perceptual' ? 0.92 : preset.intent === 'saturation' ? 1.08 : 1;
  const tint = preset.warningColor.a / 255;
  const displayRgba = new Uint8ClampedArray(source.length);
  const warningMask = new Uint8Array(source.length / 4);
  let gamut = 0;
  let excess = 0;
  let count = 0;
  let max = 0;
  for (let i = 0; i < source.length; i += 4) {
    const alpha = source[i + 3] / 255;
    if (!alpha) {
      displayRgba[i] = flags.enabled ? hi[0] : 255;
      displayRgba[i + 1] = flags.enabled ? hi[1] : 255;
      displayRgba[i + 2] = flags.enabled ? hi[2] : 255;
      displayRgba[i + 3] = 255;
      continue;
    }
    const matte = 255 * (1 - alpha);
    const r = source[i] * alpha + matte;
    const g = source[i + 1] * alpha + matte;
    const b = source[i + 2] * alpha + matte;
    const u = 1 - r / 255;
    const v = 1 - g / 255;
    const w = 1 - b / 255;
    const least = Math.min(u, v, w);
    const pureBlack = least >= 1 - 1e-6;
    const k = pureBlack ? 1 : least * gcr;
    const divisor = Math.max(1e-6, 1 - k);
    const c = pureBlack ? 0 : unit((u - k) / divisor);
    const m = pureBlack ? 0 : unit((v - k) / divisor);
    const y = pureBlack ? 0 : unit((w - k) / divisor);
    const tac = c + m + y + k;
    const scale = tac > maxTac ? (maxTac - k) / (c + m + y) : 1;
    let red = byte((1 - Math.min(1, c * scale * 0.96 + m * scale * 0.04)) * (1 - k) * 255);
    let green = byte((1 - Math.min(1, m * scale * 0.94 + c * scale * 0.04 + y * scale * 0.02)) * (1 - k) * 255);
    let blue = byte((1 - Math.min(1, y * scale * 0.92 + m * scale * 0.08)) * (1 - k) * 255);
    if (factor !== 1) {
      const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      red = byte(luminance + factor * (red - luminance));
      green = byte(luminance + factor * (green - luminance));
      blue = byte(luminance + factor * (blue - luminance));
    }
    const out = Math.sqrt((r - red) ** 2 + (g - green) ** 2 + (b - blue) ** 2) > preset.gamutThreshold;
    const over = tac > maxTac + 1e-9;
    warningMask[i / 4] = Number(out) + 2 * Number(over);
    gamut += Number(out);
    excess += Number(over);
    count++;
    max = Math.max(max, tac);
    let dr = flags.enabled ? byte(lo[0] + red * (hi[0] - lo[0]) / 255) : byte(r);
    let dg = flags.enabled ? byte(lo[1] + green * (hi[1] - lo[1]) / 255) : byte(g);
    let db = flags.enabled ? byte(lo[2] + blue * (hi[2] - lo[2]) / 255) : byte(b);
    if ((out && flags.gamutWarning) || (over && flags.tacWarning)) {
      dr = byte(dr + (preset.warningColor.r - dr) * tint);
      dg = byte(dg + (preset.warningColor.g - dg) * tint);
      db = byte(db + (preset.warningColor.b - db) * tint);
    }
    displayRgba[i] = dr;
    displayRgba[i + 1] = dg;
    displayRgba[i + 2] = db;
    displayRgba[i + 3] = 255;
  }
  return { displayRgba, warningMask, summary: summary(gamut, excess, count, max) };
}

function expectSummary(actual: SoftProofSummary, expected: SoftProofSummary) {
  expect({ ...actual, maxObservedTac: 0 }).toEqual({ ...expected, maxObservedTac: 0 });
  expect(Math.abs(actual.maxObservedTac - expected.maxObservedTac)).toBeLessThanOrEqual(1e-9);
}

function expectBytes(actual: Uint8Array | Uint8ClampedArray, expected: Uint8Array | Uint8ClampedArray, tolerance = 0, stride = 1) {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < actual.length; i += stride) {
    const channels = stride === 1 ? 1 : 4;
    for (let c = 0; c < channels; c++) {
      const delta = Math.abs(actual[i + c] - expected[i + c]);
      if (!(delta <= (c === 3 || (i + c) % 4 === 3 ? 0 : tolerance))) {
        expect(actual[i + c], `byte ${i + c}, tolerance ${tolerance}`).toBe(expected[i + c]);
      }
    }
  }
}

function compareFrame(actual: SoftProofFrame, expected: SoftProofFrame, tolerance = 0) {
  expectBytes(actual.displayRgba, expected.displayRgba, tolerance);
  expectBytes(actual.warningMask, expected.warningMask);
  expectSummary(actual.summary, expected.summary);
}

function page(id: string, width: number, height: number, pixels: Uint8ClampedArray, preset?: SoftProofSettings, dpi = 300): ProofDocument {
  const document = createDocument(width, height, id, dpi);
  const layer = { ...createRasterLayer(width, height, 'Ink'), id: `${id}-ink` };
  layer.pixels!.set(pixels);
  return { ...document, id, layers: [layer], activeLayerId: layer.id, ...(preset && { softProofSettings: preset }) };
}

function repeated(pixel: ArrayLike<number>, count: number) {
  const data = new Uint8ClampedArray(pixel.length * count);
  for (let i = 0; i < count; i++) data.set(pixel, i * pixel.length);
  return data;
}

function book(pages: PaintDocument[], active = 0): PaintBook {
  return { ...createPaintBook(pages[0]), id: `${pages[0].id}-book`, pages, activePageId: pages[active].id };
}

type Tag = readonly [string, Uint8Array];
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const sig = (bytes: Uint8Array, offset: number, text: string) => bytes.set(encoder.encode(text), offset);

function icc(space = 'RGB ', pcs = 'XYZ ', major = 4, tags: readonly Tag[] = [], deviceClass = 'mntr') {
  const offsets: number[] = [];
  let length = 132 + tags.length * 12;
  for (const [, payload] of tags) {
    offsets.push(length);
    length += Math.ceil(payload.length / 4) * 4;
  }
  const bytes = new Uint8Array(length);
  const header = view(bytes);
  header.setUint32(0, length);
  bytes[8] = major;
  sig(bytes, 12, deviceClass);
  sig(bytes, 16, space);
  sig(bytes, 20, pcs);
  sig(bytes, 36, 'acsp');
  header.setUint32(64, 1);
  [0.96422, 1, 0.82521].forEach((component, i) => header.setInt32(68 + 4 * i, Math.round(component * 65536)));
  header.setUint32(128, tags.length);
  tags.forEach(([name, payload], i) => {
    const at = 132 + 12 * i;
    sig(bytes, at, name);
    header.setUint32(at + 4, offsets[i]);
    header.setUint32(at + 8, payload.length);
    bytes.set(payload, offsets[i]);
  });
  return bytes;
}

function description(text: string, unicode = false): Tag {
  const bytes = new Uint8Array(unicode ? 28 + 2 * text.length : 13 + text.length);
  const data = view(bytes);
  sig(bytes, 0, unicode ? 'mluc' : 'desc');
  if (unicode) {
    data.setUint32(8, 1);
    data.setUint32(12, 12);
    sig(bytes, 16, 'jaJP');
    data.setUint32(20, 2 * text.length);
    data.setUint32(24, 28);
    for (let i = 0; i < text.length; i++) data.setUint16(28 + 2 * i, text.charCodeAt(i));
  } else {
    data.setUint32(8, text.length + 1);
    sig(bytes, 12, text);
  }
  return ['desc', bytes];
}

function xyz(x: number, y: number, z: number) {
  const bytes = new Uint8Array(20);
  sig(bytes, 0, 'XYZ ');
  [x, y, z].forEach((n, i) => view(bytes).setInt32(8 + 4 * i, Math.round(n * 65536)));
  return bytes;
}

function curve(count = 0, gamma = 0) {
  const bytes = new Uint8Array(count === 1 ? 14 : 12);
  sig(bytes, 0, 'curv');
  view(bytes).setUint32(8, count);
  if (count === 1) view(bytes).setUint16(12, gamma);
  return bytes;
}

function rgbTags(red = 0.25): Tag[] {
  return [['rXYZ', xyz(red, 0, 0)], ['gXYZ', xyz(0, 1, 0)], ['bXYZ', xyz(0, 0, 1)],
    ['rTRC', curve()], ['gTRC', curve()], ['bTRC', curve()]];
}

function lut8(inputs: number, outputs: number, node: (i: number) => number[]) {
  const nodes = 2 ** inputs;
  const bytes = new Uint8Array(48 + 256 * (inputs + outputs) + nodes * outputs);
  sig(bytes, 0, 'mft1');
  bytes.set([inputs, outputs, 2], 8);
  for (const offset of [12, 28, 44]) view(bytes).setInt32(offset, 65536);
  const ramp = Uint8Array.from({ length: 256 }, (_, i) => i);
  const clut = 48 + 256 * inputs;
  for (let c = 0; c < inputs; c++) bytes.set(ramp, 48 + 256 * c);
  for (let i = 0; i < nodes; i++) bytes.set(node(i), clut + i * outputs);
  for (let c = 0; c < outputs; c++) bytes.set(ramp, clut + nodes * outputs + 256 * c);
  return bytes;
}

function cmykTags(): Tag[] {
  return [['A2B1', lut8(4, 3, (i) => [i < 8 ? 255 : 0, 128, 128])],
    ['B2A1', lut8(3, 4, () => [255, 255, 255, 255])],
    ['B2A0', lut8(3, 4, () => [255, 255, 255, 51])]];
}

const cmykIcc = (tags = cmykTags()) => icc('CMYK', 'Lab ', 2, tags, 'prtr');

async function iccHandle(bytes: Uint8Array = icc(), name?: string) {
  const { importSoftProofIcc } = await iccApi();
  const result = importSoftProofIcc(bytes, name);
  if (!result.ok) throw new Error(`Valid test ICC was rejected: ${result.reason}`);
  return result.profile;
}

it('M3-3-01 defaults and frame ownership are stable', async () => {
  const { DEFAULT_SOFT_PROOF_SETTINGS, normalizeSoftProofSettings } = await settingsApi();
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  expect(DEFAULT_SOFT_PROOF_SETTINGS).toEqual(defaultSettings);
  expect(Object.isFrozen(DEFAULT_SOFT_PROOF_SETTINGS)).toBe(true);
  expect(Object.isFrozen(DEFAULT_SOFT_PROOF_SETTINGS.warningColor)).toBe(true);
  expect(state().softProof).toEqual({ ...defaultSettings, ...off, revision: 0, customIcc: null, customIccName: null });
  expect(state().softProofPreview).toEqual({ kind: 'off' });

  expect(normalizeSoftProofSettings({
    profileId: 'FOGRA39', intent: 'unknown', simulatePaperWhite: true, simulateBlackPoint: 1,
    gamutThreshold: 442.1, warningColor: { r: 1, g: 2, b: 3, a: 256 }, unexpected: true,
  })).toEqual(settings({ profileId: 'FOGRA39', simulatePaperWhite: true }));
  const getter = vi.fn(() => { throw new Error('accessor was evaluated'); });
  const accessors = Object.defineProperties({}, {
    profileId: { get: getter }, gamutThreshold: { get: getter },
    warningColor: { value: Object.defineProperty({ g: 0, b: 0, a: 255 }, 'r', { get: getter }) },
  });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [[], null, undefined, false, 'FOGRA39', accessors, revoked.proxy, Object.create(settings({
    profileId: 'SWOPv2', simulateBlackPoint: true,
  }))]) expect(normalizeSoftProofSettings(value)).toEqual(defaultSettings);
  expect(getter).not.toHaveBeenCalled();
  for (const invalid of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    expect(normalizeSoftProofSettings({ profileId: invalid, intent: invalid })).toEqual(defaultSettings);
  }
  for (const invalid of [NaN, Infinity, -Infinity, '12', Object(33), -1, 443]) {
    expect(normalizeSoftProofSettings({ gamutThreshold: invalid, simulateBlackPoint: Object(true) })).toEqual(defaultSettings);
  }
  for (const invalid of [{ r: 1, g: 2, b: 3 }, rgba(0, -1, 2, 3), rgba(1.5, 2, 3, 4), rgba(1, 2, 3, 500)]) {
    expect(normalizeSoftProofSettings({ warningColor: invalid })).toEqual(defaultSettings);
  }
  expect(normalizeSoftProofSettings({ gamutThreshold: -0 }).gamutThreshold).toBe(0);
  expect(normalizeSoftProofSettings({ gamutThreshold: 442 }).gamutThreshold).toBe(442);
  const input = { ...defaultSettings, warningColor: rgba(255, 0, 255, 192) };
  const normalized = normalizeSoftProofSettings(input);
  expect(normalized).not.toBe(input);
  expect(normalized.warningColor).not.toBe(input.warningColor);
  const missing = normalizeSoftProofSettings(null);
  expect(missing).not.toBe(DEFAULT_SOFT_PROOF_SETTINGS);
  expect(missing.warningColor).not.toBe(DEFAULT_SOFT_PROOF_SETTINGS.warningColor);
  expect(Object.keys(normalized)).toEqual(Object.keys(defaultSettings));
  expect(Object.keys(normalized.warningColor)).toEqual(['r', 'g', 'b', 'a']);

  const transform = createSoftProofTransform(input, null);
  expect(transform).toEqual({ profileId: input.profileId, intent: input.intent, target: 'builtin' });
  expect(Object.isFrozen(transform)).toBe(true);
  const untrusted = createSoftProofTransform({ ...input, intent: 'toString' } as unknown as SoftProofSettings, { name: 'fake', colorSpace: 'RGB' });
  expect(untrusted).toEqual({ profileId: input.profileId, intent: input.intent, target: 'builtin-fallback' });
  Object.assign(input, { profileId: 'FOGRA39', gamutThreshold: 442 });
  Object.assign(input.warningColor, { g: 255, a: 0 });
  const surrounded = packed(p(99, 99, 99, 99), cyan, p(77, 77, 77, 77));
  const before = surrounded.slice();
  const source = surrounded.subarray(4, 8);
  const first = renderSoftProofRgba(source, transform, proofOn);
  expect(first.displayRgba).toEqual(packed(p(10, 245, 255)));
  expect(first.warningMask).toEqual(Uint8Array.of(1));
  expect(surrounded).toEqual(before);
  first.displayRgba.fill(33);
  first.warningMask.fill(7);
  const second = renderSoftProofRgba(source, transform, proofOn);
  expect(second.displayRgba.buffer).not.toBe(first.displayRgba.buffer);
  expect(second.warningMask.buffer).not.toBe(first.warningMask.buffer);
  expect(second.displayRgba).toEqual(packed(p(10, 245, 255)));
  expect(second.warningMask).toEqual(Uint8Array.of(1));
  expect(renderSoftProofRgba(source, transform, allOn).displayRgba).toEqual(packed(p(194, 61, 255)));
  const malformedFlags = { enabled: 1, gamutWarning: 'true', tacWarning: Object(true) } as unknown as SoftProofFlags;
  compareFrame(renderSoftProofRgba(source, transform, malformedFlags), builtinReference(source, defaultSettings, off));
  source.fill(0);
  expect(second.displayRgba).toEqual(packed(p(10, 245, 255)));
  expect(renderSoftProofRgba(new Uint8ClampedArray(), transform, off)).toEqual({
    displayRgba: new Uint8ClampedArray(), warningMask: new Uint8Array(), summary: summary(0, 0, 0, 0),
  });
  const [empty, odd, longOdd] = [0, 1, 5].map((length) => new Uint8ClampedArray(length));
  const allocate = vi.fn();
  const OriginalDisplay = Uint8ClampedArray;
  const OriginalMask = Uint8Array;
  for (const [name, Constructor] of [['Uint8ClampedArray', OriginalDisplay], ['Uint8Array', OriginalMask]] as const) {
    vi.stubGlobal(name, new Proxy(Constructor, {
      construct(target, args) {
        allocate();
        return Reflect.construct(target, args);
      },
    }));
  }
  try {
    for (const invalid of [odd, longOdd]) expect(() => renderSoftProofRgba(invalid, transform, off)).toThrow(RangeError);
    for (const invalid of [empty, odd]) expect(() => renderSoftProofRgba(invalid, { ...transform }, off)).toThrow(TypeError);
    expect(allocate).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('M3-3-02 each builtin matches its specified relative CMYK reference', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  expect(Object.keys(CMYK_PRINT_PROFILES)).toEqual(profileIds);
  const cube = (levels: number[], alphas: number[]) => {
    const input = new Uint8ClampedArray(levels.length ** 3 * alphas.length * 4);
    let index = 0;
    for (const a of alphas) for (const r of levels) for (const g of levels) for (const b of levels) {
      input.set(p(r, g, b, a), index);
      index += 4;
    }
    return input;
  };
  const standard = cube([0, 1, 2, 7, 16, 47, 64, 127, 128, 191, 224, 254, 255], [255, 128]);
  const alphaEdges = cube([0, 2, 127, 255], [1, 254]);
  for (const [i, profileId] of profileIds.entries()) {
    const { label, gcr, maxTac } = profiles[profileId];
    expect(CMYK_PRINT_PROFILES[profileId]).toEqual({ id: profileId, label, gcr, maxTac });
    const preset = settings({ profileId });
    const transform = createSoftProofTransform(preset);
    expect(transform).toEqual({ target: 'builtin', profileId, intent: preset.intent });
    const gray = [16, 17, 16, 12][i];
    expect(renderSoftProofRgba(packed(white, black, p(2, 2, 2), cyan), transform, proofOn).displayRgba)
      .toEqual(packed(white, black, p(gray, gray, gray), p(10, 245, 255)));
    for (const input of [standard, alphaEdges]) {
      compareFrame(renderSoftProofRgba(input, transform, proofOn), builtinReference(input, preset, proofOn), 1);
    }
  }
});

it('M3-3-03 four rendering intents have deterministic outputs', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const input = packed(cyan);
  const expected = [p(25, 241, 250), p(10, 245, 255), p(0, 249, 255), p(10, 235, 236)];
  const results = intents.map((intent, i) => {
    const transform = createSoftProofTransform(settings({ intent }));
    const frame = renderSoftProofRgba(input, transform, proofOn);
    expect(transform.intent).toBe(intent);
    expect(frame.displayRgba).toEqual(packed(expected[i]));
    expect(renderSoftProofRgba(input, transform, proofOn)).toEqual(frame);
    return frame;
  });
  expect(results[3].warningMask).toEqual(results[1].warningMask);
  expect(results[3].summary).toEqual(results[1].summary);
  // Captured from the unchanged API at base 305b751.
  const legacy = packed(p(0, 255, 255, 128), p(200, 7, 99, 0));
  expect(softProofRgbaBuffer(legacy)).toEqual(packed(p(10, 245, 255, 128), clear));
  expect(softProofRgbaBuffer(packed(p(2, 2, 2)), { maxTac: 3 })).toEqual(packed(p(16, 16, 16)));
  expect(softProofWithIccBuffer(legacy, 'display-p3')).toEqual(packed(p(0, 255, 255, 128), clear));
  expect(softProofWithIccBuffer(packed(p(2, 2, 2), p(0, 255, 255, 128)), 'japan-color-2001-coated'))
    .toEqual(packed(p(15, 15, 15), p(10, 245, 255, 128)));
});

it('M3-3-04 paper and black simulation are independent of diagnostics', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const source = packed(white, black, cyan, p(40, 70, 90, 0));
  const combinations = [
    [false, false, [white, black, p(10, 245, 255), white]],
    [true, false, [p(248, 245, 236), black, p(10, 235, 236), p(248, 245, 236)]],
    [false, true, [white, p(12, 11, 10), p(22, 245, 255), white]],
    [true, true, [p(248, 245, 236), p(12, 11, 10), p(21, 236, 236), p(248, 245, 236)]],
  ] as const;
  for (const [simulatePaperWhite, simulateBlackPoint, expected] of combinations) {
    const transform = createSoftProofTransform(settings({ simulatePaperWhite, simulateBlackPoint }));
    const frame = renderSoftProofRgba(source, transform, proofOn);
    expect(frame.displayRgba).toEqual(packed(...expected));
    expect(frame.warningMask).toEqual(Uint8Array.of(0, 0, 1, 0));
    expect(frame.summary).toEqual(summary(1, 0, 3, 1));
    expect(renderSoftProofRgba(source, transform, off)).toEqual({ ...frame, displayRgba: packed(white, black, cyan, white) });
  }
});

it('M3-3-05 alpha matte, independent criteria and summary are exact', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const frame = renderSoftProofRgba(B, createSoftProofTransform(bSettings), proofOn);
  expect(frame.displayRgba).toEqual(packed(...bDisplay));
  expect(frame.warningMask).toEqual(bMask);
  expect(frame.summary).toEqual(bSummary);
  expectSummary(frame.summary, { ...bSummary, maxObservedTac: analyzeCmykTac(B, profiles.JapanColor2002Newspaper).maxObservedTac });
  const boundary = Math.sqrt(200);
  for (const [gamutThreshold, bit] of [[boundary - 1e-6, 1], [boundary, 0], [boundary + 1e-6, 0]]) {
    const transform = createSoftProofTransform(settings({ gamutThreshold }));
    expect(renderSoftProofRgba(packed(cyan), transform, proofOn).warningMask).toEqual(Uint8Array.of(bit));
  }
  const transform = createSoftProofTransform(settings({ gamutThreshold: 0, warningColor: rgba(255, 0, 255) }));
  expect(renderSoftProofRgba(packed(black), transform, allOn).summary).toEqual(summary(0, 0, 1, 1));
  expect(renderSoftProofRgba(packed(p(2, 2, 2, 0), p(0, 0, 255, 0)), transform, allOn)).toEqual({
    displayRgba: packed(white, white), warningMask: Uint8Array.of(0, 0), summary: summary(0, 0, 0, 0),
  });
});

it('M3-3-06 warning tint is applied once and flags work without proof', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const tinted = [p(20, 43, 177), p(30, 50, 70), p(29, 49, 69)];
  const check = (flags: SoftProofFlags, warningColor: RGBA, expected: number[][]) => {
    const frame = renderSoftProofRgba(B, createSoftProofTransform(settings({ ...bSettings, warningColor })), flags);
    expect(frame.displayRgba).toEqual(packed(...expected));
    expect(frame.warningMask).toEqual(bMask);
    expectSummary(frame.summary, bSummary);
  };
  for (const [gamutWarning, tacWarning] of [[true, true], [true, false], [false, true], [false, false]]) {
    check({ enabled: true, gamutWarning, tacWarning }, rgba(40, 80, 120, 128),
      bDisplay.map((rgb, i) => (gamutWarning && (bMask[i] & 1)) || (tacWarning && (bMask[i] & 2)) ? tinted[i] : rgb));
  }
  const matte = [p(0, 0, 255), p(10, 10, 10), p(2, 2, 2), p(127, 127, 255), white, white];
  check({ ...off, tacWarning: true }, rgba(40, 80, 120), matte.map((rgb, i) => bMask[i] & 2 ? p(40, 80, 120) : rgb));
  check({ ...off, tacWarning: true }, rgba(40, 80, 120, 0), matte);
  check({ ...proofOn, gamutWarning: true }, defaultSettings.warningColor, [p(192, 1, 250), bDisplay[1], p(196, 4, 196), ...bDisplay.slice(3)]);
});

it('M3-3-07 deterministic tiled evaluation preserves thresholds and maximum', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const preset = settings({ profileId: 'FOGRA39', intent: 'saturation', simulateBlackPoint: true, simulatePaperWhite: true });
  const transform = createSoftProofTransform(preset);
  const input = new Uint8ClampedArray((170 * 6 + 2) * 4);
  input.set(repeated(B, 170));
  input.set(packed(black, cyan), 170 * 6 * 4);
  const tileWidth = 257 * 4;
  const tiled = (source: Uint8ClampedArray, reverse = false) => {
    const starts = Array.from({ length: Math.ceil(source.length / tileWidth) }, (_, i) => i * tileWidth);
    const displayRgba = new Uint8ClampedArray(source.length);
    const warningMask = new Uint8Array(source.length / 4);
    let gamut = 0;
    let tac = 0;
    let count = 0;
    let maximum = 0;
    for (const start of reverse ? starts.reverse() : starts) {
      const tile = renderSoftProofRgba(source.subarray(start, start + tileWidth), transform, allOn);
      displayRgba.set(tile.displayRgba, start);
      warningMask.set(tile.warningMask, start / 4);
      gamut += tile.summary.outOfGamutPixels;
      tac += tile.summary.tacExceedingPixels;
      count += tile.summary.totalOpaquePixels;
      maximum = Math.max(maximum, tile.summary.maxObservedTac);
    }
    return { displayRgba, warningMask, summary: summary(gamut, tac, count, maximum) };
  };
  for (const source of [input, (() => {
    const padded = new Uint8ClampedArray(input.length + 2 * tileWidth);
    padded.set(input, tileWidth);
    return padded;
  })()]) {
    const full = renderSoftProofRgba(source, transform, allOn);
    compareFrame(full, builtinReference(source, preset, allOn), 1);
    compareFrame(tiled(source), full);
    compareFrame(tiled(source, true), full);
  }
  const classify = packed(p(2, 2, 2), p(10, 10, 10), p(16, 16, 16));
  const expected = builtinReference(classify, preset, allOn);
  expect(Array.from(expected.warningMask, (bits) => bits & 2)).toEqual([2, 2, 0]);
  expect(renderSoftProofRgba(classify, transform, allOn).warningMask).toEqual(expected.warningMask);
  const firstMax = renderSoftProofRgba(input, transform, allOn).summary.maxObservedTac;
  expect(firstMax).toBeCloseTo(3.652163624070318, 9);
  const reduced = input.slice();
  for (let i = 0; i < 170; i++) reduced.set(white, (i * 6 + 2) * 4);
  expect(renderSoftProofRgba(reduced, transform, allOn).summary.maxObservedTac).toBeCloseTo(3.299535603715171, 9);

  load(page('Ink totals', 2, 1, packed(p(2, 2, 2), p(10, 10, 10))));
  state().setSoftProofFlags({ tacWarning: true });
  const ui = await mount(Canvas);
  expectSummary(ready().summary, builtinReference(composite(state().doc).data, defaultSettings, { ...off, tacWarning: true }).summary);
  expect(ready().summary).toMatchObject({ tacExceedingPixels: 2, totalOpaquePixels: 2 });
  const before = ready().summary.maxObservedTac;
  await ui.update(() => editPixel(white));
  expect(ready().summary).toMatchObject({ tacExceedingPixels: 1, totalOpaquePixels: 2 });
  expect(ready().summary.maxObservedTac).toBeLessThan(before);
  expectSummary(ready().summary, builtinReference(composite(state().doc).data, defaultSettings, { ...off, tacWarning: true }).summary);
});

it('M3-3-08 ICC envelope rejects malformed bytes and sanitizes labels', async () => {
  const { MAX_SOFT_PROOF_ICC_BYTES: cap, importSoftProofIcc: parse } = await iccApi();
  expect(cap).toBe(4_194_304);
  const good = icc();
  const trailing = new Uint8Array(good.length + 32);
  trailing.set(good);
  trailing.fill(255, good.length);
  const expectName = (bytes: Uint8Array, colorSpace: 'CMYK' | 'RGB', name: string, filename?: string) => {
    const result = parse(bytes, filename);
    expect(result).toEqual({ ok: true, profile: { name, colorSpace } });
    if (!result.ok) throw new Error(result.reason);
    expect(Object.keys(result.profile).sort()).toEqual(['colorSpace', 'name']);
    expect(Object.isFrozen(result.profile)).toBe(true);
  };
  expectName(icc('CMYK', 'Lab ', 2, [], 'prtr'), 'CMYK', 'Custom ICC');
  expectName(trailing, 'RGB', 'Custom ICC', '.icc');
  expectName(icc('RGB ', 'XYZ ', 4, [description('  Proof  <Red>  &  Blue  ')]), 'RGB', 'Proof Red & Blue', 'unused.icc');
  expectName(icc('RGB ', 'XYZ ', 4, [description('  日本語\u202e<校正>\u0001  ', true)]), 'RGB', '日本語校正');
  expectName(good, 'RGB', 'fallback', 'C:\\dir\\  fallback.icm');
  expectName(good, 'RGB', 'final.ICC', '/dir\\final.ICC.iCm');
  expectName(good, 'RGB', 'A&B "C"', '/ignored/<A&B>\u00a0 "C"\ud800.icc');
  expectName(good, 'RGB', '😀'.repeat(80), `${'😀'.repeat(90)}.icc`);
  expectName(icc('RGB ', 'XYZ ', 4, [description('界'.repeat(79) + '\u2003界界', true)]), 'RGB', '界'.repeat(79));
  expectName(icc('RGB ', 'Bad ', 4, [description('\u061c\u0085\u200e\u2069\udc00<>', true)], 'scnr'), 'RGB', 'fallback', 'fallback.icc');
  const padded = new Uint8Array(good.length + 64).fill(99);
  padded.set(good, 13);
  expectName(padded.subarray(13, 13 + good.length), 'RGB', 'Custom ICC');
  const atCap = new Uint8Array(cap);
  atCap.set(trailing);
  expectName(atCap, 'RGB', 'Custom ICC');
  const changeHeader = (offset: number, value: number) => {
    const altered = good.slice();
    view(altered).setUint32(offset, value);
    return altered;
  };
  const withTag = icc('RGB ', 'XYZ ', 4, [description('OK')]);
  const insideTable = withTag.slice();
  view(insideTable).setUint32(136, 140);
  const afterEnd = new Uint8Array(withTag.length + 32);
  afterEnd.set(withTag);
  view(afterEnd).setUint32(140, withTag.length);
  const wraparound = withTag.slice();
  view(wraparound).setUint32(136, 0xfffffff0);
  view(wraparound).setUint32(140, 32);
  const wrongMagic = good.slice();
  sig(wrongMagic, 36, 'ACSP');
  const invalidGray = icc('GRAY');
  invalidGray[8] = 3;
  const throwing = new Proxy(good, { get() { throw new Error('inaccessible bytes'); } });
  for (const malformed of [
    null, {}, new Uint8ClampedArray(good), throwing, new Uint8Array(), good.subarray(0, 131), wrongMagic,
    icc('RGB ', 'XYZ ', 3), changeHeader(0, 131), changeHeader(0, 133), changeHeader(64, 4), changeHeader(128, 4097),
    changeHeader(128, 1), insideTable, afterEnd, wraparound, invalidGray,
  ]) {
    expect(parse(malformed as Uint8Array)).toEqual({ ok: false, reason: 'invalid-profile' });
  }
  expect(parse(new Uint8Array(cap + 1))).toEqual({ ok: false, reason: 'too-large' });
  for (const colorSpace of ['GRAY', 'RGB\0', 'rgb ']) expect(parse(icc(colorSpace))).toEqual({ ok: false, reason: 'unsupported-color-space' });
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const rgb = icc('RGB ', 'XYZ ', 4, [...rgbTags(), description('Private RGB')]);
  const shared = new Uint8Array(new SharedArrayBuffer(rgb.length + 8)).subarray(4, rgb.length + 4);
  shared.set(rgb);
  for (const writable of [rgb, shared]) {
    const handle = await iccHandle(writable);
    writable.fill(0);
    expect(handle.name).toBe('Private RGB');
    const transform = createSoftProofTransform(defaultSettings, handle);
    expect(transform.target).toBe('icc-rgb');
    expect(renderSoftProofRgba(packed(p(255, 0, 0)), transform, proofOn).displayRgba).toEqual(packed(p(173, 118, 0)));
  }
});

it('M3-3-09 supported ICC transforms render and unsupported transforms fall back', async () => {
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const preset = settings({ profileId: 'FOGRA39' });
  const red = packed(p(255, 0, 0));
  const cyanSource = packed(cyan);
  const rgb = await iccHandle(icc('RGB ', 'XYZ ', 4, rgbTags()));
  for (const intent of intents) {
    const transform = createSoftProofTransform(settings({ ...preset, intent }), rgb);
    expect(transform.target).toBe('icc-rgb');
    const frame = renderSoftProofRgba(red, transform, proofOn);
    const rgbDisplay = intent === 'absolute-colorimetric' ? [170, 114, 0] : [173, 118, 0];
    expect(frame.displayRgba).toEqual(packed(p(rgbDisplay[0], rgbDisplay[1], rgbDisplay[2])));
    expect(frame.summary.maxObservedTac).toBe(2);
  }
  const fallback = async (bytes: Uint8Array, input = red, current = preset) => {
    const transform = createSoftProofTransform(current, await iccHandle(bytes));
    expect(transform.target).toBe('builtin-fallback');
    compareFrame(renderSoftProofRgba(input, transform, proofOn), builtinReference(input, current, proofOn));
  };
  await fallback(icc());
  await fallback(icc('RGB ', 'Lab ', 4, rgbTags()));
  await fallback(icc('RGB ', 'XYZ ', 4, rgbTags(0)));
  await fallback(icc('RGB ', 'XYZ ', 4, [...rgbTags(), ['rXYZ', xyz(0.25, 0, 0)]]));
  for (const invalid of [curve(0xffffffff), curve(2), curve(1, 0), curve().slice(0, 7)]) {
    const tags = rgbTags();
    tags[3] = ['rTRC', invalid];
    await fallback(icc('RGB ', 'XYZ ', 4, tags));
  }
  const parametric = curve();
  sig(parametric, 0, 'para');
  await fallback(icc('RGB ', 'XYZ ', 4, rgbTags().map((tag) => tag[0] === 'gTRC' ? ['gTRC', parametric] : tag)));
  const wrongXyzType = xyz(0.25, 0, 0);
  sig(wrongXyzType, 0, 'XYZ\0');
  await fallback(icc('RGB ', 'XYZ ', 4, rgbTags().map((tag) => tag[0] === 'rXYZ' ? ['rXYZ', wrongXyzType] : tag)));
  const shared = icc('RGB ', 'XYZ ', 4, rgbTags().map((tag) => tag[0] === 'rTRC' ? ['rTRC', curve(1, 563)] : tag));
  const directory = view(shared);
  directory.setUint32(184, directory.getUint32(172));
  directory.setUint32(188, directory.getUint32(176));
  directory.setUint32(196, directory.getUint32(172));
  directory.setUint32(200, directory.getUint32(176));
  const sharedTrc = createSoftProofTransform(preset, await iccHandle(shared));
  expect(sharedTrc.target).toBe('icc-rgb');
  expect(renderSoftProofRgba(red, sharedTrc, proofOn).displayRgba).toEqual(packed(p(173, 118, 0)));

  const custom = await iccHandle(cmykIcc());
  for (const [intent, output, bit, tac] of [
    ['relative-colorimetric', p(63, 63, 63), 3, 4],
    ['perceptual', black, 1, 3.2],
  ] as const) {
    const transform = createSoftProofTransform(settings({ ...preset, intent }), custom);
    expect(transform.target).toBe('icc-cmyk');
    const frame = renderSoftProofRgba(cyanSource, transform, proofOn);
    expect(frame.displayRgba).toEqual(packed(output));
    expect(frame.warningMask).toEqual(Uint8Array.of(bit));
    expectSummary(frame.summary, summary(1, bit === 3 ? 1 : 0, 1, tac));
  }
  const saturated = settings({ ...preset, intent: 'saturation' });
  const missingIntent = createSoftProofTransform(saturated, custom);
  expect(missingIntent.target).toBe('builtin-fallback');
  compareFrame(renderSoftProofRgba(cyanSource, missingIntent, proofOn), builtinReference(cyanSource, saturated, proofOn));
  await fallback(cmykIcc(cmykTags().slice(1)), cyanSource);
  await fallback(cmykIcc([...cmykTags(), cmykTags()[1]]), cyanSource);
  const invalidLuts: Uint8Array[] = [cmykTags()[0][1].slice(0, 48)];
  for (const [offset, invalid] of [[8, 255], [9, 4], [10, 1], [10, 18], [15, 1]]) {
    const bytes = cmykTags()[0][1];
    bytes[offset] = invalid;
    invalidLuts.push(bytes);
  }
  for (const type of ['mft2', 'mAB ', 'mBA ']) {
    const bytes = cmykTags()[0][1];
    sig(bytes, 0, type);
    invalidLuts.push(bytes);
  }
  for (const invalid of invalidLuts) {
    await fallback(cmykIcc([['A2B1', invalid], ...cmykTags().slice(1)]), cyanSource);
  }
  const recovered = createSoftProofTransform(preset, await iccHandle(cmykIcc()));
  expect(recovered.target).toBe('icc-cmyk');
  expect(renderSoftProofRgba(cyanSource, recovered, proofOn).displayRgba).toEqual(packed(p(63, 63, 63)));
});

type Matrix = [number, number, number, number, number, number];
type InkContext = ReturnType<typeof pixelContext>;

function observeImageData() {
  const Original = ImageData;
  const allocate = vi.fn((_width: number, _height: number) => {});
  vi.stubGlobal('ImageData', new Proxy(Original, {
    construct(target, args) {
      const width = typeof args[0] === 'number' ? args[0] : args[1];
      const height = typeof args[0] === 'number' ? args[1] : args[2] ?? args[0].length / (width * 4);
      allocate(width, height);
      return Reflect.construct(target, args);
    },
  }));
  return allocate;
}

function pixelContext(canvas: HTMLCanvasElement, contexts: ReadonlyMap<HTMLCanvasElement, { size(): Uint8ClampedArray }>) {
  let pixels = new Uint8ClampedArray();
  let width = -1;
  let height = -1;
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: { matrix: Matrix; operation: GlobalCompositeOperation; fill: string }[] = [];
  const size = () => {
    if (canvas.width !== width || canvas.height !== height) {
      width = canvas.width;
      height = canvas.height;
      pixels = new Uint8ClampedArray(width * height * 4);
    }
    return pixels;
  };
  function transform(a: number, b: number, c: number, d: number, e: number, f: number) {
    const [m, n, o, q, x, y] = matrix;
    matrix = [m * a + o * b, n * a + q * b, m * c + o * d, n * c + q * d, m * e + o * f + x, n * e + q * f + y];
  }
  function paint(x: number, y: number, w: number, h: number, color: (u: number, v: number) => ArrayLike<number>, erase = false) {
    size();
    const [a, b, c, d, e, f] = matrix;
    const determinant = a * d - b * c;
    for (let cy = 0; cy < height; cy++) for (let cx = 0; cx < width; cx++) {
      const vx = cx + 0.5 - e;
      const vy = cy + 0.5 - f;
      const u = ((d * vx - c * vy) / determinant - x) / w;
      const v = ((a * vy - b * vx) / determinant - y) / h;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const offset = (cy * width + cx) * 4;
      if (erase) {
        pixels.fill(0, offset, offset + 4);
        continue;
      }
      const sample = color(u, v);
      const sourceAlpha = sample[3] / 255;
      const destAlpha = pixels[offset + 3] / 255;
      if (context.globalCompositeOperation === 'destination-out') {
        pixels[offset + 3] = byte(destAlpha * (1 - sourceAlpha) * 255);
        continue;
      }
      const alpha = sourceAlpha + destAlpha * (1 - sourceAlpha);
      if (!alpha) continue;
      for (let channel = 0; channel < 3; channel++) {
        pixels[offset + channel] = byte((sample[channel] * sourceAlpha + pixels[offset + channel] * destAlpha * (1 - sourceAlpha)) / alpha);
      }
      pixels[offset + 3] = byte(alpha * 255);
    }
  }
  const context = {
    canvas, fillStyle: '#000000', globalCompositeOperation: 'source-over' as GlobalCompositeOperation,
    imageSmoothingEnabled: true,
    size,
    save() { stack.push({ matrix, operation: context.globalCompositeOperation, fill: context.fillStyle }); },
    restore() {
      const saved = stack.pop();
      if (!saved) return;
      matrix = saved.matrix;
      context.globalCompositeOperation = saved.operation;
      context.fillStyle = saved.fill;
    },
    translate(x: number, y: number) { transform(1, 0, 0, 1, x, y); },
    scale(x: number, y: number) { transform(x, 0, 0, y, 0, 0); },
    rotate(angle: number) { transform(Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0); },
    transform,
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) { matrix = [a, b, c, d, e, f]; },
    resetTransform() { matrix = [1, 0, 0, 1, 0, 0]; },
    createImageData(w: number, h: number) { return new ImageData(w, h); },
    getImageData: vi.fn((x: number, y: number, w: number, h: number) => {
      size();
      const image = new ImageData(w, h);
      for (let row = 0; row < h; row++) {
        const start = ((y + row) * width + x) * 4;
        image.data.set(pixels.subarray(start, start + w * 4), row * w * 4);
      }
      return image;
    }),
    putImageData: vi.fn((image: ImageData, x: number, y: number, dx = 0, dy = 0, w = image.width, h = image.height) => {
      size();
      for (let row = Math.max(0, dy); row < Math.min(image.height, dy + h); row++) {
        for (let col = Math.max(0, dx); col < Math.min(image.width, dx + w); col++) {
          if (x + col < 0 || y + row < 0 || x + col >= width || y + row >= height) continue;
          const from = (row * image.width + col) * 4;
          pixels.set(image.data.subarray(from, from + 4), ((y + row) * width + x + col) * 4);
        }
      }
    }),
    drawImage: vi.fn((image: HTMLCanvasElement, ...rect: number[]) => {
      const source = contexts.get(image);
      if (!source || !image.width || !image.height) return;
      const [sx, sy, sw, sh, dx, dy, dw, dh] = rect.length === 8 ? rect
        : [0, 0, image.width, image.height, rect[0], rect[1], rect[2] ?? image.width, rect[3] ?? image.height];
      const data = source.size();
      paint(dx, dy, dw, dh, (u, v) => {
        const offset = (Math.floor(sy + v * sh) * image.width + Math.floor(sx + u * sw)) * 4;
        return data.subarray(offset, offset + 4);
      });
    }),
    fillRect(x: number, y: number, w: number, h: number) {
      const hex = /^#([0-9a-f]{6})$/i.exec(context.fillStyle)?.[1] ?? '000000';
      const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).concat(255);
      paint(x, y, w, h, () => rgb);
    },
    clearRect(x: number, y: number, w: number, h: number) { paint(x, y, w, h, () => clear, true); },
    beginPath: vi.fn(), closePath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), arc: vi.fn(),
    stroke: vi.fn(), fill: vi.fn(), strokeRect: vi.fn(), setLineDash: vi.fn(),
  };
  return context;
}

const disposers: (() => void)[] = [];
afterEach(async () => {
  await act(async () => { while (disposers.length) disposers.pop()!(); });
  browser.presenter = null;
  vi.mocked(pickFile).mockReset();
  vi.mocked(downloadBlob).mockReset();
  vi.mocked(exportStreamingPdf).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function load(doc: PaintDocument) {
  state().loadDocument(doc);
  state().setViewport({ panX: 0, panY: 0, rotation: 0, zoom: 1 });
}

function editPixel(pixel: number[], index = 0, layer: Layer = activeLayer(state().doc)!) {
  const before = layer.pixels!.slice();
  layer.pixels!.set(pixel, 4 * index);
  state().commitEdit('Fixture pixel edit', layer.id, before);
}

function ready() {
  const result = state().softProofPreview;
  expect(result?.kind).toBe('ready');
  if (result.kind !== 'ready') throw new Error('No ready proof frame');
  return result;
}

function keyForCurrentFrame(): SoftProofFrameKey {
  const { pageSession, doc, timeline, rev, previewRev, softProof } = state();
  return { pageSession, docId: doc.id, frameId: timeline.frames[timeline.currentIndex]?.id, rev, previewRev, proofRevision: softProof.revision };
}

function expectOff(preset = defaultSettings as SoftProofSettings) {
  expect(state().softProof).toMatchObject({ ...preset, ...off, customIcc: null, customIccName: null });
  expect(state().softProofPreview).toEqual({ kind: 'off' });
}

function deferred<T>() {
  let finish!: (result: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { finish = resolvePromise; fail = rejectPromise; });
  return { promise, finish, fail };
}

async function mount(...components: ComponentType[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const contexts = new Map<HTMLCanvasElement, InkContext>();
  let viewportSize = { width: 96, height: 96 };
  const originalWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!.get!;
  const originalHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!;
  const widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('canvas-area') ? viewportSize.width : originalWidth.call(this);
  });
  const heightSpy = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('canvas-area') ? viewportSize.height : originalHeight.call(this);
  });
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback, type) {
    const context = contexts.get(this);
    if (!context) return callback(null);
    const png = encodePngRgba(context.size(), this.width, this.height);
    callback(new Blob([Uint8Array.from(png).buffer], { type }));
  });
  const contextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, type: string) {
    if (type !== '2d') return null;
    let context = contexts.get(this);
    if (!context) {
      context = pixelContext(this, contexts);
      contexts.set(this, context);
    }
    return context as unknown as CanvasRenderingContext2D;
  } as typeof HTMLCanvasElement.prototype.getContext);
  const container = document.createElement('div');
  container.className = 'stage workspace';
  document.body.append(container);
  const root: Root = createRoot(container);
  const unbind = bindToolShortcuts(() => container);
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    unbind();
    root.unmount();
    container.remove();
    contextSpy.mockRestore();
    toBlob.mockRestore();
    widthSpy.mockRestore();
    heightSpy.mockRestore();
  };
  disposers.push(unmount);
  let frameId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const update = async (change?: () => unknown) => {
    await act(async () => { await change?.(); });
    for (let i = 0; i < 6; i++) {
      await act(async () => { await vi.dynamicImportSettled(); });
      await act(async () => {
        const current = [...frames.values()];
        frames.clear();
        for (const callback of current) callback((i + 1) * 16);
      });
    }
  };
  const canvas = () => {
    const element = container.querySelector<HTMLCanvasElement>('canvas.paint-canvas');
    if (!element) throw new Error('Canvas is missing');
    return element;
  };
  const context = () => contexts.get(canvas())!;
  await update(() => root.render(createElement(Fragment, null, ...components.map((Component, i) => createElement(Component, { key: i })))));
  return {
    container, canvas, context, contexts, update,
    queuedFrames: () => [...frames.values()],
    unmount: () => update(unmount),
    resize: (width: number, height: number) => update(() => {
      viewportSize = { width, height };
      window.dispatchEvent(new Event('resize'));
    }),
    pixel(x = 0, y = 0) { return Array.from(context().size().subarray((y * canvas().width + x) * 4, (y * canvas().width + x) * 4 + 4)); },
  };
}

function named<T extends HTMLElement>(scope: ParentNode, selector: string, name: string): T {
  const result = [...scope.querySelectorAll<T>(selector)].find((element) =>
    element.getAttribute('aria-label') === name ||
    element.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim()).join(' ') === name ||
    element.textContent?.trim() === name ||
    (element instanceof HTMLInputElement || element instanceof HTMLSelectElement) &&
      [...element.labels ?? []].some((label) => label.textContent?.trim() === name || [...label.children].some((child) => child.textContent?.trim() === name)),
  );
  if (!result) throw new Error(`Missing accessible control "${name}" (${selector})`);
  return result;
}
const button = (scope: ParentNode, name: string) => named<HTMLButtonElement>(scope, 'button', name);
const control = <T extends HTMLInputElement | HTMLSelectElement = HTMLInputElement>(scope: ParentNode, label: string) => named<T>(scope, 'input,select', label);
const dialog = () => named<HTMLElement>(document, '[role="dialog"]', 'ソフトプルーフ設定');
const indicator = () => [...document.querySelectorAll<HTMLElement>('[aria-label], [aria-labelledby]')].find((element) =>
  element.getAttribute('aria-label') === 'ソフトプルーフ状態' ||
  element.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim()).join(' ') === 'ソフトプルーフ状態',
) ?? null;
type Ui = Awaited<ReturnType<typeof mount>>;

function keyboard(element: EventTarget, key: string, options: KeyboardEventInit = {}, activation?: HTMLElement) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...options });
  element.dispatchEvent(event);
  const up = new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key, ...options });
  element.dispatchEvent(up);
  // jsdom has no native keyboard activation for buttons or checkboxes.
  if (!event.defaultPrevented && !up.defaultPrevented && (key === 'Enter' || key === ' ')) activation?.click();
  return event;
}
function value(element: HTMLInputElement | HTMLSelectElement, next: string) {
  const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, next);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  if (element instanceof HTMLInputElement) element.dispatchEvent(new Event('change', { bubbles: true }));
}
async function menuItem(ui: Ui, menu: string, name: string, activate = false) {
  const label = named<HTMLElement>(ui.container, 'summary', menu);
  const details = label.closest('details')!;
  await ui.update(() => {
    // Honor the details element's native open state even in a DOM with no layout.
    if (!details.open) label.click();
    details.open = true;
  });
  const item = button(details, name);
  if (activate) await ui.update(() => { item.focus(); keyboard(item, 'Enter', {}, item); });
  return { item, label };
}
const openSettings = (ui: Ui) => menuItem(ui, '表示', 'ソフトプルーフ設定…', true);
const switches = () => {
  const { enabled, gamutWarning, tacWarning } = state().softProof;
  return { enabled, gamutWarning, tacWarning };
};
const revisions = () => {
  const { rev, previewRev, selectionRev, structureRev } = state();
  return { rev, previewRev, selectionRev, structureRev };
};

it('M3-3-10 View menu, dialog and status expose independent accessible controls', async () => {
  load(page('Diagnostics', 6, 1, B));
  editPixel(black);
  state().undo();
  state().selectAllArea();
  state().setTool('pen');
  const ui = await mount(FileMenus, Canvas, StatusBar);
  const { item: initial } = await menuItem(ui, '表示', 'CMYKソフトプルーフ表示');
  expect(initial.getAttribute('aria-pressed')).toBe('false');
  const { label } = await openSettings(ui);
  const modal = dialog();
  expect(modal.getAttribute('aria-modal')).toBe('true');
  expect(isModalOpen()).toBe(true);
  const display = control(modal, 'CMYKソフトプルーフ表示');
  const profile = control<HTMLSelectElement>(modal, '印刷プロファイル');
  const intent = control<HTMLSelectElement>(modal, 'レンダリングインテント');
  const paper = control(modal, '用紙色をシミュレート');
  const blackPoint = control(modal, '黒点をシミュレート');
  const gamut = control(modal, '色域外警告');
  const tac = control(modal, '総インキ量警告');
  const threshold = control(modal, '色域外判定しきい値');
  const color = control(modal, '警告色');
  const alpha = control(modal, '警告色の不透明度');
  const close = button(modal, '閉じる');
  expect(document.activeElement).toBe(display);
  expect([...profile.options].map((option) => [option.value, option.text])).toEqual(profileIds.map((id) => [id, profiles[id].label]));
  expect([...intent.options].map((option) => [option.value, option.text])).toEqual(intents.map((id, i) =>
    [id, ['知覚的', '相対的な色域を維持', '彩度', '絶対的な色域を維持'][i]]));
  expect([display.checked, paper.checked, blackPoint.checked, gamut.checked, tac.checked]).toEqual([false, false, false, false, false]);
  expect([profile.value, intent.value, threshold.value, color.value, alpha.value]).toEqual([
    defaultSettings.profileId, defaultSettings.intent, '12', '#ff00ff', '192',
  ]);
  expect([threshold.type, threshold.min, threshold.max]).toEqual(['number', '0', '442']);
  expect([color.type, alpha.type, alpha.min, alpha.max, alpha.step]).toEqual(['color', 'range', '0', '255', '1']);
  expect(button(modal, 'ICCを解除').disabled).toBe(true);
  expect(button(modal, 'ICCプロファイルを読み込む').disabled).toBe(false);
  expect(modal.textContent).toContain('表示はオフ');
  expect(ui.container.querySelector('[accesskey], [aria-keyshortcuts]')).toBeNull();
  expect(modal.querySelector('[accesskey], [aria-keyshortcuts]')).toBeNull();

  const raw = activeLayer(state().doc)!.pixels!.slice();
  const history = [state().canUndo, state().canRedo];
  const zoom = state().viewport.zoom;
  const overwrite = vi.spyOn(desktopSession, 'saveCurrentDocumentOverwrite');
  await ui.update(() => {
    close.focus();
    for (const key of ['b', 'i', ' ', 'Delete', 'Backspace']) keyboard(close, key);
    for (const key of ['z', '=']) keyboard(close, key, { ctrlKey: true });
    for (const key of ['s', 'o']) expect(keyboard(close, key, { ctrlKey: true }).defaultPrevented).toBe(true);
  });
  expect(state().tool).toBe('pen');
  expect(state().viewport.zoom).toBe(zoom);
  expect(activeLayer(state().doc)!.pixels).toEqual(raw);
  expect([state().canUndo, state().canRedo]).toEqual(history);
  expect(pickFile).not.toHaveBeenCalled();
  expect(downloadBlob).not.toHaveBeenCalled();
  expect(overwrite).not.toHaveBeenCalled();
  expect(isModalOpen()).toBe(true);
  // Layout, browser-native Tab traversal and zoom are captured by E-10.
  const order = [display, profile, intent, paper, blackPoint, gamut, tac, threshold, color, alpha,
    button(modal, 'ICCプロファイルを読み込む'), button(modal, 'ICCを解除'), close];
  order.slice(1).forEach((element, i) => {
    expect(order[i].compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  await ui.update(() => {
    value(profile, 'JapanColor2002Newspaper');
    threshold.focus();
    value(threshold, '20.25');
    keyboard(threshold, 'Enter');
  });
  expect(state().softProof.gamutThreshold).toBe(20.25);
  expect(isModalOpen()).toBe(true);
  await ui.update(() => {
    value(threshold, '20');
    threshold.blur();
    gamut.focus();
    keyboard(gamut, ' ', {}, gamut);
  });
  expect(switches()).toEqual({ ...off, gamutWarning: true });
  await ui.update(() => tac.click());
  expect(switches()).toEqual({ ...off, gamutWarning: true, tacWarning: true });
  expect(indicator()?.textContent).toMatch(/印刷警告/);
  for (const label of ['Japan Color 2002 Newspaper', '色域外', '総インキ量']) expect(indicator()?.textContent).toContain(label);
  expect(indicator()?.textContent?.match(/(^|[^0-9])2(?![0-9])/g)?.length).toBeGreaterThanOrEqual(2);
  const liveCounter = indicator()?.closest('[aria-live], [role="alert"], [role="status"]');
  expect(!liveCounter || liveCounter.getAttribute('aria-live') === 'off').toBe(true);
  expect(modal.textContent).toContain('印刷診断');
  for (const [label, formatted] of [
    ['色域外画素', new Intl.NumberFormat('ja-JP').format(2)],
    ['総インキ量超過画素', '2'], ['対象画素', '5'], ['最大総インキ量', '369.3%'], ['色域外率', '40.0%'],
  ]) {
    const diagnostic = modal.textContent?.replace(/[\s:：]/g, '');
    expect(diagnostic).toContain(label + formatted);
  }
  expectSummary(ready().summary, bSummary);

  await ui.update(() => {
    blackPoint.click();
    value(intent, 'absolute-colorimetric');
  });
  expect([paper.checked, paper.disabled, state().softProof.simulatePaperWhite]).toEqual([true, true, false]);
  await ui.update(() => value(intent, 'relative-colorimetric'));
  expect([paper.checked, paper.disabled, blackPoint.checked]).toEqual([false, false, true]);
  await ui.update(() => { value(color, '#285078'); value(alpha, '128'); });
  expect(state().softProof.warningColor).toEqual(rgba(40, 80, 120, 128));
  await ui.update(() => { threshold.focus(); value(threshold, '443'); threshold.blur(); });
  expect(threshold.value).toBe('20');
  expect(state().softProof.gamutThreshold).toBe(20);
  const errorId = threshold.getAttribute('aria-errormessage') ?? threshold.getAttribute('aria-describedby');
  expect(errorId?.split(/\s+/).some((id) => document.getElementById(id)?.textContent?.trim())).toBe(true);

  await ui.update(() => keyboard(close, 'Escape'));
  expect(isModalOpen()).toBe(false);
  expect(document.activeElement).toBe(label);
  const { item } = await menuItem(ui, '表示', 'CMYKソフトプルーフ表示');
  await ui.update(() => keyboard(item, ' ', {}, item));
  expect(button(label.closest('details')!, 'CMYKソフトプルーフ表示').getAttribute('aria-pressed')).toBe('true');
  expect(indicator()?.textContent).toContain('CMYKプルーフ');
  await ui.update(() => keyboard(label, '=', { ctrlKey: true }));
  expect(state().viewport.zoom).toBeGreaterThan(1);
  await ui.update(() => keyboard(label, '0', { ctrlKey: true }));
  expect(state().viewport.zoom).toBe(1);
  await ui.update(() => keyboard(label, 'i'));
  expect(state().tool).toBe('eyedropper');
  expect(switches()).toEqual(allOn);
  await ui.update(() => button(ui.container, '拡大').click());
  expect(state().viewport.zoom).toBeGreaterThan(1);
  await ui.update(() => button(ui.container, '右に15°回転').click());
  expect(state().viewport.rotation).toBeCloseTo(Math.PI / 12);
  await openSettings(ui);
  for (const checkbox of ['色域外警告', '総インキ量警告', 'CMYKソフトプルーフ表示']) {
    await ui.update(() => control(dialog(), checkbox).click());
  }
  expect(indicator()).toBeNull();
  expect(dialog().textContent).toContain('表示はオフ');
  await ui.update(() => button(dialog(), '閉じる').click());
  expect(document.activeElement).toBe(label);
  const nativeMenu = readFileSync(resolve('src-tauri/src/lib.rs'), 'utf8');
  expect(nativeMenu).not.toMatch(/\.accelerator\s*\(|global_shortcut::/);
  expect([...nativeMenu.matchAll(/\.text\("(menu:[^"]+)"/g)].map((match) => match[1])).toEqual([
    'menu:new', 'menu:open', 'menu:save', 'menu:undo', 'menu:redo', 'menu:zoom-in', 'menu:zoom-out', 'menu:zoom-fit',
  ]);
  expect(DEFAULT_TOOL_SHORTCUTS).toEqual({
    b: 'brush', e: 'eraser', g: 'fill', 'shift+g': 'gradient', p: 'pen', t: 'text', u: 'shape', i: 'eyedropper',
    l: 'select-lasso', 'shift+l': 'select-polygon', 'shift+w': 'quick-select', m: 'select-rect',
    'shift+m': 'select-ellipse', v: 'move', w: 'magic-wand', r: 'transform', h: 'pan',
  });
});

function fakePresenter() {
  const setDocument = vi.fn<ZeroReadbackViewportPresenter['setDocument']>(() => true);
  const readPixels = vi.fn();
  const result = {
    canvas: document.createElement('canvas'), setDocument, readbackCount: 0,
    updateActivePreview: vi.fn(() => true), dispose: vi.fn(),
    gl: { readPixels } as unknown as WebGL2RenderingContext,
  };
  browser.presenter = result;
  return { ...result, readPixels };
}

function maskedCanvasPage() {
  const result = page('Mask and opacity', 4, 1, repeated(cyan, 4));
  const paper = page('Mask backing', 4, 1, repeated(white, 4)).layers[0];
  Object.assign(result.layers[0], { opacity: 0.5, mask: Uint8ClampedArray.of(255, 0, 255, 0) });
  result.layers.unshift(paper);
  return result;
}

it('M3-3-11 Canvas transforms the composed frame and returns to the GPU route', async () => {
  load(maskedCanvasPage());
  // The two half-opacity samples were measured on base 305b751.
  const raw = [p(128, 255, 255), white, p(128, 255, 255), white];
  const proved = [p(133, 250, 255), white, p(133, 250, 255), white];
  expect(composite(state().doc).data).toEqual(packed(...raw));
  const gpuComposite = vi.spyOn(gpuCompositor, 'compositeAuto');
  const cpu = await mount(Canvas);
  expect(raw.map((_, x) => cpu.pixel(x))).toEqual(raw);
  const initialReadbackRouteCalls = gpuComposite.mock.calls.length;
  await cpu.update(() => state().toggleSoftProof());
  expect(proved.map((_, x) => cpu.pixel(x))).toEqual(proved);
  expect(gpuComposite.mock.calls).toHaveLength(initialReadbackRouteCalls);
  const expectedSummary = ready().summary;
  const submittedImages = () => [...cpu.contexts.values()].reduce((calls, context) => calls + context.putImageData.mock.calls.length, 0);
  const submissions = submittedImages();
  await cpu.update(() => state().setViewport({ panX: 10, panY: 10, zoom: 2, rotation: Math.PI / 2 }));
  expect(cpu.pixel(9, 11)).toEqual(proved[0]);
  expect(cpu.pixel(20, 20)).toEqual(p(43, 43, 43));
  expect(ready().summary).toEqual(expectedSummary);
  expect(submittedImages()).toBe(submissions);
  await cpu.update(() => { state().resetViewport(); state().selectRect({ x: 1, y: 0, w: 2, h: 1 }); });
  const overlay = cpu.context().stroke.mock.calls.length + cpu.context().strokeRect.mock.calls.length;
  expect(overlay).toBeGreaterThan(0);
  await cpu.update(() => state().toggleSelectionOverlay());
  expect(ready().summary).toEqual(expectedSummary);
  expect(cpu.context().stroke.mock.calls.length + cpu.context().strokeRect.mock.calls.length).toBe(overlay);

  const allocate = observeImageData();
  await cpu.resize(0, 0);
  expect(state().softProofPreview.kind).toBe('pending');
  expect(allocate.mock.calls.every(([w, h]) => w > 0 && h > 0)).toBe(true);
  for (const context of cpu.contexts.values()) {
    expect(context.putImageData.mock.calls.every(([image]) => image.width > 0 && image.height > 0)).toBe(true);
  }
  await cpu.resize(96, 96);
  expect(cpu.pixel()).toEqual(proved[0]);
  expect(ready().summary).toEqual(expectedSummary);
  // Only fail the next document-space display allocation, allowing the RGB recovery paint.
  const allocationError = vi.fn();
  allocate.mockImplementation((w, h) => {
    if (w !== 4 || h !== 1 || allocationError.mock.calls.length) return;
    allocationError();
    throw new RangeError('Fixture display allocation failed');
  });
  await cpu.update(() => state().setSoftProofSettings({ simulatePaperWhite: true }));
  expect(allocationError).toHaveBeenCalledTimes(1);
  expect(state().softProofPreview.kind).toBe('unavailable');
  expect(state().softProofPreview).not.toHaveProperty('summary');
  expect(cpu.pixel()).toEqual(raw[0]);
  await cpu.update(() => state().setSoftProofSettings({ simulatePaperWhite: false }));
  expect(ready().summary).toEqual(expectedSummary);
  expect(cpu.pixel()).toEqual(proved[0]);
  allocate.mockReset();
  await cpu.update(() => {
    const invalid = { ...state().doc, width: 0 };
    load(invalid);
    state().toggleSoftProof();
  });
  expect(state().softProofPreview.kind).toBe('unavailable');
  expect(state().softProofPreview).not.toHaveProperty('summary');

  // Fault-inject the existing compositor boundary for an inconsistent frame.
  const realComposite = composite;
  const broken = page('Short committed composite', 4, 1, repeated(cyan, 4));
  const mismatch = vi.fn();
  const compositeSpy = vi.spyOn(compositor, 'composite').mockImplementation((doc) => {
    const frame = realComposite(doc);
    if (doc.id !== broken.id || mismatch.mock.calls.length) return frame;
    mismatch();
    return { ...frame, data: frame.data.slice(0, -4) };
  });
  try {
    await cpu.update(() => { load(broken); state().toggleSoftProof(); });
    expect(mismatch).toHaveBeenCalledTimes(1);
    expect(state().softProofPreview.kind).toBe('unavailable');
    expect(state().softProofPreview).not.toHaveProperty('summary');
  } finally {
    compositeSpy.mockRestore();
  }
  await cpu.unmount();

  for (const edits of [0, 1, 2]) {
    load(maskedCanvasPage());
    const gpu = fakePresenter();
    const ui = await mount(Canvas);
    const visible = () => gpu.canvas.isConnected && gpu.canvas.style.display !== 'none';
    expect(visible()).toBe(true);
    expect(gpu.setDocument).toHaveBeenCalled();
    await ui.update(() => state().toggleSoftProof());
    expect(visible()).toBe(false);
    expect(proved.map((_, x) => ui.pixel(x))).toEqual(proved);
    for (const event of ['webglcontextlost', 'webglcontextrestored']) {
      await ui.update(() => gpu.canvas.dispatchEvent(new Event(event)));
      expect(visible()).toBe(false);
      expect(ui.pixel()).toEqual(proved[0]);
    }
    await ui.update(() => state().setSoftProofFlags({ enabled: false, tacWarning: true }));
    expect(visible()).toBe(false);
    expect(raw.map((_, x) => ui.pixel(x))).toEqual(raw);
    if (edits > 0) await ui.update(() => editPixel(p(255, 0, 0)));
    if (edits > 1) await ui.update(() => editPixel(black, 1, state().doc.layers[0]));
    const count = gpu.setDocument.mock.calls.length;
    if (edits === 2) gpu.setDocument.mockReturnValue(false);
    await ui.update(() => state().setSoftProofFlags({ tacWarning: false }));
    const firstSync = gpu.setDocument.mock.calls[count];
    expect(firstSync?.[0]).toBe(state().doc);
    expect(firstSync?.[1]).toBe(state().doc.activeLayerId);
    expect(firstSync?.[2]).toBeNull();
    expect(visible()).toBe(edits < 2);
    if (edits === 2) expect(ui.pixel(1)).toEqual(black);
    expect(gpu.readPixels).not.toHaveBeenCalled();
    for (const context of ui.contexts.values()) expect(context.getImageData).not.toHaveBeenCalled();
    expectOff();
    await ui.unmount();
  }
  browser.presenter = null;

  const multiply = page('Multiply', 1, 1, packed(cyan));
  multiply.layers[0].blendMode = 'multiply';
  multiply.layers.unshift(page('Multiply backing', 1, 1, packed(p(255, 128, 255))).layers[0]);
  load(multiply);
  const ui = await mount(Canvas);
  expect(ui.pixel()).toEqual(p(0, 128, 255));
  await ui.update(() => state().toggleSoftProof());
  expect(ui.pixel()).toEqual(p(5, 125, 245));
  await ui.update(() => {
    load({ ...multiply, layers: [...multiply.layers, { ...createAdjustmentLayer('invert'), id: 'invert-above-multiply' }] });
    state().toggleSoftProof();
  });
  expect(composite(state().doc).data).toEqual(packed(p(255, 127, 0)));
  expect(ui.pixel()).toEqual(p(250, 130, 10));

  await ui.update(() => {
    load(page('Transparent', 2, 1, packed(p(0, 255, 255, 128), p(25, 75, 125, 0))));
    state().setSoftProofFlags({ tacWarning: true });
  });
  expect(ui.pixel()).toEqual(p(127, 255, 255));
  expect(ui.pixel(1)).toEqual(white);
  expectSummary(ready().summary, builtinReference(composite(state().doc).data, defaultSettings, { ...off, tacWarning: true }).summary);
});

const start = { x: 16.5, y: 16.5, pressure: 1, t: 0, pointerType: 'mouse' } as const;
const end = { x: 20.5, y: 16.5, pressure: 1, t: 16, pointerType: 'mouse' } as const;
const strokePreset = settings({ warningColor: rgba(255, 0, 255) });
const interior = (16 * 64 + 16) * 4;
const activePixels = () => activeLayer(state().doc)!.pixels!;

function strokePage(water = false) {
  const doc = page('Stroke', 64, 64, repeated(water ? p(20, 80, 230) : clear, 64 ** 2));
  doc.layers.unshift(page('Stroke backing', 64, 64, repeated(white, 64 ** 2)).layers[0]);
  load(doc);
  state().setTool('brush');
  state().setPrimary(water ? rgba(250, 225, 20) : rgba(0, 255, 255));
  state().setBrush({
    shape: 'pixel', size: 8, opacity: water ? 0.5 : 1, flow: 1, pressureSize: false, pressureOpacity: false,
    spacing: 0.25, stabilizer: 0, postCorrection: 0, waterColor: water,
    ...(water && { waterColorMixMode: 'subtractive', waterColorAmount: 50, waterColorDensity: 50, waterColorStretch: 0 }),
  });
}

function replay() {
  state().beginStroke(start);
  state().extendStroke(end);
  state().endStroke();
}

function pointer(element: HTMLCanvasElement, type: string, x: number, y: number, predicted: readonly MouseEvent[] = []) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
  Object.defineProperties(event, {
    pointerId: { value: 1 }, pointerType: { value: 'mouse' },
    pressure: { value: 1 }, getPredictedEvents: { value: () => predicted },
    getCoalescedEvents: { value: () => [] },
  });
  element.dispatchEvent(event);
}

it('M3-3-12 live paint and erase are proofed before the single raw commit', async () => {
  strokePage();
  replay();
  const rawBrush = activePixels().slice();
  expect([...rawBrush.subarray(interior, interior + 4)]).toEqual(cyan);
  state().setTool('eraser');
  replay();
  const rawErase = activePixels().slice();
  strokePage();
  const blank = activePixels().slice();
  const ui = await mount(Canvas);
  await ui.update(() => { state().setSoftProofSettings(strokePreset); state().setSoftProofFlags({ ...proofOn, gamutWarning: true }); });
  await ui.update(() => { state().beginStroke(start); state().extendStroke(end); });
  expect(state().isStroking).toBe(true);
  expect(state().canUndo).toBe(false);
  expect(activePixels()).toEqual(blank);
  expect(ui.pixel(16, 16)).toEqual(magenta);
  expect(ready().summary.outOfGamutPixels).toBeGreaterThan(0);
  await ui.update(() => state().endStroke());
  expect(ui.pixel(16, 16)).toEqual(magenta);
  expect(activePixels()).toEqual(rawBrush);
  expect(state().canUndo).toBe(true);
  await ui.update(() => state().undo());
  expect(state().canUndo).toBe(false);
  expect(activePixels()).toEqual(blank);
  expect(ui.pixel(16, 16)).toEqual(white);
  await ui.update(() => state().redo());
  expect(activePixels()).toEqual(rawBrush);
  expect(ui.pixel(16, 16)).toEqual(magenta);

  await ui.update(() => { state().setTool('eraser'); state().beginStroke(start); state().extendStroke(end); });
  expect(ui.pixel(16, 16)).toEqual(white);
  expect(activePixels()).toEqual(rawBrush);
  await ui.update(() => state().endStroke());
  expect(activePixels()).toEqual(rawErase);
  expect(ui.pixel(16, 16)).toEqual(white);
  await ui.update(() => state().undo());
  expect(activePixels()).toEqual(rawBrush);

  await ui.update(() => {
    strokePage();
    state().setSoftProofSettings(strokePreset);
    state().setSoftProofFlags(allOn);
    state().selectRect({ x: 32, y: 0, w: 32, h: 64 });
    state().beginStroke(start);
    state().extendStroke(end);
  });
  expect(ui.pixel(16, 16)).toEqual(white);
  expect(ready().summary.outOfGamutPixels).toBe(0);
  await ui.update(() => state().endStroke());
  expect(activePixels()).toEqual(blank);

  // The replacement preview uses the base proof-off playback, measured at 305b751.
  await ui.update(() => { strokePage(true); replay(); });
  const waterReleased = composite(state().doc).data;
  expect([...waterReleased.subarray(interior, interior + 4)]).toEqual(p(24, 113, 202));
  const waterExpected = builtinReference(waterReleased, defaultSettings, proofOn);
  expect([...waterExpected.displayRgba.subarray(interior, interior + 4)]).toEqual(p(28, 111, 195));
  await ui.update(() => { strokePage(true); state().toggleSoftProof(); });
  const blue = activePixels().slice();
  await ui.update(() => { state().beginStroke(start); state().extendStroke(end); });
  expect(ui.pixel(16, 16)).toEqual(p(28, 111, 195));
  expect(activePixels()).toEqual(blue);
  expect(state().canUndo).toBe(false);
  await ui.update(() => state().endStroke());
  expect(composite(state().doc).data).toEqual(waterReleased);
  expect(ui.pixel(16, 16)).toEqual(p(28, 111, 195));

  await ui.update(() => strokePage());
  const layers = state().doc.layers;
  const references = layers.map((layer) => layer.pixels);
  await ui.update(() => { state().beginStroke(start); state().extendStroke(start); });
  for (const change of [
    () => state().toggleSoftProof(),
    () => state().setSoftProofFlags({ gamutWarning: true }),
    () => state().setSoftProofSettings(strokePreset),
  ]) {
    await ui.update(() => { change(); state().extendStroke(start); });
    expect(state().isStroking).toBe(true);
    expect(state().doc.layers).toBe(layers);
    state().doc.layers.forEach((layer, i) => expect(layer.pixels).toBe(references[i]));
    expect(activePixels()).toEqual(blank);
  }
  await ui.update(() => { state().extendStroke(end); state().endStroke(); });
  expect(activePixels()).toEqual(rawBrush);
  expect(ui.pixel(16, 16)).toEqual(magenta);
  await ui.update(() => state().undo());
  expect(activePixels()).toEqual(blank);
  expect(state().canUndo).toBe(false);
  expect(state().canRedo).toBe(true);

  await ui.update(() => {
    strokePage();
    state().setSoftProofSettings(strokePreset);
    state().setSoftProofFlags(allOn);
  });
  await ui.update(() => pointer(ui.canvas(), 'pointerdown', 16.5, 16.5));
  const predicted = new MouseEvent('pointermove', { clientX: 44, clientY: 16.5 });
  await ui.update(() => pointer(ui.canvas(), 'pointermove', 20.5, 16.5, [predicted]));
  expect(ui.pixel(16, 16)).toEqual(magenta);
  expect(ui.pixel(39, 16)).toEqual(white);
  expect(ui.context().lineTo).not.toHaveBeenCalledWith(44, 16.5);
  await ui.update(() => pointer(ui.canvas(), 'pointerup', 20.5, 16.5));
  expect(activePixels()).toEqual(rawBrush);
});

it('M3-3-13 eyedropper and history remain tied to raw active-layer RGB', async () => {
  const doc = page('Eyedropper', 4, 3, repeated(clear, 12));
  doc.layers[0].pixels!.set(packed(p(0, 255, 255, 128), p(25, 75, 125, 0)), 5 * 4);
  doc.layers.unshift(page('Eye backing', 4, 3, repeated(white, 12)).layers[0]);
  load(doc);
  state().setTool('eyedropper');
  state().setSoftProofSettings({ ...strokePreset, gamutThreshold: 0 });
  state().setSoftProofFlags(allOn);
  const ui = await mount(Canvas, FileMenus);
  expect(ui.pixel(1, 1)).toEqual(magenta);
  await ui.update(() => {
    pointer(ui.canvas(), 'pointerdown', 1.2, 1.2);
    pointer(ui.canvas(), 'pointerup', 1.2, 1.2);
  });
  expect(state().primary).toEqual(rgba(0, 255, 255));
  await ui.update(() => state().pickColorAt(2.5, 1.1));
  expect(state().primary).toEqual(rgba(25, 75, 125));
  await ui.update(() => state().pickColorAt(100, -1));
  expect(state().primary).toEqual(rgba(25, 75, 125));

  await ui.update(() => { editPixel(p(120, 80, 40), 0); state().undo(); });
  markDocumentSaved();
  const previous = { bytes: activePixels().slice(), refs: state().doc.layers.map((layer) => layer.pixels), revisions: revisions(),
    json: state().saveProjectJson(), flags: [state().canUndo, state().canRedo], primary: state().primary, brush: state().brush };
  expect(previous.flags).toEqual([false, true]);
  const recorder = new TimelapseRecorder();
  const stop = startTimelapseCapture(recorder, vi.fn());
  disposers.push(stop);
  const frames = recorder.frameCount;
  const custom = await iccHandle();
  await ui.update(() => {
    state().toggleSoftProof();
    state().setSoftProofFlags({ gamutWarning: false });
    state().setSoftProofCustomIcc(custom);
  });
  expect(ready().target).toBe('builtin-fallback');
  await ui.update(() => state().setSoftProofCustomIcc(null));
  expect(ready().target).toBe('builtin');
  expect(activePixels()).toEqual(previous.bytes);
  state().doc.layers.forEach((layer, i) => expect(layer.pixels).toBe(previous.refs[i]));
  expect(revisions()).toEqual(previous.revisions);
  expect([state().canUndo, state().canRedo]).toEqual(previous.flags);
  expect(state().saveProjectJson()).toBe(previous.json);
  expect([state().primary, state().brush]).toEqual([previous.primary, previous.brush]);
  expect(recorder.frameCount).toBe(frames);
  expect(isDocumentDirty()).toBe(false);

  await ui.update(() => state().setSoftProofSettings({ gamutThreshold: 7, profileId: 'FOGRA39' }));
  expect(state().saveProjectJson()).not.toBe(previous.json);
  expect(isDocumentDirty()).toBe(true);
  expect(revisions()).toEqual(previous.revisions);
  expect([state().canUndo, state().canRedo]).toEqual(previous.flags);
  expect(recorder.frameCount).toBe(frames);
  const intermediate = documentSaveSnapshot(state());
  await ui.update(() => state().setSoftProofSettings({ gamutThreshold: 8 }));
  commitDocumentSave(intermediate);
  expect(isDocumentDirty()).toBe(true);
  await ui.update(() => state().setSoftProofSettings({ gamutThreshold: 7 }));
  expect(isDocumentDirty()).toBe(false);
  const current = { ...switches(), profileId: 'FOGRA39', gamutThreshold: 7 };
  await ui.update(() => state().redo());
  expect([...activePixels().subarray(0, 4)]).toEqual(p(120, 80, 40));
  expect(state().softProof).toMatchObject(current);
  await ui.update(() => keyboard(ui.canvas(), 'z', { ctrlKey: true }));
  expect(activePixels()).toEqual(previous.bytes);
  expect(state().softProof).toMatchObject(current);
  const count = state().doc.layers.length;
  await ui.update(() => state().addLayer());
  expect(state().doc.layers.length).toBe(count + 1);
  await ui.update(() => state().undo());
  expect(state().doc.layers.length).toBe(count);
  expect(state().softProof).toMatchObject(current);
  await ui.update(() => state().redo());
  expect(state().doc.layers.length).toBe(count + 1);
  expect(state().softProof).toMatchObject(current);
});

it('M3-3-14 page and frame changes discard stale proof work', async () => {
  const aPreset = settings({ profileId: 'FOGRA39' });
  const bPreset = settings({ profileId: 'JapanColor2002Newspaper' });
  const a = page('First proof page', 1, 1, packed(cyan), aPreset);
  const b = page('Second proof page', 1, 1, packed(white), bPreset);
  await state().loadDocumentAsync(Promise.resolve(book([a, b])));
  const custom = await iccHandle();
  state().setSoftProofCustomIcc(custom);
  state().setSoftProofFlags(allOn);
  const ui = await mount(Canvas, StatusBar);
  expect(ui.pixel()).toEqual(p(194, 61, 255));
  const aResult = ready();
  expect(aResult.key).toEqual(keyForCurrentFrame());
  const unchanged = state().softProof.revision;
  await ui.update(() => {
    state().setSoftProofSettings({ ...aPreset });
    state().setSoftProofFlags({ ...allOn });
    state().setSoftProofFlags({ enabled: undefined, gamutWarning: 'false' } as unknown as Partial<SoftProofFlags>);
    state().setSoftProofCustomIcc(custom);
    state().publishSoftProofPreview({ kind: 'off' });
    expect(state().softProofPreview).toBe(aResult);
    state().publishSoftProofPreview({ ...aResult, summary: { ...aResult.summary } });
  });
  expect(state().softProof.revision).toBe(unchanged);
  expect(state().softProofPreview).toBe(aResult);
  await ui.update(() => state().publishSoftProofPreview({ kind: 'pending', key: aResult.key }));
  expect(indicator()?.textContent).toContain('準備中');
  await ui.update(() => state().selectPage(b.id));
  expectOff(bPreset);
  expect(state().softProof.revision).toBe(unchanged + 1);
  await ui.update(() => state().publishSoftProofPreview(aResult));
  expectOff(bPreset);
  expect(ui.pixel()).toEqual(white);
  expect(indicator()).toBeNull();

  await ui.update(() => state().setSoftProofFlags({ gamutWarning: true }));
  const whiteReady = ready();
  expect(whiteReady.summary).toEqual(summary(0, 0, 1, 0));
  expect(ui.pixel()).toEqual(white);
  const priorSession = state().pageSession;
  await ui.update(() => load({ ...b, layers: b.layers.map((layer) => ({ ...layer, pixels: packed(cyan) })) }));
  expect(state().pageSession).not.toBe(priorSession);
  expect(state().doc.id).toBe(whiteReady.key.docId);
  expectOff(bPreset);
  await ui.update(() => { state().setSoftProofFlags(allOn); state().publishSoftProofPreview(whiteReady); });
  expect(ready().summary.outOfGamutPixels).toBe(1);
  expect(ready().key.pageSession).toBe(state().pageSession);

  await ui.update(() => {
    state().captureCurrentFrame();
    state().addAnimFrame();
    editPixel(white);
    state().captureCurrentFrame();
  });
  const secondFrame = ready();
  expect(secondFrame.summary).toEqual(summary(0, 0, 1, 0));
  await ui.update(() => { state().gotoAnimFrame(0); state().publishSoftProofPreview(secondFrame); });
  expect(ready().key.frameId).not.toBe(secondFrame.key.frameId);
  expect(ready().summary.outOfGamutPixels).toBe(1);
  expect(ui.pixel()).toEqual(p(194, 61, 255));
  expect(state().softProof).toMatchObject({ ...bPreset, ...allOn });
  const pending = ready();
  await ui.update(() => { state().setSoftProofFlags(off); state().publishSoftProofPreview(pending); });
  expectOff(bPreset);
  expect(ui.pixel()).toEqual(cyan);

  // Unmount before the scheduled paint can publish the next generation.
  const publications: SoftProofPreview[] = [];
  const stop = useStore.subscribe((next, previous) => {
    const preview = (next as AppState & SoftProofSlice).softProofPreview;
    if (preview !== (previous as AppState & SoftProofSlice).softProofPreview) publications.push(preview);
  });
  disposers.push(stop);
  await act(async () => { state().setSoftProofFlags(allOn); });
  const queued = ui.queuedFrames();
  publications.length = 0;
  await ui.unmount();
  await act(async () => {
    for (const callback of queued) callback(160);
    await vi.dynamicImportSettled();
  });
  expect(publications.find((publication) => publication.kind === 'ready')).toBeUndefined();
});

type FileReadAttempt = ReturnType<typeof deferred<ArrayBuffer>>;
const fileReads = new WeakMap<Blob, FileReadAttempt>();

function fileAttempt(bytes: Uint8Array, name: string, size?: number | null) {
  const pending = deferred<ArrayBuffer>();
  void pending.promise.catch(() => {});
  const buffer = Uint8Array.from(bytes).buffer;
  const file = new File([buffer], name, { type: 'application/vnd.iccprofile' });
  const read = vi.fn(() => pending.promise);
  fileReads.set(file, pending);
  const slice = vi.fn((start?: number, end?: number) => {
    const part = Blob.prototype.slice.call(file, start, end);
    fileReads.set(part, pending);
    Object.defineProperty(part, 'arrayBuffer', { value: read });
    return part;
  });
  Object.defineProperties(file, {
    size: { value: size === null ? undefined : size ?? buffer.byteLength },
    arrayBuffer: { value: read },
    slice: { value: slice },
  });
  return { file, buffer, read, slice, pending };
}

it('M3-3-15 ICC import UI handles errors, clearing and competing requests', async () => {
  const nativeRead = FileReader.prototype.readAsArrayBuffer;
  vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader, file) {
    const attempt = fileReads.get(file);
    if (!attempt) return nativeRead.call(this, file);
    void attempt.promise.then((result) => {
      Object.defineProperty(this, 'result', { value: result });
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    }, (error: Error) => {
      Object.defineProperty(this, 'error', { value: error });
      this.dispatchEvent(new Event('error'));
      this.dispatchEvent(new Event('loadend'));
    });
  });
  load(page('ICC import', 1, 1, packed(p(255, 0, 0))));
  state().toggleSoftProof();
  const ui = await mount(FileMenus, Canvas, StatusBar);
  await openSettings(ui);
  const pick = () => button(dialog(), 'ICCプロファイルを読み込む');
  const clearIcc = () => button(dialog(), 'ICCを解除');
  type Attempt = ReturnType<typeof fileAttempt>;
  const begin = async (attempt?: Attempt) => {
    const request = deferred<Awaited<ReturnType<typeof pickFile>>>();
    vi.mocked(pickFile).mockReturnValueOnce(request.promise);
    let input: HTMLInputElement | undefined;
    const originalClick = HTMLInputElement.prototype.click;
    const spy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      if (this.type === 'file') input = this;
      else originalClick.call(this);
    });
    try {
      await ui.update(() => pick().click());
    } finally {
      spy.mockRestore();
    }
    if (!input && !vi.mocked(pickFile).mock.calls.length) {
      input = document.querySelector<HTMLInputElement>('input[type="file"][accept*=".icc"]') ?? undefined;
    }
    if (input) {
      vi.mocked(pickFile).mockReset();
      expect(input.accept).toContain('.icc');
      expect(input.accept).toContain('.icm');
      const chooser = input;
      await ui.update(() => {
        Object.defineProperty(chooser, 'files', { configurable: true, value: attempt ? [attempt.file] : [] });
        chooser.dispatchEvent(new Event(attempt ? 'change' : 'cancel', { bubbles: true }));
      });
    } else {
      expect(pickFile).toHaveBeenLastCalledWith(expect.stringMatching(/\.icc.*\.icm|\.icm.*\.icc/));
    }
    return {
      async resolve() {
        if (attempt) attempt.pending.finish(attempt.buffer);
        await ui.update(() => {
          request.finish(attempt ? { buffer: attempt.buffer, name: attempt.file.name, file: attempt.file } as NonNullable<Awaited<ReturnType<typeof pickFile>>> : null);
        });
      },
      async reject() {
        const error = new Error('Local read failed');
        if (input) attempt?.pending.fail(error);
        else request.fail(error);
        await ui.update();
      },
    };
  };
  const finish = async (attempt?: Attempt) => { await (await begin(attempt)).resolve(); };
  expect(clearIcc().disabled).toBe(true);
  await finish(fileAttempt(icc(), '日本語.icc'));
  expect(state().softProof.customIccName).toBe('日本語');
  expect(dialog().textContent).toContain('日本語');
  expect(dialog().textContent).toContain('ICC未対応のため内蔵プロファイルで表示');
  expect(ready().target).toBe('builtin-fallback');
  expect(ui.pixel()).toEqual([...builtinReference(packed(p(255, 0, 0)), defaultSettings, proofOn).displayRgba]);
  const original = state().softProof.customIcc;
  const oversized = fileAttempt(new Uint8Array(4_194_305), 'huge.icc', 4_194_305);
  const corrupt = icc();
  corrupt[36] = 0;
  for (const attempt of [oversized, fileAttempt(corrupt, 'bad.icc')]) {
    await finish(attempt);
    expect(dialog().querySelector('[role="alert"]')?.textContent?.trim()).toBeTruthy();
    expect(state().softProof.customIcc).toBe(original);
    expect(pick().disabled).toBe(false);
  }
  expect(oversized.read).not.toHaveBeenCalled();
  expect(oversized.slice).not.toHaveBeenCalled();
  await finish();
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(state().softProof.customIcc).toBe(original);
  await (await begin(fileAttempt(icc(), 'read-failed.icc'))).reject();
  expect(dialog().querySelector('[role="alert"]')?.textContent?.trim()).toBeTruthy();
  expect(state().softProof.customIcc).toBe(original);

  const old = await begin(fileAttempt(icc('RGB ', 'XYZ ', 4, rgbTags()), 'old.icc'));
  const recent = await begin(fileAttempt(cmykIcc(), 'Recent <CMYK>.icm'));
  await recent.resolve();
  await old.resolve();
  expect(state().softProof.customIccName).toBe('Recent CMYK');
  expect(ready().target).toBe('icc-cmyk');
  const superseded = await begin(fileAttempt(icc(), 'cancelled-old.icc'));
  await finish();
  await superseded.resolve();
  expect(state().softProof.customIccName).toBe('Recent CMYK');

  for (const invalidate of [
    () => clearIcc().click(),
    () => button(dialog(), '閉じる').click(),
    () => state().loadDocument({ ...state().doc }),
  ]) {
    const beforeAttempt = state().softProof.customIcc;
    const delayed = await begin(fileAttempt(icc(), 'discarded.icc'));
    expect(clearIcc().disabled).toBe(false);
    await ui.update(invalidate);
    const afterInvalidation = state().softProof.customIcc;
    await delayed.resolve();
    expect(state().softProof.customIcc).toBe(afterInvalidation);
    expect(state().softProof.customIccName).not.toBe('discarded');
    if (!isModalOpen()) {
      expect(afterInvalidation).toBe(beforeAttempt);
      await openSettings(ui);
    }
  }
  expectOff();
  const text = ' <img data-proof-probe="1"> & "校正" ';
  const noSize = fileAttempt(icc('RGB ', 'XYZ ', 4, [...rgbTags(), description(text, true)]), 'real.icc', null);
  await finish(noSize);
  expect(noSize.slice.mock.calls).toEqual([[0, 4_194_305]]);
  expect(state().softProof.customIccName).toBe('img data-proof-probe="1" & "校正"');
  expect(dialog().textContent).toContain('img data-proof-probe="1" & "校正"');
  expect(dialog().querySelector('[data-proof-probe]')).toBeNull();
  expect(switches()).toEqual(off);
  await ui.update(() => state().toggleSoftProof());
  expect(ready().target).toBe('icc-rgb');
  expect(ui.pixel()).toEqual(p(173, 118, 0));
});

const printPreset = settings({
  profileId: 'FOGRA39', intent: 'absolute-colorimetric', simulateBlackPoint: true,
  gamutThreshold: 0.25, warningColor: rgba(13, 147, 99, 0),
});
const hostilePreset = JSON.parse(`{
  "profileId":"__proto__","intent":"saturation","simulatePaperWhite":"true","simulateBlackPoint":true,
  "gamutThreshold":-1,"warningColor":{"r":4,"g":0,"b":0,"a":500},"pixels":"%%%","mask":"%%%",
  "enabled":true,"customIccName":"untrusted","__proto__":{"softProofPolluted":true}
}`);
const repairedPreset = settings({ intent: 'saturation', simulateBlackPoint: true });

function expectSerializedPreset(record: Record<string, unknown>, preset: SoftProofSettings) {
  const value = record.softProofSettings as SoftProofSettings;
  expect(value).toEqual(preset);
  expect(Object.keys(value)).toEqual(Object.keys(defaultSettings));
  expect(Object.keys(value.warningColor)).toEqual(['r', 'g', 'b', 'a']);
  expect(Object.values(value.warningColor).every((channel) => typeof channel === 'number')).toBe(true);
}

it('M3-3-16 JSON persists per-page presets and safely repairs only the optional field', async () => {
  const print = page('Print', 4, 1, E, undefined, 254);
  Object.assign(print, { colorProfile: 'Existing Interop Profile' });
  print.layers[0].mask = Uint8ClampedArray.of(255, 255, 255, 255);
  const untouched = serializeProject(print);
  const oldBook = serializePaintBook(book([print]));
  // Full-file digests captured for these fixed IDs at base 305b751.
  expect(digest(serializeProject(deserializeProject(untouched)))).toBe('0062fa54d41e8a51c5bbb47f40dbce36859bdd58b3b12b591de402a23f6fe59e');
  expect(digest(serializePaintBook(deserializePaintBook(oldBook)))).toBe('6d331398e28eb4a56d80705504ec2d7d002d7ecdfb3c160cd97ad8fb2ecd116e');
  expect(JSON.parse(untouched)).not.toHaveProperty('softProofSettings');
  expect(JSON.parse(serializeProject({ ...print, softProofSettings: settings() } as ProofDocument))).not.toHaveProperty('softProofSettings');
  expect(deserializeProject(untouched)).not.toHaveProperty('softProofSettings');
  expect(deserializePaintBook(untouched).pages).toHaveLength(1);

  const configured = { ...print, softProofSettings: printPreset };
  const other = page('Other page', 4, 1, E, bSettings);
  const singleJson = serializeProject(configured);
  const multipleJson = serializePaintBook(book([configured, other]));
  const multiple = JSON.parse(multipleJson);
  expect(JSON.parse(singleJson).version).toBe(1);
  expect(multiple.version).toBe(2);
  for (const value of [JSON.parse(singleJson), multiple.pages[0]]) {
    expect(value.version).toBe(1);
    expect(Object.keys(value).slice(-1)).toEqual(['softProofSettings']);
    expectSerializedPreset(value, printPreset);
  }
  expectSerializedPreset(multiple.pages[1], bSettings);
  for (const restored of [deserializeProject(singleJson), deserializePaintBook(multipleJson).pages[0]]) {
    expect(storedPreset(restored)).toEqual(printPreset);
    expect(restored.colorProfile).toBe('Existing Interop Profile');
    expect(restored.layers[0].pixels).toEqual(E);
    expect(restored.layers[0].mask).toEqual(print.layers[0].mask);
  }
  expect(configured.softProofSettings).toBe(printPreset);
  expect(configured.layers).toBe(print.layers);
  expect(print.layers[0].pixels).toEqual(E);

  const onRepair = vi.fn();
  multiple.pages[1].softProofSettings = hostilePreset;
  const safe = deserializePaintBook(JSON.stringify(multiple), onRepair);
  expect(storedPreset(safe.pages[0])).toEqual(printPreset);
  expect(storedPreset(safe.pages[1])).toEqual(repairedPreset);
  expect(onRepair).not.toHaveBeenCalled();
  expect(Object.prototype).not.toHaveProperty('softProofPolluted');
  for (const field of ['[]', 'null', '{"gamutThreshold":1e999}']) {
    const object = `${untouched.slice(0, -1)},"softProofSettings":${field}}`;
    const decoded = deserializeProject(object, onRepair);
    expect(serializeProject(decoded)).toBe(untouched);
  }
  for (const metadata of [hostilePreset, printPreset]) {
    const invalid = JSON.parse(untouched);
    invalid.layers[0].pixels = '%%%';
    invalid.softProofSettings = metadata;
    expect(() => deserializeProject(JSON.stringify(invalid), onRepair)).toThrow();
    expect(() => deserializePaintBook(JSON.stringify({ ...multiple, pages: [multiple.pages[0], { ...invalid, id: other.id }] }), onRepair)).toThrow();
  }
  expect(onRepair).not.toHaveBeenCalled();

  state().loadBookJson(multipleJson);
  expect(state().doc).toBe(state().project.pages[0]);
  expectOff(printPreset);
  const before = state();
  const beforeRevisions = revisions();
  const published: AppState[] = [];
  const unsubscribe = useStore.subscribe((next) => published.push(next));
  try {
    state().setSoftProofSettings({ gamutThreshold: 6.5 });
  } finally {
    unsubscribe();
  }
  expect(published.every((next) => next.doc === next.project.pages[0])).toBe(true);
  expect(state().doc).toBe(state().project.pages[0]);
  expect(state().doc).not.toBe(before.doc);
  expect(state().doc.layers).toBe(before.doc.layers);
  expect(state().project.pages[1]).toBe(before.project.pages[1]);
  expect(revisions()).toEqual(beforeRevisions);
  state().setSoftProofFlags(allOn);
  const counterfeit = { name: 'store accepts the handle as given', colorSpace: 'RGB' } as const;
  state().setSoftProofCustomIcc(counterfeit);
  expect(state().softProof.customIcc).toBe(counterfeit);
  expect(state().softProof.customIccName).toBe(counterfeit.name);
  const custom = await iccHandle(icc(), 'private-name.icc');
  state().setSoftProofCustomIcc(custom);
  const color = rgba(4, 3, 2, 1);
  const revision = state().softProof.revision;
  state().setSoftProofSettings({ profileId: 'SWOPv2', gamutThreshold: NaN, warningColor: color, simulateBlackPoint: undefined });
  expect(state().softProof).toMatchObject({ profileId: 'SWOPv2', gamutThreshold: 6.5, simulateBlackPoint: true, warningColor: color, revision: revision + 1 });
  expect(state().softProof.customIcc).toBe(custom);
  expect(state().softProof.warningColor).not.toBe(color);
  expect(state().saveBookJson()).not.toMatch(/private-name|customIcc|gamutWarning|warningMask|maxObservedTac/);

  state().addPage({ width: 4, height: 1, name: 'Fresh page' });
  expectOff();
  state().selectPage(configured.id);
  expectOff(settings({ ...printPreset, profileId: 'SWOPv2', gamutThreshold: 6.5, warningColor: color }));
  state().setSoftProofCustomIcc(custom);
  state().setSoftProofFlags(allOn);
  const workspace = state().project;
  const source = state().doc;
  const copied = { ...source, id: 'Copied page', name: 'Copied page', layers: source.layers.map((layer) =>
    ({ ...layer, id: `copy-${layer.id}`, pixels: layer.pixels?.slice(), mask: layer.mask?.slice() })),
    activeLayerId: `copy-${source.activeLayerId}` };
  expect(await state().loadDocumentAsync(Promise.resolve({ ...workspace, pages: [...workspace.pages, copied], activePageId: copied.id }))).toBe(true);
  expect(state().doc.id).toBe(copied.id);
  expectOff(storedPreset(source));

  resetWorkspaceTabsForTest();
  disposers.push(resetWorkspaceTabsForTest);
  const originalTab = getActiveTabId();
  state().setSoftProofFlags(allOn);
  state().setSoftProofCustomIcc(custom);
  const otherTab = openNewTab({ width: 4, height: 1, name: 'Fresh tab' });
  expect(otherTab).not.toBeNull();
  expectOff();
  expect(switchToTab(originalTab!)).toBe(true);
  expectOff(storedPreset(source));
  state().setSoftProofFlags(allOn);
  state().newDocument(4, 1, 'Fresh document');
  expectOff();
  markDocumentSaved();
  state().setSoftProofSettings(defaultSettings);
  expect(isDocumentDirty()).toBe(false);
  state().setSoftProofFlags(allOn);
  state().setSoftProofCustomIcc(custom);
  state().loadProjectJson(untouched);
  expectOff();
});

it('M3-3-17 ZIP hitbook carries the preset without altering tile identity', async () => {
  const pages = [page('A', 4, 1, E, printPreset), page('B', 4, 1, E, bSettings)];
  const project = book(pages, 1);
  const output = serializeHitbook(project, { revision: 1 });
  const omit = ({ softProofSettings: _, ...doc }: ProofDocument) => doc;
  const original = serializeHitbook({ ...project, pages: pages.map(omit) }, { revision: 1 });
  const explicitDefaults = serializeHitbook({ ...project, pages: pages.map((doc) => ({ ...doc, softProofSettings: settings() })) }, { revision: 1 });
  const entries = readZip64(output.archive);
  const previous = readZip64(original.archive);
  const defaultEntries = readZip64(explicitDefaults.archive);
  expect(output.manifest).toMatchObject({ version: 3, revision: 1, activePageId: 'B' });
  const chunks = (archive: ReturnType<typeof readZip64>) => [...archive].filter(([name]) => name.startsWith('chunks/'));
  expect(chunks(entries).length).toBeGreaterThan(0);
  expect(chunks(entries)).toEqual(chunks(previous));
  expect(output.uniqueChunkCount).toBe(original.uniqueChunkCount);
  for (const doc of pages) {
    const descriptor = `pages/${doc.id}.json`;
    expectSerializedPreset(JSON.parse(decoder.decode(entries.get(descriptor)!.data)), doc.softProofSettings!);
    expect(JSON.parse(decoder.decode(defaultEntries.get(descriptor)!.data))).not.toHaveProperty('softProofSettings');
  }
  const restored = deserializeHitbook(output.archive);
  expect(restored.book.activePageId).toBe('B');
  expect(restored.damagedPages).toEqual([]);
  expect(restored.uniqueChunkCount).toBe(output.uniqueChunkCount);
  restored.book.pages.forEach((doc, i) => {
    expect(storedPreset(doc)).toEqual(pages[i].softProofSettings);
    expect(doc.layers[0].pixels).toEqual(E);
  });
  const malformed = writeZip64([...entries.values()].map((entry) => entry.name === 'pages/A.json' ? {
    ...entry, data: encoder.encode(JSON.stringify({ ...JSON.parse(decoder.decode(entry.data)), softProofSettings: hostilePreset })),
  } : entry));
  const repaired = deserializeHitbook(malformed);
  expect(storedPreset(repaired.book.pages[0])).toEqual(repairedPreset);
  expect(storedPreset(repaired.book.pages[1])).toEqual(bSettings);
  expect(repaired.damagedPages).toEqual([]);
  const chunk = chunks(entries)[0][0];
  const damaged = deserializeHitbook(writeZip64([...entries.values()].filter((entry) => entry.name !== chunk)));
  expect(damaged.damagedPages.map((report) => report.pageId)).toEqual(['A', 'B']);
  expect(damaged.damagedPages.every((report) => report.reason === 'missing tile chunk')).toBe(true);

  const storage = createMemoryAtomicStorage();
  expect(await saveHitbookAtomic(project, 1, storage)).toMatchObject({ status: 'saved-opfs' });
  const recovered = await loadHitbookAtomic(project.id, storage);
  expect(recovered?.book.pages.map(storedPreset)).toEqual([printPreset, bSettings]);
  const fromArchive = openAnyProject(output.archive);
  expect(fromArchive.format).toBe('v3-hitbook');
  await state().loadDocumentAsync(Promise.resolve(fromArchive.book));
  expectOff(bSettings);
  state().setSoftProofFlags(allOn);
  state().setSoftProofCustomIcc(await iccHandle());
  await state().loadDocumentAsync(Promise.resolve(recovered!.book));
  expectOff(bSettings);
});

function pdfSource(id = 'Print', bleedMm = 0): PdfPageSource {
  return {
    id, widthPx: 4, heightPx: 257, dpi: 300, bleedMm, includeCropMarks: false,
    renderBand: vi.fn((_y: number, rows: number) => repeated(E, rows)),
  };
}

function imagesInPdf(bytes: Uint8Array) {
  // Latin-1 keeps a one-to-one correspondence between string offsets and byte offsets.
  const text = Buffer.from(bytes).toString('latin1');
  const header = /<< \/Type \/XObject \/Subtype \/Image \/Width (\d+) \/Height (\d+) \/ColorSpace \/(DeviceCMYK|DeviceRGB) \/BitsPerComponent 8 \/Length (\d+) >>\nstream\n/g;
  const images = [];
  for (let match = header.exec(text); match; match = header.exec(text)) {
    const [, w, h, space, length] = match;
    const end = header.lastIndex + Number(length);
    expect(text.slice(end, end + 10)).toBe('\nendstream');
    images.push({ width: Number(w), height: Number(h), space, data: bytes.slice(header.lastIndex, end) });
    header.lastIndex = end;
  }
  expect(images.length).toBeGreaterThan(0);
  return images;
}

const pdfMock = vi.mocked(exportStreamingPdf);
const downloads = vi.mocked(downloadBlob);
const invalidProfile = 'toString' as SoftProofSettings['profileId'];

async function blobBytes(blob: Parameters<typeof downloadBlob>[0]): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolveBytes, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolveBytes(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob as Blob);
  });
}

async function clickDock(ui: Ui, label: string) {
  await ui.update(() => button(ui.container, label).click());
}

it('M3-3-18 streaming DeviceCMYK PDF honors profile precedence and legacy bytes', async () => {
  const noOptions = exportStreamingPdf([pdfSource()]);
  expect(digest(noOptions.bytes)).toBe('3e16f939736b73043f43b6e6ba95513bb06fef80b3702d876ead341f02f02418');
  const checkBands = (bytes: Uint8Array, expected: Uint8Array, maxTac: number) => {
    const images = imagesInPdf(bytes);
    expect(images.map(({ width, height, space }) => [width, height, space])).toEqual([[4, 256, 'DeviceCMYK'], [4, 1, 'DeviceCMYK']]);
    for (const { data, height } of images) {
      expect(data.length).toBe(16 * height);
      for (let i = 0; i < data.length; i += 16) expect(data.subarray(i, i + 16)).toEqual(expected);
      for (let i = 0; i < data.length; i += 4) {
        expect(data[i] + data[i + 1] + data[i + 2] + data[i + 3]).toBeLessThanOrEqual(Math.floor(maxTac * 255));
      }
    }
  };
  for (const profile of profileIds) {
    const source = pdfSource();
    const options = { colorSpace: 'cmyk', profile, maxTac: 0.1 } as const;
    const result = exportStreamingPdf([source], options);
    expect(vi.mocked(source.renderBand).mock.calls).toEqual([[0, 256], [256, 1]]);
    checkBands(result.bytes, deviceE(profile), profiles[profile].maxTac);
  }
  for (const profile of [undefined, invalidProfile]) {
    const opts = { colorSpace: 'cmyk', profile, maxTac: 2.4 } as const;
    checkBands(exportStreamingPdf([pdfSource()], opts).bytes, deviceE('legacy'), 2.4);
  }
  const rgbOptions = { colorSpace: 'rgb', profile: 'FOGRA39', maxTac: 0.1 } as const;
  expect(exportStreamingPdf([pdfSource()], rgbOptions).bytes).toEqual(noOptions.bytes);

  const bleedOptions = { colorSpace: 'cmyk', profile: 'JapanColor2002Newspaper' } as const;
  const expected = deviceE(bleedOptions.profile);
  const bleed = imagesInPdf(exportStreamingPdf([pdfSource('bleed', 3)], bleedOptions).bytes);
  expect(bleed.map(({ width, height }) => [width, height])).toEqual([
    [4, 256], [1, 256], [1, 256], [4, 1], [1, 1], [1, 1],
    [4, 1], [1, 1], [1, 1], [4, 1], [1, 1], [1, 1],
  ]);
  const bleedRows = [expected, expected.subarray(0, 4), expected.subarray(12)];
  for (const [index, image] of bleed.entries()) {
    const source = bleedRows[index % 3];
    expect(image.data).toEqual(Uint8Array.from(repeated(source, image.height)));
    expect(image.space).toBe('DeviceCMYK');
  }
  const progress = vi.fn();
  const result = exportStreamingPdf([pdfSource('a'), pdfSource('b')], { ...bleedOptions, onPageProgress: progress });
  expect(progress.mock.calls).toEqual([[1, 2], [2, 2]]);
  expect(result.pageCount).toBe(2);
  expect(result.maxConcurrentExpandedPages).toBeLessThanOrEqual(1);
  const abort = new AbortController();
  const neverRead = pdfSource('unvisited');
  expect(() => exportStreamingPdf([pdfSource('first'), neverRead], {
    ...bleedOptions, signal: abort.signal, onPageProgress: () => abort.abort(),
  })).toThrow('PDF_EXPORT_CANCELLED');
  expect(neverRead.renderBand).not.toHaveBeenCalled();

  const pages = [page('PDF A', 4, 1, E, printPreset), page('PDF B', 4, 1, E, bSettings)];
  await state().loadDocumentAsync(Promise.resolve(book(pages, 1)));
  state().setSoftProofFlags(allOn);
  state().setSoftProofSettings({ warningColor: rgba(255, 0, 255) });
  state().setSoftProofCustomIcc(await iccHandle(cmykIcc()));
  const ui = await mount(ExStudioDock);
  await clickDock(ui, '作品/コマ');
  const cmyk = control(ui.container, 'CMYK PDF');
  const runExport = async (space: 'CMYK' | 'RGB', change?: () => void) => {
    pdfMock.mockClear();
    downloads.mockClear();
    await ui.update(() => {
      button(ui.container, `印刷PDF (${space}) 書出`).click();
      change?.();
    });
    expect(pdfMock).toHaveBeenCalledTimes(1);
    expect(downloads).toHaveBeenCalledTimes(1);
    return pdfMock.mock.calls[0][1];
  };
  if (!cmyk.checked) await ui.update(() => cmyk.click());
  expect(cmyk.closest('label')?.textContent).toMatch(/260\s*%/);
  const path = '/prints/original.hitbook';
  setCurrentFile(path);
  markDocumentSaved();
  disposers.push(() => clearCurrentFile());
  const saveListener = vi.fn();
  disposers.push(subscribeDocumentSaved(saveListener));
  const initialHistory = [state().canUndo, state().canRedo];
  expect(await runExport('CMYK', () => state().setSoftProofSettings({ profileId: 'SWOPv2' })))
    .toEqual({ colorSpace: 'cmyk', profile: 'JapanColor2002Newspaper' });
  const written = imagesInPdf(await blobBytes(downloads.mock.calls[0][0]));
  const pageImages = written.filter(({ width, height }) => width === 4 && height === 1);
  expect(pageImages.length).toBeGreaterThanOrEqual(2);
  for (const image of pageImages) expect(image.data).toEqual(expected);
  expect(isDocumentDirty()).toBe(true);
  expect(getCurrentFilePath()).toBe(path);
  expect([state().canUndo, state().canRedo]).toEqual(initialHistory);
  expect(saveListener).not.toHaveBeenCalled();
  const spreads = control(ui.container, '見開きPDFモード');
  await ui.update(() => { spreads.click(); state().setSoftProofSettings({ profileId: bSettings.profileId }); });
  expect(await runExport('CMYK')).toEqual({ colorSpace: 'cmyk', profile: bSettings.profileId });
  const spreadImages = imagesInPdf(await blobBytes(downloads.mock.calls[0][0])).filter(({ width }) => width === 8);
  expect(spreadImages.length).toBeGreaterThan(0);
  for (const image of spreadImages) {
    expect(image.space).toBe('DeviceCMYK');
    expect(image.data).toEqual(Uint8Array.from(repeated(expected, 2 * image.height)));
  }
  await ui.update(() => { spreads.click(); state().setSoftProofSettings({ profileId: defaultSettings.profileId }); });
  expect(await runExport('CMYK')).toEqual({ colorSpace: 'cmyk', maxTac: 3 });
  await ui.update(() => cmyk.click());
  expect(await runExport('RGB')).toEqual({ colorSpace: 'rgb', maxTac: 3 });
  await ui.update(() => cmyk.click());
  downloads.mockClear();
  pdfMock.mockImplementationOnce(() => { throw new Error('PDF fixture failure'); });
  await clickDock(ui, '印刷PDF (CMYK) 書出');
  expect(ui.container.textContent).toContain('PDF fixture failure');
  expect(downloads).not.toHaveBeenCalled();
  expect(saveListener).not.toHaveBeenCalled();
  expect(getCurrentFilePath()).toBe(path);
  expect([state().canUndo, state().canRedo]).toEqual(initialHistory);
  expect(isDocumentDirty()).toBe(true);
});

function inspectPressPsd(buffer: ArrayBuffer, dpi: number, profileId: keyof typeof profiles) {
  const data = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  expect(decoder.decode(bytes.subarray(0, 4))).toBe('8BPS');
  expect([data.getUint16(4), data.getUint16(12), data.getUint32(14), data.getUint32(18), data.getUint16(22), data.getUint16(24)])
    .toEqual([1, 4, 1, 4, 8, 4]);
  let at = 26;
  at += 4 + data.getUint32(at);
  const resourceEnd = at + 4 + data.getUint32(at);
  at += 4;
  const resources = new Map<number, Uint8Array>();
  while (at < resourceEnd) {
    expect(decoder.decode(bytes.subarray(at, at + 4))).toBe('8BIM');
    const id = data.getUint16(at + 4);
    const nameSize = 1 + bytes[at + 6];
    at += 6 + nameSize + (nameSize % 2);
    const size = data.getUint32(at);
    at += 4;
    resources.set(id, bytes.subarray(at, at + size));
    at += size + (size % 2);
  }
  expect(at).toBe(resourceEnd);
  const resolution = view(resources.get(1005)!);
  expect([resolution.getUint32(0) / 65536, resolution.getUint32(8) / 65536]).toEqual([dpi, dpi]);
  const xmp = decoder.decode(resources.get(1060));
  expect(xmp).toContain(profileId);
  expect(xmp).toContain(profiles[profileId].label);
  expect(data.getUint32(at)).toBe(0);
  expect(data.getUint16(at + 4)).toBe(0);
  const planes = bytes.subarray(at + 6);
  expect(planes.length).toBe(16);
  const interleaved = Uint8Array.from({ length: 16 }, (_, i) => 255 - planes[(i % 4) * 4 + Math.floor(i / 4)]);
  expect(interleaved).toEqual(deviceE(profileId));
}

it('M3-3-19 native CMYK PSD and destructive EX remain compatible', async () => {
  const psd = await loadContract<{ exportDocumentAsCmykPSD: typeof exportCmykPressPSD }>('../../src/io/psd');
  expect(typeof psd.exportDocumentAsCmykPSD).toBe('function');
  const press = psd.exportDocumentAsCmykPSD;
  const print = page('Print', 4, 1, E, undefined, 254);
  const options = { dpi: 254, profile: 'FOGRA39' } as const;
  const direct = press(print, options);
  inspectPressPsd(direct.buffer, 254, 'FOGRA39');
  expect(direct.report).toMatchObject({ colorMode: 'cmyk', colorProfile: 'FOGRA39', dpi: 254, width: 4, height: 1 });
  expect(direct).toEqual(exportCmykPressPSD(print, options));
  expect(exportPSDWithReport(print, { ...options, colorMode: 'cmyk', colorProfile: 'JapanColor2002Newspaper' })).toEqual(direct);
  const legacy = exportCmykPressPSD(print);
  expect(digest(new Uint8Array(legacy.buffer))).toBe('f2e451c2a82d7b003f555e42bc374d9e43e89b4d78b63079e5ac41cccede76aa');
  inspectPressPsd(legacy.buffer, 300, defaultSettings.profileId);
  expect(press({ ...print, softProofSettings: bSettings } as ProofDocument)).toEqual(legacy);
  const invalid = press(print, { profile: invalidProfile });
  expect(invalid.buffer).toEqual(legacy.buffer);
  expect(invalid.report.warnings).toEqual([expect.stringContaining('toString')]);
  expect(invalid.report.colorProfile).toBe(defaultSettings.profileId);
  expect(() => press({ ...print, width: 30001 })).toThrow(RangeError);

  load(print);
  const ui = await mount(FileMenus, ExStudioDock);
  await clickDock(ui, '作品/コマ');
  await menuItem(ui, 'ファイル', 'PSD保存', true);
  expect(downloads).toHaveBeenCalledTimes(1);
  const rgbBefore = await blobBytes(downloads.mock.calls[0][0]);
  expect(view(rgbBefore).getUint16(24)).toBe(3);
  const captureOtherFormats = async () => {
    const formats = [];
    for (const command of ['CLIP保存', 'PNG書き出し']) {
      downloads.mockClear();
      await menuItem(ui, 'ファイル', command, true);
      await vi.waitFor(() => expect(downloads).toHaveBeenCalledTimes(1));
      formats.push(await blobBytes(downloads.mock.calls[0][0]));
    }
    return formats;
  };
  const [clipBefore, pngBefore] = await captureOtherFormats();
  expect(decoder.decode(clipBefore.subarray(0, 15))).toBe('SQLite format 3');
  expect(pngBefore.subarray(0, 8)).toEqual(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10));
  downloads.mockClear();
  setCurrentFile('/prints/Print.hitproj');
  disposers.push(() => clearCurrentFile());
  markDocumentSaved();
  const saves = vi.fn();
  disposers.push(subscribeDocumentSaved(saves));
  const custom = await iccHandle(cmykIcc());
  await ui.update(() => {
    state().setSoftProofSettings({ ...bSettings, warningColor: rgba(255, 0, 255) });
    state().setSoftProofFlags(allOn);
    state().setSoftProofCustomIcc(custom);
  });
  expect(isDocumentDirty()).toBe(true);
  const history = [state().canUndo, state().canRedo];
  const before = revisions();
  const { item } = await menuItem(ui, 'ファイル', 'CMYK PSD 書き出し…');
  await ui.update(() => { item.click(); state().setSoftProofSettings({ profileId: 'SWOPv2' }); });
  expect(downloads).toHaveBeenCalledTimes(1);
  expect(downloads.mock.calls[0][1]).toBe('Print-cmyk.psd');
  const cmyk = await blobBytes(downloads.mock.calls[0][0]);
  inspectPressPsd(Uint8Array.from(cmyk).buffer, 254, 'JapanColor2002Newspaper');
  expect(activePixels()).toEqual(E);
  expect(revisions()).toEqual(before);
  expect([state().canUndo, state().canRedo]).toEqual(history);
  expect(saves).not.toHaveBeenCalled();
  expect(getCurrentFilePath()).toBe('/prints/Print.hitproj');
  expect(isDocumentDirty()).toBe(true);
  // Clear the desktop binding for the ordinary web RGB download.
  clearCurrentFile(true);
  downloads.mockClear();
  await menuItem(ui, 'ファイル', 'PSD保存', true);
  expect(downloads.mock.calls[0][1]).toBe('Print.psd');
  expect(await blobBytes(downloads.mock.calls[0][0])).toEqual(rgbBefore);
  expect(await captureOtherFormats()).toEqual([clipBefore, pngBefore]);

  downloads.mockClear();
  const report = vi.fn((event: Event) => event.preventDefault());
  window.addEventListener('hit:toast', report);
  disposers.push(() => window.removeEventListener('hit:toast', report));
  await ui.update(() => load({ ...print, width: 30001 }));
  await menuItem(ui, 'ファイル', 'CMYK PSD 書き出し…', true);
  expect(downloads).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({
    detail: expect.objectContaining({ message: expect.stringMatching(/PSD/), tone: 'error' }),
  }));
  expect(saves).not.toHaveBeenCalled();
  for (const [raw, converted] of [[cyan, p(10, 245, 255)], [p(2, 2, 2), p(16, 16, 16)]]) {
    await ui.update(() => {
      load(page('Legacy EX proof', 1, 1, packed(raw), bSettings));
      state().setSoftProofFlags(allOn);
    });
    expect([...activePixels()]).toEqual(raw);
    expect(state().canUndo).toBe(false);
    await clickDock(ui, 'CMYKソフトプルーフ');
    expect([...activePixels()]).toEqual(converted);
    expect(ui.container.textContent).toContain('CMYK (Japan Color 近似 / TAC 300%) プルーフ適用');
    expect(state().canUndo).toBe(true);
    await ui.update(() => state().undo());
    expect([...activePixels()]).toEqual(raw);
    expect(state().canUndo).toBe(false);
  }
});

function runtimeStaticClosure(entry: string) {
  const root = resolve('src');
  const visited = new Set<string>();
  const cache = ts.createModuleResolutionCache(process.cwd(), (file) => file, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  function walk(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    const emitted = ts.transpileModule(readFileSync(file, 'utf8'), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ESNext },
    }).outputText;
    const syntax = ts.createSourceFile(file, emitted, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    for (const stmt of syntax.statements) {
      if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
      const node = stmt.moduleSpecifier;
      if (!node || !ts.isStringLiteral(node) || !node.text.startsWith('.') || /\.(css|svg|wasm)(\?|$)/.test(node.text)) continue;
      const target = ts.resolveModuleName(node.text, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys, cache).resolvedModule;
      if (target?.resolvedFileName.startsWith(root + '/') && !target.resolvedFileName.endsWith('.d.ts')) walk(target.resolvedFileName);
    }
  }
  walk(join(root, entry));
  return new Set([...visited].map((file) => relative(root, file)));
}

it('M3-3-20 4K determinism, interaction budgets, and release gates hold', async () => {
  // E-20a records warmed UHD p95 <= 250 ms builtin / <= 4,000 ms ICC,
  // with pending ICC and proof main-thread tasks <= 100 ms.
  // E-20b records <= 33.4 ms input-to-paint p95 and the C-23 memory bound.
  // E-20c compares initial JS against both 125,000 gzip bytes and the base + 4,096.
  const { createSoftProofTransform, renderSoftProofRgba } = await proofApi();
  const { normalizeSoftProofSettings } = await settingsApi();
  const closure = runtimeStaticClosure('main.tsx');
  const settingsClosure = runtimeStaticClosure('color/soft-proof-settings.ts');
  const lazy = ['color/soft-proof.ts', 'color/soft-proof-icc.ts', 'ui/SoftProofDialog.tsx'];
  for (const file of [...lazy, 'color/cmyk.ts', 'color/icc-profile.ts']) expect(closure.has(file), file).toBe(false);
  for (const file of [...lazy, 'color/cmyk.ts', 'color/icc-profile.ts']) expect(settingsClosure.has(file), file).toBe(false);
  expect(typeof (await iccApi()).importSoftProofIcc).toBe('function');
  expect(typeof (await loadContract<{ SoftProofDialog: ComponentType<{ onClose: () => void }> }>('../../src/ui/SoftProofDialog')).SoftProofDialog).toBe('function');
  expect(Object.keys(CMYK_PRINT_PROFILES).map((profileId) => normalizeSoftProofSettings({ profileId }).profileId)).toEqual(profileIds);
  expect(intents.map((intent) => normalizeSoftProofSettings({ intent }).intent)).toEqual(intents);

  const length = 3840 * 2160;
  const source = new Uint8ClampedArray(length * 4);
  let seed = 0x3AC11703;
  const next = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed >>> 24;
  };
  for (let i = 0; i < length; i++) {
    source[i * 4] = next();
    source[i * 4 + 1] = next();
    source[i * 4 + 2] = next();
    const candidate = next();
    source[i * 4 + 3] = i % 16 === 0 ? 0 : i % 16 === 1 ? candidate : 255;
  }
  source.set(B);
  source.set(B, source.length - B.length);
  const snapshot = source.slice();
  const independent = builtinReference(snapshot, bSettings, allOn);
  const transform = createSoftProofTransform(bSettings);
  const first = renderSoftProofRgba(source, transform, allOn);
  const second = renderSoftProofRgba(source, transform, allOn);
  for (const result of [first, second]) {
    expect(result.displayRgba).toBeInstanceOf(Uint8ClampedArray);
    expect(result.warningMask).toBeInstanceOf(Uint8Array);
    expect(result.displayRgba.length).toBe(source.length);
    expect(result.warningMask.length).toBe(length);
    expectBytes(result.warningMask, independent.warningMask);
    expectSummary(result.summary, independent.summary);
    expectBytes(result.displayRgba, independent.displayRgba, 1, 8191 * 4);
    for (const at of [0, source.length - B.length]) {
      expectBytes(result.displayRgba.subarray(at, at + B.length), independent.displayRgba.subarray(at, at + B.length), 1);
    }
  }
  expectBytes(first.warningMask, second.warningMask);
  expectBytes(source, snapshot);
}, 180_000);

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDocument, createRasterLayer } from '../../src/core/document';
import * as celBank from '../../src/domain/anim/cel-bank';
import type { CelTrack, TimelineV3 } from '../../src/domain/anim/cel-bank';
import type { TimelapseFrame } from '../../src/domain/workflow/timelapse';
import { downloadBlob } from '../../src/io/files';
import { readZip64 } from '../../src/io/hitbook';
import {
  encodeTimelapseGif,
  encodeTimelapsePngZip,
  normalizeTimelapseFrames,
  validateTimelapseFrames,
} from '../../src/io/timelapse-export';
import {
  exportTimesheetCsv,
  exportXdts,
  parseXdts,
  XDTS_HEADER,
} from '../../src/io/xdts';
import { useStore } from '../../src/state/store';
import { createWebCodecsAdapter, recordBrowserVideo } from '../../src/ui/palettes/anim-ex-browser-video';
import { ExStudioDock } from '../../src/ui/palettes/ExStudioDock';

vi.mock('../../src/io/files', async (original) => ({
  ...(await original<typeof import('../../src/io/files')>()),
  downloadBlob: vi.fn(),
}));

vi.mock('../../src/ui/palettes/anim-ex-browser-video', () => ({
  createWebCodecsAdapter: vi.fn(),
  recordBrowserVideo: vi.fn(),
}));

function makeFrame(width: number, height: number, color: [number, number, number, number]): TimelapseFrame {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = color[0];
    pixels[i + 1] = color[1];
    pixels[i + 2] = color[2];
    pixels[i + 3] = color[3];
  }
  return { rev: 1, timestampMs: 0, width, height, pixels };
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function gifDelays(bytes: Uint8Array): number[] {
  const delays: number[] = [];
  for (let i = 0; i < bytes.length - 7; i += 1) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 4 && bytes[i + 7] === 0) {
      delays.push(bytes[i + 4] | (bytes[i + 5] << 8));
    }
  }
  return delays;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
  );
}

function makeTimeline(): TimelineV3 {
  const tracks: CelTrack[] = [
    {
      id: 'char',
      name: '主人公',
      exposures: new Map<number, string | null>([
        [0, 'A1'],
        [4, 'A2'],
        [8, null],
      ]),
    },
    {
      id: 'bg',
      name: '背景, "夜"',
      exposures: new Map<number, string | null>([
        [0, 'BG1'],
        [6, 'BG2'],
      ]),
    },
  ];
  return { version: 3, rate: { num: 24, den: 1 }, totalFrames: 12, tracks };
}

describe('PR #16 Timelapse export', () => {
  const frames = [
    makeFrame(2, 2, [255, 0, 0, 255]),
    makeFrame(2, 2, [0, 128, 255, 255]),
    makeFrame(2, 2, [0, 0, 0, 255]),
  ];

  it('validates frames and rejects empty, invalid dimensions and mismatched pixel lengths', () => {
    expect(validateTimelapseFrames(frames)).toEqual({ width: 2, height: 2, frameCount: 3 });
    expect(() => validateTimelapseFrames([])).toThrow(/EMPTY_FRAMES/);
    expect(() => validateTimelapseFrames([makeFrame(0, 2, [0, 0, 0, 255])])).toThrow(/INVALID_DIMENSIONS/);
    expect(() => validateTimelapseFrames([makeFrame(2.5, 2, [0, 0, 0, 255])])).toThrow(/INVALID_DIMENSIONS/);
    const short = makeFrame(2, 2, [0, 0, 0, 255]);
    expect(() => validateTimelapseFrames([{ ...short, pixels: new Uint8ClampedArray(15) }])).toThrow(
      /PIXEL_LENGTH_MISMATCH/,
    );
  });

  it('preserves native PNG sizes and uses the combined bounds for the GIF screen', () => {
    const mixed = [frames[0], makeFrame(1, 4, [0, 128, 255, 255])];
    expect(validateTimelapseFrames(mixed)).toEqual({ width: 2, height: 4, frameCount: 2 });
    const entries = readZip64(encodeTimelapsePngZip(mixed, 12));
    expect(JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!.data))).toEqual({
      fps: 12, frameCount: 2, width: 2, height: 4, variableDimensions: true,
    });
    mixed.forEach(({ width, height }, index) => {
      const png = entries.get(`timelapse_000${index + 1}.png`)!.data;
      expect(ascii(png, 1, 3)).toBe('PNG');
      expect(ascii(png, 12, 4)).toBe('IHDR');
      expect([readUint32BE(png, 16), readUint32BE(png, 20)]).toEqual([width, height]);
    });
    const gif = encodeTimelapseGif(mixed, 12);
    expect(ascii(gif, 0, 6)).toBe('GIF89a');
    expect([...gif.subarray(6, 10)]).toEqual([2, 0, 4, 0]);
    expect(gifDelays(gif)).toEqual([8, 9]);
  });

  it('reuses full-size buffers including offset byte views', () => {
    const pixels = new Uint8Array(20).subarray(4);
    const normalized = normalizeTimelapseFrames([frames[0], { ...frames[1], pixels }]);
    expect(normalized.frames[0]).toBe(frames[0].pixels);
    expect(normalized.frames[1]).toBeInstanceOf(Uint8ClampedArray);
    expect(normalized.frames[1].buffer).toBe(pixels.buffer);
    expect(normalized.frames[1].byteOffset).toBe(4);
    expect(normalized.frames[1].byteLength).toBe(16);
  });

  it('encodes a real multi-frame GIF89a and clamps FPS, rejecting invalid FPS', () => {
    const gif = encodeTimelapseGif(frames, 12);
    expect(ascii(gif, 0, 6)).toBe('GIF89a');
    expect(gif[gif.length - 1]).toBe(0x3b);
    expect(gifDelays(gif)).toHaveLength(3);
    // width/height little endian in logical screen descriptor
    expect(gif[6] | (gif[7] << 8)).toBe(2);
    expect(gif[8] | (gif[9] << 8)).toBe(2);

    // Clamped FPS 1..60: 1000 -> 60fps -> delay = round((1000/60)/10) = 2 (1/100s)
    const fast = encodeTimelapseGif([frames[0]], 1000);
    expect(gifDelays(fast)).toEqual([2]);
    expect(() => encodeTimelapseGif(frames, 0)).toThrow(/INVALID_FPS/);
    expect(() => encodeTimelapseGif(frames, Number.NaN)).toThrow(/INVALID_FPS/);
    expect(() => encodeTimelapseGif([], 12)).toThrow(/EMPTY_FRAMES/);
  });

  it('rejects plain arrays before the PNG encoder uses subarray', () => {
    const invalid = { ...makeFrame(1, 1, [1, 2, 3, 4]), pixels: [1, 2, 3, 4] } as unknown as TimelapseFrame;
    expect(() => validateTimelapseFrames([invalid])).toThrow(/INVALID_PIXELS/);
    expect(() => encodeTimelapsePngZip([invalid], 12)).toThrow(/INVALID_PIXELS/);
    const bytes = { ...invalid, pixels: new Uint8Array([1, 2, 3, 4]) } as unknown as TimelapseFrame;
    expect(validateTimelapseFrames([bytes])).toEqual({ width: 1, height: 1, frameCount: 1 });
  });

  it.each([[65536, 1], [1, 65536]])('rejects GIF dimensions of %i by %i', (width, height) => {
    const frame = makeFrame(width, height, [0, 0, 0, 255]);
    expect(() => encodeTimelapseGif([frame], 12)).toThrow(/GIF_DIMENSIONS/);
  });

  it('distributes the GIF delay so 30 frames at 30 FPS last exactly one second', () => {
    const delays = gifDelays(encodeTimelapseGif(Array.from({ length: 30 }, () => frames[0]), 30));
    expect(delays).toHaveLength(30);
    expect(new Set(delays)).toEqual(new Set([3, 4]));
    expect(delays.reduce((total, delay) => total + delay, 0)).toBe(100);
  });

  it('encodes a PNG-sequence ZIP64 with valid PNGs and manifest.json', () => {
    const zip = encodeTimelapsePngZip(frames, 24);
    const entries = readZip64(zip);
    expect([...entries.keys()]).toEqual([
      'timelapse_0001.png',
      'timelapse_0002.png',
      'timelapse_0003.png',
      'manifest.json',
    ]);
    const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')!.data));
    expect(manifest).toEqual({ fps: 24, frameCount: 3, width: 2, height: 2 });

    for (const name of ['timelapse_0001.png', 'timelapse_0002.png', 'timelapse_0003.png']) {
      const png = entries.get(name)!.data;
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(ascii(png, 12, 4)).toBe('IHDR');
      expect(readUint32BE(png, 16)).toBe(2);
      expect(readUint32BE(png, 20)).toBe(2);
      expect(png[24]).toBe(8);
      expect(png[25]).toBe(6);
    }

    const clamped = readZip64(encodeTimelapsePngZip([frames[0]], 1000));
    expect(JSON.parse(new TextDecoder().decode(clamped.get('manifest.json')!.data)).fps).toBe(60);
    expect(() => encodeTimelapsePngZip([], 12)).toThrow(/EMPTY_FRAMES/);
  });
});

describe('PR #16 Exposure Sheet XDTS & CSV', () => {
  const timeline = makeTimeline();

  it('exports CSP-compatible XDTS and round-trips multi-track holds and empty cells', () => {
    const text = exportXdts(timeline, { scene: 'Scene 1', cut: 'Cut A', name: 'Main Sheet' });
    expect(text.startsWith(XDTS_HEADER)).toBe(true);
    const payload = JSON.parse(text.slice(XDTS_HEADER.length));
    expect(payload.header).toEqual({ cut: 'Cut A', scene: 'Scene 1' });
    expect(payload.version).toBe(5);
    expect(payload.timeTables).toHaveLength(1);
    expect(payload.timeTables[0]).toMatchObject({ name: 'Main Sheet', duration: 12 });
    expect(payload.timeTables[0].fields[0].fieldId).toBe(0);
    expect(payload.timeTables[0].fields[0].tracks).toHaveLength(2);

    const parsed = parseXdts(text);
    expect(parsed.scene).toBe('Scene 1');
    expect(parsed.cut).toBe('Cut A');
    expect(parsed.name).toBe('Main Sheet');
    expect(parsed.duration).toBe(12);
    expect(parsed.tracks).toEqual([
      {
        trackNo: 0,
        exposures: [
          { frame: 0, label: 'A1' },
          { frame: 4, label: 'A2' },
          { frame: 8, label: '' },
        ],
      },
      {
        trackNo: 1,
        exposures: [
          { frame: 0, label: 'BG1' },
          { frame: 6, label: 'BG2' },
        ],
      },
    ]);
  });

  it('parses XDTS with or without the optional header line', () => {
    const text = exportXdts(timeline);
    const parsedWith = parseXdts(text);
    const parsedWithout = parseXdts(text.slice(XDTS_HEADER.length));
    expect(parsedWithout).toEqual(parsedWith);
    expect(parsedWithout.scene).toBe('');
    expect(parsedWithout.cut).toBe('');
  });

  it('rejects malformed XDTS, invalid structure types and negative frames', () => {
    expect(() => parseXdts('not json')).toThrow(/XDTS_INVALID_JSON/);
    expect(() => parseXdts(XDTS_HEADER)).toThrow(/XDTS_INVALID_JSON/);
    expect(() => parseXdts('[]')).toThrow(/XDTS_INVALID_ROOT/);
    expect(() => parseXdts(JSON.stringify({ header: {}, timeTables: [] }))).toThrow(/INVALID_TIMETABLE/);
    expect(() => parseXdts(JSON.stringify({ header: { cut: 1 }, timeTables: [{ duration: 1, fields: [] }] }))).toThrow(
      /INVALID_HEADER/,
    );

    const base = JSON.parse(exportXdts(timeline).slice(XDTS_HEADER.length));
    const withFrame = (value: unknown) => {
      const copy = JSON.parse(JSON.stringify(base));
      copy.timeTables[0].fields[0].tracks[0].frames[0].frame = value;
      return JSON.stringify(copy);
    };
    expect(() => parseXdts(withFrame(-1))).toThrow(/non-negative integer/);
    expect(() => parseXdts(withFrame(1.5))).toThrow(/non-negative integer/);
    expect(() => parseXdts(withFrame('0'))).toThrow(/non-negative integer/);

    const badLabel = JSON.parse(JSON.stringify(base));
    badLabel.timeTables[0].fields[0].tracks[0].frames[0].data[0].values[0] = 3;
    expect(() => parseXdts(JSON.stringify(badLabel))).toThrow(/values\[0\] must be a string/);
  });

  it('exports an RFC-4180 CSV timesheet with holds, blanks, 1-based frames and escaping', () => {
    const csv = exportTimesheetCsv(timeline);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('Frame,主人公,"背景, ""夜"""');
    expect(lines).toHaveLength(13);
    expect(lines[1]).toBe('1,A1,BG1');
    expect(lines[2]).toBe('2,A1,BG1');
    expect(lines[5]).toBe('5,A2,BG1');
    expect(lines[6]).toBe('6,A2,BG1');
    expect(lines[7]).toBe('7,A2,BG2');
    expect(lines[9]).toBe('9,,BG2');
    expect(lines[12]).toBe('12,,BG2');

    const escaped: TimelineV3 = {
      version: 3,
      rate: { num: 12, den: 1 },
      totalFrames: 2,
      tracks: [
        {
          id: 't',
          name: 'line,break\nname',
          exposures: new Map<number, string | null>([
            [0, 'cel "quoted",\nmulti'],
            [1, 'plain'],
          ]),
        },
      ],
    };
    const escapedCsv = exportTimesheetCsv(escaped);
    expect(escapedCsv).toContain('Frame,"line,break\nname"');
    expect(escapedCsv).toContain('1,"cel ""quoted"",\nmulti"');
  });

  it('uses CRLF between the header and frame even with no tracks', () => {
    expect(exportTimesheetCsv({ ...timeline, totalFrames: 1, tracks: [] })).toBe('Frame\r\n1');
  });
});

function readDownload(blob: Parameters<typeof downloadBlob>[0]): Promise<Uint8Array> {
  if (!(blob instanceof Blob)) throw new Error('Expected a Blob download');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(blob);
  });
}

describe('EX dock timelapse and timesheet downloads', () => {
  const exportLabel = 'タイムラプス書出';
  let host: HTMLDivElement;
  let root: Root;

  const button = (label: string) => {
    const match = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
    if (!match) throw new Error(`Missing button ${label}`);
    return match;
  };
  const click = async (label: string) => {
    await act(async () => { button(label).click(); await vi.dynamicImportSettled(); });
  };
  const setUpVideoCapture = async () => {
    await click('マクロ');
    await act(async () => {
      host.querySelector<HTMLInputElement>('input[aria-label="タイムラプス自動録画"]')!.click();
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    act(() => {
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="タイムラプス形式"]')!;
      select.value = 'video';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button(exportLabel).disabled).toBe(false);
  };
  const stubEncoder = () => {
    const adapter = {
      encodeQueueSize: 0,
      encodeVideoFrame: vi.fn(async () => {}),
      flush: vi.fn(async () => new Uint8Array([1, 2, 3])),
      dispose: vi.fn(async () => {}),
    };
    vi.mocked(createWebCodecsAdapter).mockResolvedValue(adapter);
    return adapter;
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('VideoEncoder', class {});
    vi.stubGlobal('MediaRecorder', class {});
    localStorage.clear();
    useStore.getState().loadDocument(createDocument(2, 2, 'Export'));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(ExStudioDock)); });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exports distinct same-layer cels and an unsaved current-frame layer in both sheets', async () => {
    await click('アニメ');
    act(() => {
      useStore.getState().addAnimFrame();
      const { doc } = useStore.getState();
      const pixels = doc.layers[0].pixels!.slice();
      pixels.set([255, 0, 0, 255]);
      const liveLayer = createRasterLayer(doc.width, doc.height, 'Live');
      useStore.setState({ doc: { ...doc, layers: [{ ...doc.layers[0], pixels }, liveLayer] } });
    });
    const { doc, timeline } = useStore.getState();
    const [shared, live] = doc.layers;
    const removed = timeline.frames[0].layers[1];
    expect(timeline.currentIndex).toBe(1);
    expect(timeline.frames[0].layers[0]).toMatchObject({ id: shared.id, name: shared.name });
    expect(timeline.frames[0].layers[0].pixels).not.toEqual(shared.pixels);
    expect(timeline.frames[1].layers.map((layer) => layer.id)).not.toContain(live.id);

    const migrate = vi.spyOn(celBank, 'migrateLegacyTimeline');
    await click('XDTS書出');
    await click('CSVシート');
    expect(migrate).toHaveBeenCalledTimes(2);
    for (const [snapshot] of migrate.mock.calls) {
      expect(snapshot.frames[0].layers[0].pixels).toEqual(timeline.frames[0].layers[0].pixels);
      expect(snapshot.frames[1].layers[0].pixels).toEqual(shared.pixels);
    }
    expect(downloadBlob).toHaveBeenCalledTimes(2);
    const [[xdts, xdtsName], [csv, csvName]] = vi.mocked(downloadBlob).mock.calls;
    expect([xdtsName, csvName]).toEqual(['Export.xdts', 'Export.csv']);
    const decoder = new TextDecoder();
    const parsed = parseXdts(decoder.decode(await readDownload(xdts)));
    expect(parsed.duration).toBe(2);
    expect(parsed.tracks).toEqual([
      { trackNo: 0, exposures: [{ frame: 0, label: `${shared.id}@f0` }, { frame: 1, label: `${shared.id}@f1` }] },
      { trackNo: 1, exposures: [{ frame: 0, label: `${removed.id}@f0` }, { frame: 1, label: '' }] },
      { trackNo: 2, exposures: [{ frame: 1, label: `${live.id}@f1` }] },
    ]);
    expect(decoder.decode(await readDownload(csv))).toBe([
      `Frame,${shared.name},${removed.name},${live.name}`,
      `1,${shared.id}@f0,${removed.id}@f0,`,
      `2,${shared.id}@f1,,${live.id}@f1`,
    ].join('\r\n'));
    expect(useStore.getState().timeline).toBe(timeline);
  });

  it('centers 2×2 and 1×4 captures on the same 2×4 video canvas for both encoders', async () => {
    const adapter = stubEncoder();
    adapter.flush.mockRejectedValueOnce(new Error('Use MediaRecorder'));
    vi.mocked(recordBrowserVideo).mockResolvedValueOnce({ bytes: new Uint8Array([1]), mimeType: 'video/mp4' });
    await setUpVideoCapture();
    const resized = createDocument(1, 4, 'Resized');
    const red = [255, 0, 0, 255];
    resized.layers[0].pixels!.set(red);
    act(() => useStore.getState().loadDocument(resized));
    await click(exportLabel);

    const square = new Uint8ClampedArray(32);
    square.fill(255, 8, 24);
    const column = new Uint8ClampedArray(32);
    column.set(red);
    for (const offset of [8, 16, 24]) column.fill(255, offset, offset + 4);
    const [[request]] = vi.mocked(createWebCodecsAdapter).mock.calls;
    expect(request).toMatchObject({ width: 2, height: 4, totalFrames: 2 });
    expect(adapter.encodeVideoFrame).toHaveBeenCalledTimes(2);
    expect(adapter.encodeVideoFrame).toHaveBeenNthCalledWith(1, square, expect.any(Number), expect.any(Number));
    expect(adapter.encodeVideoFrame).toHaveBeenNthCalledWith(2, column, expect.any(Number), expect.any(Number));
    const [[fallback]] = vi.mocked(recordBrowserVideo).mock.calls;
    expect(fallback).toBe(request);
    expect(fallback.renderFrame(0)).toEqual(square);
    expect(fallback.renderFrame(1)).toEqual(column);
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/mp4' }), 'Resized.mp4');
    expect(button(exportLabel).disabled).toBe(false);
  });

  it.each(['encodeVideoFrame', 'flush'] as const)('disposes the encoder and records video when %s rejects', async (stage) => {
    const adapter = stubEncoder();
    adapter[stage].mockRejectedValueOnce(new Error('WebCodecs failed'));
    vi.mocked(recordBrowserVideo).mockImplementationOnce(async () => {
      expect(adapter.dispose).toHaveBeenCalledTimes(1);
      return { bytes: new Uint8Array([4, 5, 6]), mimeType: 'video/mp4' };
    });
    await setUpVideoCapture();
    await click(exportLabel);
    expect(adapter[stage]).toHaveBeenCalledTimes(1);
    expect(recordBrowserVideo).toHaveBeenCalledTimes(1);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'video/mp4' }), 'Export.mp4');
  });

  it('downloads real PNGs and the manifest if both video encoders fail', async () => {
    const adapter = stubEncoder();
    adapter.flush.mockRejectedValueOnce(new Error('Flush failed'));
    adapter.dispose.mockRejectedValueOnce(new Error('Encoder already closed'));
    vi.mocked(recordBrowserVideo).mockRejectedValueOnce(new Error('Recording failed'));
    await setUpVideoCapture();
    await click(exportLabel);
    expect(adapter.dispose).toHaveBeenCalledTimes(1);
    expect(recordBrowserVideo).toHaveBeenCalledTimes(1);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(downloadBlob).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/zip' }), 'Export.zip');
    const [[blob]] = vi.mocked(downloadBlob).mock.calls;
    const entries = readZip64(await readDownload(blob));
    expect([...entries.keys()]).toEqual(['timelapse_0001.png', 'manifest.json']);
    expect(ascii(entries.get('timelapse_0001.png')!.data, 1, 3)).toBe('PNG');
    expect(button(exportLabel).disabled).toBe(false);
  });

  it('guards two clicks before React commits the disabled button and releases it after export', async () => {
    const adapter = stubEncoder();
    let finish!: () => void;
    adapter.flush.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve(new Uint8Array([1, 2, 3]));
    }));
    await setUpVideoCapture();
    await act(async () => {
      const exportButton = button(exportLabel);
      exportButton.click();
      expect(exportButton.disabled).toBe(false);
      exportButton.click();
      await vi.dynamicImportSettled();
    });
    expect(button(exportLabel).disabled).toBe(true);
    expect(createWebCodecsAdapter).toHaveBeenCalledTimes(1);
    expect(adapter.flush).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(button(exportLabel).disabled).toBe(false);
    await click(exportLabel);
    expect(createWebCodecsAdapter).toHaveBeenCalledTimes(2);
    expect(downloadBlob).toHaveBeenCalledTimes(2);
  });
});

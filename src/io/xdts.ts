/**
 * PR #16: Animation EX exposure sheet interop.
 * - Toei Digital Exposure Sheet (.xdts, CSP EX compatible JSON)
 * - RFC-4180 CSV timesheet export
 * Pure/headless-safe (no DOM/platform imports).
 */
import { resolveCelAtFrame, type TimelineV3 } from '../domain/anim/cel-bank';
import { isRecord } from './xdts-input';
import { validateSheet, type XdtsValidationOptions, type XdtsValidationResult } from './xdts-validation';

export type { XdtsDiagnostic, XdtsValidationOptions, XdtsValidationResult } from './xdts-validation';

export const XDTS_HEADER = 'exchangeDigitalTimeSheet Save Data\n';

export interface XdtsExportOptions {
  readonly scene?: string;
  readonly cut?: string;
  readonly name?: string;
}

export interface XdtsExposure {
  readonly frame: number;
  readonly label: string;
}

export interface XdtsTrack {
  readonly trackNo: number;
  readonly exposures: Array<{ frame: number; label: string }>;
}

export interface ParsedXdts {
  readonly scene: string;
  readonly cut: string;
  readonly name: string;
  readonly duration: number;
  readonly tracks: Array<{ trackNo: number; exposures: Array<{ frame: number; label: string }> }>;
}

function assertNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`XDTS_INVALID_${label}: expected a non-negative integer (got ${String(value)})`);
  }
  return value;
}

export function exportXdts(timeline: TimelineV3, opts: XdtsExportOptions = {}): string {
  if (!timeline || typeof timeline !== 'object') {
    throw new Error('XDTS_INVALID_TIMELINE: timeline is required');
  }
  const duration = assertNonNegativeInteger(timeline.totalFrames, 'DURATION');
  if (!Array.isArray(timeline.tracks)) {
    throw new Error('XDTS_INVALID_TIMELINE: timeline.tracks must be an array');
  }

  const tracks = timeline.tracks.map((track, trackIndex) => {
    const exposures: Array<{ frame: number; data: Array<{ id: number; values: string[] }> }> = [];
    for (const [frame, celId] of track.exposures) {
      const validFrame = assertNonNegativeInteger(frame, 'FRAME');
      exposures.push({
        frame: validFrame,
        data: [{ id: 0, values: [celId ?? ''] }],
      });
    }
    exposures.sort((a, b) => a.frame - b.frame);
    return { trackNo: trackIndex, frames: exposures };
  });

  const payload = {
    header: {
      cut: opts.cut ?? '',
      scene: opts.scene ?? '',
    },
    timeTables: [{
      name: opts.name ?? '',
      duration,
      timeTableHeaders: [{ fieldId: 0, names: timeline.tracks.map(track => track.name) }],
      fields: [{ fieldId: 0, tracks }],
    }],
    version: 5,
  };
  return XDTS_HEADER + JSON.stringify(payload);
}

function stripXdtsHeader(raw: string): string {
  let text = raw;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.startsWith('exchangeDigitalTimeSheet Save Data')) {
    const newline = text.indexOf('\n');
    if (newline < 0) return '';
    text = text.slice(newline + 1);
  }
  return text.trim();
}

export function parseXdts(raw: string): ParsedXdts {
  if (typeof raw !== 'string') {
    throw new Error('XDTS_INVALID_INPUT: raw XDTS content must be a string');
  }
  const body = stripXdtsHeader(raw);
  if (!body) {
    throw new Error('XDTS_INVALID_JSON: empty XDTS document');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`XDTS_INVALID_JSON: ${message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error('XDTS_INVALID_ROOT: expected a JSON object');
  }

  let cut = '';
  let scene = '';
  if (parsed.header !== undefined) {
    if (!isRecord(parsed.header)) {
      throw new Error('XDTS_INVALID_HEADER: header must be an object');
    }
    if (parsed.header.cut !== undefined) {
      if (typeof parsed.header.cut !== 'string') {
        throw new Error('XDTS_INVALID_HEADER: header.cut must be a string');
      }
      cut = parsed.header.cut;
    }
    if (parsed.header.scene !== undefined) {
      if (typeof parsed.header.scene !== 'string') {
        throw new Error('XDTS_INVALID_HEADER: header.scene must be a string');
      }
      scene = parsed.header.scene;
    }
  }

  if (!Array.isArray(parsed.timeTables) || parsed.timeTables.length === 0) {
    throw new Error('XDTS_INVALID_TIMETABLE: timeTables must be a non-empty array');
  }
  const table = parsed.timeTables[0];
  if (!isRecord(table)) {
    throw new Error('XDTS_INVALID_TIMETABLE: timeTables[0] must be an object');
  }
  if (table.name !== undefined && typeof table.name !== 'string') {
    throw new Error('XDTS_INVALID_TIMETABLE: timeTables[0].name must be a string');
  }
  const name = typeof table.name === 'string' ? table.name : '';
  const duration = assertNonNegativeInteger(table.duration, 'DURATION');
  if (!Array.isArray(table.fields)) {
    throw new Error('XDTS_INVALID_FIELD: timeTables[0].fields must be an array');
  }

  const tracks: Array<{ trackNo: number; exposures: Array<{ frame: number; label: string }> }> = [];
  for (let fieldIndex = 0; fieldIndex < table.fields.length; fieldIndex += 1) {
    const field = table.fields[fieldIndex];
    if (!isRecord(field)) {
      throw new Error(`XDTS_INVALID_FIELD: fields[${fieldIndex}] must be an object`);
    }
    if (field.fieldId !== undefined && typeof field.fieldId !== 'number') {
      throw new Error(`XDTS_INVALID_FIELD: fields[${fieldIndex}].fieldId must be a number`);
    }
    if (!Array.isArray(field.tracks)) {
      throw new Error(`XDTS_INVALID_TRACK: fields[${fieldIndex}].tracks must be an array`);
    }
    for (let trackIndex = 0; trackIndex < field.tracks.length; trackIndex += 1) {
      const track = field.tracks[trackIndex];
      if (!isRecord(track)) {
        throw new Error(`XDTS_INVALID_TRACK: fields[${fieldIndex}].tracks[${trackIndex}] must be an object`);
      }
      const trackNo = assertNonNegativeInteger(track.trackNo, 'TRACK');
      if (!Array.isArray(track.frames)) {
        throw new Error(`XDTS_INVALID_TRACK: track ${trackNo} frames must be an array`);
      }
      const exposures: Array<{ frame: number; label: string }> = [];
      for (let frameIndex = 0; frameIndex < track.frames.length; frameIndex += 1) {
        const frameEntry = track.frames[frameIndex];
        if (!isRecord(frameEntry)) {
          throw new Error(`XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}] must be an object`);
        }
        if (typeof frameEntry.frame !== 'number' || !Number.isInteger(frameEntry.frame) || frameEntry.frame < 0) {
          throw new Error(
            `XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}].frame must be a non-negative integer (got ${String(frameEntry.frame)})`,
          );
        }
        if (!Array.isArray(frameEntry.data)) {
          throw new Error(`XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}].data must be an array`);
        }
        let label = '';
        if (frameEntry.data.length > 0) {
          const datum = frameEntry.data[0];
          if (!isRecord(datum)) {
            throw new Error(`XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}].data[0] must be an object`);
          }
          if (datum.id !== undefined && typeof datum.id !== 'number') {
            throw new Error(`XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}].data[0].id must be a number`);
          }
          if (!Array.isArray(datum.values)) {
            throw new Error(`XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}].data[0].values must be an array`);
          }
          if (datum.values.length > 0) {
            if (typeof datum.values[0] !== 'string') {
              throw new Error(`XDTS_INVALID_FRAME: track ${trackNo} frames[${frameIndex}].data[0].values[0] must be a string`);
            }
            label = datum.values[0];
          }
        }
        exposures.push({ frame: frameEntry.frame, label });
      }
      tracks.push({ trackNo, exposures });
    }
  }

  return { scene, cut, name, duration, tracks };
}

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

export function exportTimesheetCsv(timeline: TimelineV3): string {
  if (!timeline || typeof timeline !== 'object') {
    throw new Error('TIMESHEET_INVALID_TIMELINE: timeline is required');
  }
  const duration = assertNonNegativeInteger(timeline.totalFrames, 'DURATION');
  if (!Array.isArray(timeline.tracks)) {
    throw new Error('TIMESHEET_INVALID_TIMELINE: timeline.tracks must be an array');
  }
  const rows: string[] = [];
  rows.push(['Frame', ...timeline.tracks.map((track) => csvEscape(track.name))].join(','));
  for (let frame = 0; frame < duration; frame += 1) {
    const cells = [String(frame + 1)];
    for (const track of timeline.tracks) {
      const celId = resolveCelAtFrame(track, frame);
      cells.push(csvEscape(celId ?? ''));
    }
    rows.push(cells.join(','));
  }
  return rows.join('\r\n');
}

export function validateXdts(input: unknown, options?: XdtsValidationOptions | null): XdtsValidationResult {
  return validateSheet(input, XDTS_HEADER, options);
}

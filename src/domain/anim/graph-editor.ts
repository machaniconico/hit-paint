import {
  cameraIndex, DEFAULT_BEZIER, editCameraKeys, patchCameraKey, evaluateCameraSegment, evaluatePreparedCamera,
  normalizeBezier, validBezier, type CameraKeyframe, type CameraPose, type CameraTrack,
} from './camera2d';

export { normalizeBezier };
export type CameraChannel = keyof CameraPose;
export type CurveMode = 'value' | 'velocity';
export type Bezier = NonNullable<CameraKeyframe['bezier']>;
export type PresetId = 'linear' | 'ease' | 'easeIn' | 'easeOut' | 'easeInOut' | 'overshoot';
export type CurveSample = { readonly frame: number; readonly value: number | null };
export type CurveRun = { readonly samples: readonly CurveSample[]; readonly jumpAfter?: boolean };
type Keys = readonly CameraKeyframe[];
export {
  applyChannelValue, clampCameraFrame, deleteCameraKey, insertCameraKey, normalizeChannelValue, patchCameraKey,
  type EditResult,
} from './camera2d';
export const presets: Record<PresetId, Bezier> = {
  linear: [1/3, 1/3, 2/3, 2/3], ease: [0.25, 0.1, 0.25, 1], easeIn: [0.42, 0, 1, 1],
  easeOut: [0, 0, 0.58, 1], easeInOut: DEFAULT_BEZIER, overshoot: [0.34, 1.56, 0.64, 1],
};

export const getChannelValue = (pose: CameraPose, channel: CameraChannel) => pose[channel];

export function moveCameraKey(keys: Keys, from: number, to: number, count: number,
  change?: { channel: CameraChannel; value: number }) {
  return editCameraKeys(keys, 'move', from, to, count, change && { [change.channel]: change.value });
}
export const duplicateCameraKey = (keys: Keys, from: number, to: number, count: number) =>
  editCameraKeys(keys, 'duplicate', from, to, count);
export const setCameraBezier = (keys: Keys, at: number, count: number, bezier: readonly number[]) =>
  validBezier(bezier) ? patchCameraKey(keys, at, count, { easing: 'cubic-bezier', bezier })
    : { keys, selectedFrame: at, status: 'invalid' } as const;

// Side limits are used only for drawing. The playhead reads the two-sided derivative.
function side(track: CameraTrack, channel: CameraChannel, mode: CurveMode, frame: number, i: number) {
  const left = track.keys[i], right = track.keys[i + 1];
  if (!left || !right) {
    if (mode === 'velocity') return 0;
    const k = Math.max(0, i);
    return channel === 'rotationDeg' ? track.internal[k]?.rotationDeg ?? 0
      : track.keys[k]?.[channel] ?? evaluatePreparedCamera(track, frame)[channel];
  }
  const t = (frame - left.frame) / (right.frame - left.frame);
  const { pose, velocity } = evaluateCameraSegment(track, i, t, mode === 'velocity');
  if (mode === 'velocity') return velocity[channel];
  return channel === 'rotationDeg' ? track.internal[i].rotationDeg + (pose.rotationDeg - left.rotationDeg) : pose[channel];
}

export function cameraCurvePoint(track: CameraTrack, ch: CameraChannel, mode: CurveMode, frame: number) {
  const i = cameraIndex(track, frame);
  const value = side(track, ch, mode, frame, i);
  if (mode === 'velocity' && track.keys[i]?.frame === frame) {
    if (track.keys[i - 1]?.easing === 'hold' &&
      side(track, ch, 'value', frame, i - 1) !== side(track, ch, 'value', frame, i)) return null;
    const before = side(track, ch, mode, frame, i - 1);
    if (before === null || value === null || Math.abs(before - value) > 1e-9 * Math.max(1, Math.abs(before), Math.abs(value))) return null;
  }
  return value;
}

export function sampleCameraCurve(track: CameraTrack, ch: CameraChannel, mode: CurveMode,
  [start, end]: readonly [number, number], budget: number): CurveRun[] {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const point = (frame: number) => ({ frame, value: cameraCurvePoint(track, ch, mode, frame) });
  if (start === end) return [{ samples: [point(start)] }];
  const cuts = [start];
  for (let i = Math.max(0, cameraIndex(track, start)); i < track.keys.length; i++) {
    const k = track.keys[i], next = track.keys[i + 1];
    if (k.frame >= end) break;
    if (k.frame > start) cuts.push(k.frame);
    if (next && k.easing === 'cubic-bezier' && k.bezier?.[0] === 1 && k.bezier[2] === 0) {
      const mid = k.frame + (next.frame - k.frame) / 2;
      if (mid > start && mid < end) cuts.push(mid);
    }
  }
  cuts.push(end);
  const runs: CurveRun[] = [];
  const tail = cameraIndex(track, end);
  const finalJump = mode === 'value' && track.keys[tail]?.frame === end && track.keys[tail - 1]?.easing === 'hold' &&
    side(track, ch, mode, end, tail - 1) !== point(end).value;
  const required = 2 * (cuts.length - 1) + Number(finalJump);
  const extra = Math.max(0, Math.min(1024, Math.floor(budget)) - required);
  let index = cameraIndex(track, start), allocated = 0;
  for (let j = 1; j < cuts.length; j++) {
    const a = cuts[j - 1], b = cuts[j];
    if (track.keys[index + 1]?.frame === a) index++;
    const total = Math.round(extra * ((b - start) / (end - start))) || 0;
    const steps = 1 + total - allocated;
    allocated = total;
    let samples: CurveSample[] = [];
    for (let s = 0; s <= steps; s++) {
      const frame = s === 0 ? a : s === steps ? b : a * (1 - s / steps) + b * (s / steps);
      const value = side(track, ch, mode, frame, index);
      samples.push({ frame, value });
      if (value === null && s > 0 && s < steps) {
        runs.push({ samples });
        samples = [];
      }
    }
    const jump = mode === 'value' && track.keys[index]?.easing === 'hold' &&
      track.keys[index + 1]?.frame === b && samples[samples.length - 1].value !== side(track, ch, mode, b, index + 1);
    runs.push(jump ? { samples, jumpAfter: true } : { samples });
    if (jump && b === end) runs.push({ samples: [point(b)] });
  }
  return runs;
}

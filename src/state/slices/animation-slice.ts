import {
  createTimeline,
  insertFrame as insertTimelineFrame,
  type Frame,
  type Timeline,
} from '../../anim/timeline';
import { tweenFrames, type EasingLike } from '../../anim/tween';
import type { GifFrameInput } from '../../io/gif';
import type { PlaybackMode } from '../../anim/playback';
import { downloadBytes } from '../../io/files';
import { flattenToRGBA } from '../../core/compositor';
import type { Layer, PaintDocument } from '../../types';
import { cloneLayerSnapshots, validActiveLayerId } from '../layer-snapshots';

let animFrameCounter = 0;

export function timelineFromLayers(layers: Layer[], fps = 12): Timeline {
  const timeline = createTimeline(fps);
  return {
    ...timeline,
    frames: [{
      ...timeline.frames[0],
      layers: cloneLayerSnapshots(layers),
    }],
    currentIndex: 0,
  };
}

export function clampTimelineIndex(timeline: Timeline, index: number): number {
  const max = Math.max(0, timeline.frames.length - 1);
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(Math.trunc(index), max));
}

export function snapshotCurrentTimelineFrame(timeline: Timeline, doc: PaintDocument): Timeline {
  const safeTimeline = timeline.frames.length > 0 ? timeline : timelineFromLayers(doc.layers, timeline.fps);
  const currentIndex = clampTimelineIndex(safeTimeline, safeTimeline.currentIndex);
  return {
    ...safeTimeline,
    currentIndex,
    frames: safeTimeline.frames.map((frame, index) => (
      index === currentIndex ? { ...frame, layers: cloneLayerSnapshots(doc.layers) } : frame
    )),
  };
}

function nextAnimFrameId(): string {
  animFrameCounter += 1;
  return `anim_frame_${animFrameCounter}`;
}

function cloneFrame(frame: Frame): Frame {
  return {
    ...frame,
    id: nextAnimFrameId(),
    layers: cloneLayerSnapshots(frame.layers),
  };
}

/**
 * Wave40 US-4204 — 中割り(tween)挿入の純粋ヘルパ。
 *
 * timeline の index 番フレームと次フレーム(index+1)の間に、tweenFrames で
 * count 枚の中割りフレームを生成して insertFrame で差し込んだ **新しい Timeline** を返す。
 * 副作用なし(元 timeline は不変)・決定論的(id は 'tween_<insertBase>_<n>' で命名)。
 *
 * - index が最終フレーム以降 / フレームが1枚以下 / count<=0 の場合は補間できないので
 *   元 timeline をそのまま(コピーで)返す。
 * - 中割りは insertFrame を index+1 から順に差し込む(挿入順を保つため後ろから入れる)。
 */
export function buildTweenInsertion(
  timeline: Timeline,
  index: number,
  count: number,
  easing?: EasingLike,
): Timeline {
  const frames = timeline.frames;
  const n = Math.max(0, Math.trunc(count));
  if (n <= 0 || frames.length < 2) {
    return { ...timeline, frames: [...frames] };
  }
  const from = clampTimelineIndex(timeline, index);
  if (from >= frames.length - 1) {
    return { ...timeline, frames: [...frames] };
  }

  const tweens = tweenFrames(frames[from], frames[from + 1], n, easing);
  // 決定論的に再 id 化(複数回挿入しても衝突しないよう挿入位置を含める)。
  const ided = tweens.map((frame, i) => ({
    ...frame,
    id: `tween_${from}_${i + 1}`,
  }));

  let next = timeline;
  // 後ろから差し込むと前段の挿入で index がずれない。
  for (let i = ided.length - 1; i >= 0; i -= 1) {
    next = insertTimelineFrame(next, from + 1, ided[i]);
  }
  return next;
}

/**
 * Wave40 US-4204 — GIF フレーム配列組み立ての純粋ヘルパ。
 *
 * timeline.frames から encodeGif 用の { rgba, delayMs } 配列を作る。
 * RGBA 化は副作用を持つ flatten コールバックに委譲する(ImageData を使う本番経路は
 * jsdom で動かないため、テストではダミーの flatten を注入して検証できる)。
 * delayMs は各フレームの durationMs をそのまま採用する。
 */
export function buildGifFrameInputs(
  frames: Frame[],
  flatten: (frame: Frame) => Uint8ClampedArray,
): GifFrameInput[] {
  return frames.map((frame) => ({
    rgba: flatten(frame),
    delayMs: frame.durationMs,
  }));
}

export interface AnimationSlice {
  timeline: Timeline;
  onionSkinEnabled: boolean;
  /** アニメ再生モード(once/loop/pingpong)。US-4204。 */
  playbackMode: PlaybackMode;

  // animation
  captureCurrentFrame: () => void;
  addAnimFrame: () => void;
  gotoAnimFrame: (index: number) => void;
  /** index 番フレームと次フレームの間に count 枚の中割りを挿入する(US-4204)。 */
  insertTweenFrames: (index: number, count: number, easing?: EasingLike) => void;
  /** 全フレームを RGBA 化しアニメ GIF を生成・ダウンロードする(US-4204, ブラウザ専用)。 */
  exportGif: () => Promise<void>;
  /** アニメ再生モードを設定する(US-4204)。 */
  setPlaybackMode: (mode: PlaybackMode) => void;
  setOnionSkin: (on: boolean) => void;
}

type AnimationState = AnimationSlice & {
  doc: PaintDocument;
  rev: number;
  isStroking: boolean;
};
type AnimationSet = (
  update:
    | Partial<AnimationState>
    | ((state: AnimationState) => Partial<AnimationState>),
) => void;
type AnimationGet = () => AnimationState;

export interface AnimationSliceDeps {
  initialLayers: Layer[];
  strokeBlocksEdits: (state: AnimationState) => boolean;
  recover: (patch: Partial<AnimationState>) => void;
}

// Identify the exact synchronous publication, without scanning cloned pixels
// or treating unrelated edits made by nested subscribers as a frame advance.
let publishing: Pick<AnimationState, 'doc' | 'timeline' | 'rev'> | undefined;
export function isFramePublication(state: AnimationState) {
  return publishing?.timeline === state.timeline && publishing.doc === state.doc && publishing.rev === state.rev;
}

export const createAnimationSlice = (
  set: AnimationSet,
  get: AnimationGet,
  deps: AnimationSliceDeps,
): AnimationSlice => ({
  timeline: timelineFromLayers(deps.initialLayers),
  onionSkinEnabled: false,
  playbackMode: 'loop',

  captureCurrentFrame: () => {
    const { doc, timeline } = get();
    set({ timeline: snapshotCurrentTimelineFrame(timeline, doc) });
  },
  addAnimFrame: () => {
    const state = get();
    if (deps.strokeBlocksEdits(state)) return;
    const { doc, timeline } = state;
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const sourceFrame = savedTimeline.frames[savedTimeline.currentIndex];
    const nextFrame = cloneFrame(sourceFrame);
    const frames = [...savedTimeline.frames, nextFrame];
    deps.recover({
      timeline: {
        ...savedTimeline,
        frames,
        currentIndex: frames.length - 1,
      },
    });
  },
  gotoAnimFrame: (index) => {
    const state = get();
    if (deps.strokeBlocksEdits(state)) return;
    const { doc, timeline } = state;
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const currentIndex = clampTimelineIndex(savedTimeline, index);
    const layers = cloneLayerSnapshots(savedTimeline.frames[currentIndex].layers);
    const patch = {
      doc: {
        ...doc,
        layers,
        activeLayerId: validActiveLayerId(layers, doc.activeLayerId),
      },
      timeline: {
        ...savedTimeline,
        currentIndex,
      },
      rev: get().rev + 1,
    };
    const outer = publishing;
    publishing = patch;
    try { deps.recover(patch); }
    finally { publishing = outer; }
  },
  insertTweenFrames: (index, count, easing) => {
    const state = get();
    if (deps.strokeBlocksEdits(state)) return;
    const { doc, timeline } = state;
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const previousFrames = new Set(savedTimeline.frames);
    const inserted = buildTweenInsertion(savedTimeline, index, count, easing);
    const frames = inserted.frames.map((frame) => previousFrames.has(frame) ? frame : { ...frame, id: nextAnimFrameId() });
    deps.recover({ timeline: { ...inserted, frames } });
  },
  exportGif: async () => {
    const { doc, timeline } = get();
    const savedTimeline = snapshotCurrentTimelineFrame(timeline, doc);
    const { width, height } = doc;
    // フレームもファイル名も、エンコーダの読み込みを待つ前に確定する。
    const frames = buildGifFrameInputs(savedTimeline.frames, (frame) =>
      flattenToRGBA({ ...doc, layers: frame.layers }),
    );
    const filename = `${doc.name}.gif`;
    const { encodeGif } = await import('../../io/gif');
    downloadBytes(encodeGif({ width, height, frames, loop: 0 }), 'image/gif', filename);
  },
  setPlaybackMode: (mode) => set({ playbackMode: mode }),
  setOnionSkin: (on) => set({ onionSkinEnabled: on }),
});

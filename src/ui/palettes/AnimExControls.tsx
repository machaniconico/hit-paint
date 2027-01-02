import { lazy, useId, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { LipPins, LipSyncSettings, MouthShape } from '../../domain/anim/lip-sync';
import { AudioSyncController, type AudioClipSpec, type AudioClockHost } from '../../domain/anim/audio-sync';
import {
  cameraPoseToMatrix, evaluatePreparedCamera, prepareCameraTrack, invertMat2D,
  clampCameraFrame, deleteCameraKey, insertCameraKey, normalizeChannelValue, patchCameraKey,
  type CameraEasing, type CameraKeyframe, type CameraPose, type EditResult,
} from '../../domain/anim/camera2d';
import { frameToSeconds, migrateLegacyTimeline, type RationalRate, type TimelineV3 } from '../../domain/anim/cel-bank';
import { decodePcm16Wav } from '../../io/audio-wav';
import { pickFile } from '../../io/files';
import { discardDisplay, requestDisplay, type DisplayReader } from '../playback-display';
import type { PlaybackMode } from '../../anim/playback';
import { isFramePublication, snapshotCurrentTimelineFrame } from '../../state/slices/animation-slice';
import { useStore } from '../../state/store';
import type { Viewport } from '../../types';
import { resolveCameraPreviewViewport } from '../viewport-zoom';
import { XdtsCheck } from './XdtsCheck';
import { LazyPart } from '../LazyPart';

const AudioWaveformLipSyncPanel = lazy(() => import('./AudioWaveformLipSyncPanel'));
const KeyframeGraphEditor = lazy(() => import('./KeyframeGraphEditor'));

function guardAudioKeys(e: React.KeyboardEvent) {
  if (e.key === 'Tab' || ((e.ctrlKey || e.metaKey) && !e.shiftKey && /^[so]$/i.test(e.key))) return;
  e.stopPropagation();
}

interface AudioDraft {
  offset: string;
  start: string;
  end: string;
}

interface LoadedAudio {
  name: string;
  samples: Float32Array;
  sampleRate: number;
  draft: AudioDraft;
}

interface AnimSessionState {
  keyframes: readonly CameraKeyframe[];
  audio?: LoadedAudio;
  lipSettings?: LipSyncSettings;
  lipPins?: LipPins;
}

const sessions = new Map<string, AnimSessionState>();
const emptySession: AnimSessionState = { keyframes: [] };

export const ANIM_RATES = {
  '24': { num: 24, den: 1 },
  '23.976': { num: 24000, den: 1001 },
  '12': { num: 12, den: 1 },
} satisfies Record<string, RationalRate>;

function snapshotTimesheet(rate: RationalRate): { timeline: TimelineV3; basename: string } {
  const { timeline, doc } = useStore.getState();
  const snapshot = snapshotCurrentTimelineFrame(timeline, doc);
  // Migration uses millisecond ticks. Give each source frame one tick to keep one sheet row per frame.
  const { timeline: migrated } = migrateLegacyTimeline({
    ...snapshot,
    frames: snapshot.frames.map((frame) => ({ ...frame, durationMs: 1 })),
  }, doc.width, doc.height);
  const names = new Map<string, string>();
  for (const frame of snapshot.frames) {
    for (const layer of frame.layers) {
      if (!names.has(layer.id)) names.set(layer.id, layer.name || layer.id);
    }
  }
  const migratedExposures = new Map(migrated.tracks.map((track) => [track.id, track.exposures]));
  const tracks = [...names].map(([id, name]) => {
    const celExposures = migratedExposures.get(id);
    const exposures = new Map<number, string | null>();
    let previous: string | null = null;
    for (let frameIndex = 0; frameIndex < migrated.totalFrames; frameIndex += 1) {
      // Layers without a pixel buffer retain their existing text exposure.
      const celId = celExposures?.get(frameIndex);
      const layer = celId ? undefined : snapshot.frames[frameIndex].layers.find((item) => item.id === id && !item.pixels);
      const current = celId ?? (layer ? layer.name || id : null);
      if (current !== previous) {
        exposures.set(frameIndex, current);
        previous = current;
      }
    }
    return { id, name, exposures };
  });
  return { timeline: { ...migrated, rate, tracks }, basename: doc.name || 'animation' };
}

export function getAnimSession(docId: string): AnimSessionState {
  return sessions.get(docId) ?? emptySession;
}

function clampDraft(draft: string, min: number, max: number, fallback: number): number {
  const value = draft.trim() === '' ? fallback : Number(draft);
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : fallback));
}

export function getAnimAudioClip(audio: LoadedAudio | undefined): AudioClipSpec | undefined {
  if (!audio) return;
  const duration = audio.samples.length / audio.sampleRate;
  const start = clampDraft(audio.draft.start, 0, duration, 0);
  return {
    id: audio.name,
    pcm: audio.samples,
    sampleRate: audio.sampleRate,
    offsetSec: clampDraft(audio.draft.offset, -10, 60, 0),
    trimStartSec: start,
    trimEndSec: clampDraft(audio.draft.end, start, duration, duration),
  };
}

/** Pan coordinates are offsets from the canvas center. Out-of-bounds pixels stay transparent. */
export function applyCameraPoseToRgba<T extends ArrayBufferLike>(
  src: Uint8ClampedArray<T>,
  width: number,
  height: number,
  pose: CameraPose,
): Uint8ClampedArray<T | ArrayBuffer> {
  if (pose.x === 0 && pose.y === 0 && pose.zoom === 1 && pose.rotationDeg === 0) return src;
  const [a, b, c, d, tx, ty] = invertMat2D(cameraPoseToMatrix({
    ...pose,
    x: pose.x + width / 2,
    y: pose.y + height / 2,
  }, width, height));
  const out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < height; y += 1) {
    const rowX = c * (y + 0.5) + tx;
    const rowY = d * (y + 0.5) + ty;
    for (let x = 0; x < width; x += 1) {
      const sx = Math.floor(a * (x + 0.5) + rowX);
      const sy = Math.floor(b * (x + 0.5) + rowY);
      if (sx < 0 || sx >= width || sy < 0 || sy >= height) continue;
      const from = (sy * width + sx) * 4;
      const to = (y * width + x) * 4;
      out[to] = src[from];
      out[to + 1] = src[from + 1];
      out[to + 2] = src[from + 2];
      out[to + 3] = src[from + 3];
    }
  }
  return out;
}

const silentClock: AudioClockHost = {
  nowSec: () => performance.now() / 1000,
  spawnNode: (clip, _start, generation) => ({
    generation, clipId: clip.id, stopped: true, stop() {},
  }),
};

function makeAudioClock(context: AudioContext, clip: AudioClipSpec, endTimelineSec: number): AudioClockHost {
  // Prepare the PCM before the controller takes its master-clock anchor.
  const buffer = context.createBuffer(1, clip.pcm.length, clip.sampleRate);
  buffer.getChannelData(0).set(clip.pcm);
  return {
    nowSec: () => context.currentTime,
    spawnNode(clip, from, generation) {
      const trimStart = clip.trimStartSec ?? 0;
      const trimEnd = clip.trimEndSec ?? clip.pcm.length / clip.sampleRate;
      const delay = Math.max(0, clip.offsetSec - from);
      const local = trimStart + Math.max(0, from - clip.offsetSec);
      const duration = Math.min(trimEnd - local, endTimelineSec - from - delay);
      const handle = { generation, clipId: clip.id, stopped: true, stop() {} };
      if (duration <= 0) return handle;

      const source = context.createBufferSource();
      source.buffer = buffer;
      const disconnect = () => {
        handle.stopped = true;
        source.onended = null;
        source.disconnect();
      };
      handle.stop = () => {
        try { source.stop(); } finally { disconnect(); }
      };
      source.onended = disconnect;
      source.connect(context.destination);
      try {
        source.start(context.currentTime + delay, local, duration);
        handle.stopped = false;
      } catch (error) {
        disconnect();
        throw error;
      }
      return handle;
    },
  };
}

interface PlaybackRun extends DisplayReader {
  prefetch?: ReturnType<typeof import('./anim-ex-prefetch').createPrefetch>;
  invalidate(): void;
  raf?: number;
  context?: AudioContext;
  controller?: AudioSyncController;
  unsubscribe: () => void;
}

function releaseAudioContext(context: AudioContext | undefined) {
  if (context && context.state !== 'closed') void context.close().catch(() => {});
}

function disposePlayback(run: PlaybackRun) {
  run.unsubscribe();
  discardDisplay(run.run);
  run.prefetch?.cancelTimer();
  run.prefetch?.scheduler.dispose();
  if (run.raf !== undefined) cancelAnimationFrame(run.raf);
  try { run.controller?.pause(); } finally { releaseAudioContext(run.context); }
}

function useAnimPlayback(docId: string, rate: RationalRate, mode: PlaybackMode, onStatus: (message: string) => void) {
  const active = useRef<PlaybackRun>();
  const [stats, setStats] = useState({ hits: 0, misses: 0 });
  const [playing, setPlaying] = useState(false);
  const clear = useCallback(() => {
    const run = active.current;
    active.current = undefined;
    if (run) disposePlayback(run);
  }, []);
  const stop = () => { clear(); setPlaying(false); };

  useLayoutEffect(() => {
    setPlaying(false);
    return clear;
  }, [clear, docId, rate, mode]);

  const play = async () => {
    if (active.current) return;
    const { timeline, gotoAnimFrame } = useStore.getState();
    const last = timeline.frames.length - 1;
    if (last < 0) return;
    const from = mode === 'once' && timeline.currentIndex === last ? 0 : timeline.currentIndex;
    const clip = getAnimAudioClip(getAnimSession(docId).audio);
    let advancing: number | undefined;
    let hits = 0;
    let misses = 0;
    const display = () => {
      if (active.current === run) requestDisplay(run, useStore.getState());
    };
    const run: PlaybackRun = {
      run: Symbol(),
      generation: 0,
      pull: (frame: number) => active.current === run ? run.prefetch?.scheduler.getForDisplay(frame) : undefined,
      count(hit: boolean) {
        if (active.current !== run) return;
        if (hit) hits++;
        else misses++;
        setStats({ hits, misses });
      },
      invalidate() {
        discardDisplay(run.run);
        run.generation++;
        run.prefetch?.cancelTimer();
        run.prefetch?.scheduler.invalidate();
        if (run.controller) display();
      },
      unsubscribe: useStore.subscribe((state, previous) => {
        if (active.current !== run) return;
        const { doc, timeline } = state;
        if (doc.id !== docId || state.pageSession !== previous.pageSession || state.project.id !== previous.project.id
          || doc.width !== previous.doc.width || doc.height !== previous.doc.height || timeline.fps !== previous.timeline.fps) {
          stop();
          return;
        }
        if (advancing === timeline.currentIndex && isFramePublication(state) && state.rev === previous.rev + 1) return;
        if (timeline !== previous.timeline) stop();
        else if (state.rev !== previous.rev || doc.layers !== previous.doc.layers
          || doc.colorProfile !== previous.doc.colorProfile) run.invalidate();
      }),
    };
    active.current = run;
    setStats({ hits, misses });
    setPlaying(true);
    void import('./anim-ex-prefetch').then(module => {
      if (active.current === run) run.prefetch = module.createPrefetch(module.createPlaybackFrameJob);
    }).catch(() => { /* The audio clock and synchronous stage remain available. */ });

    const showFrame = (frame: number, initial = false) => {
      const changed = useStore.getState().timeline.currentIndex !== frame;
      if (changed) {
        advancing = frame;
        try { gotoAnimFrame(frame); } finally { advancing = undefined; }
      }
      if ((changed || initial) && useStore.getState().timeline.currentIndex === frame) display();
    };

    try {
      const end = frameToSeconds(last + 1, rate);
      let host = silentClock;
      if (clip?.pcm.length && typeof AudioContext === 'function') {
        try {
          const context = new AudioContext();
          run.context = context;
          if (context.state !== 'running') await context.resume();
          if (active.current !== run) return;
          host = makeAudioClock(context, clip, end);
        } catch {
          if (active.current !== run) return;
          releaseAudioContext(run.context);
          run.context = undefined;
          onStatus('Web Audioを開始できないため、無音で再生します');
        }
      }
      const controller = new AudioSyncController(host, rate, clip ? [clip] : []);
      run.controller = controller;
      controller.play(frameToSeconds(from, rate));
      showFrame(from, true);
      const tick = () => {
        if (active.current !== run) return;
        try {
          const time = controller.getCurrentFrame();
          const n = last + 1;
          const phase = time % (2 * n);
          const reverse = mode === 'pingpong' && phase >= n;
          const frame = mode === 'once' ? Math.min(last, time) : reverse ? 2 * n - 1 - phase : time % n;
          // After a stall the very last frame can coincide with disposal.
          // Consume its display request before tearing down the run.
          const ending = mode === 'once' && time >= n;
          if (ending && useStore.getState().timeline.currentIndex !== last) flushSync(() => showFrame(frame));
          else showFrame(frame);
          if (active.current !== run) return;
          const state = useStore.getState();
          if (ending && state.timeline.currentIndex === last) return stop();
          if (run.prefetch && state.timeline.currentIndex === frame) {
            run.prefetch.scheduler.setWindow({
              frameCount: n, currentFrame: frame, direction: reverse ? -1 : 1, mode,
            }, state.doc.width, state.doc.height);
            run.prefetch.schedule();
          }
          run.raf = requestAnimationFrame(tick);
        } catch (error) {
          stop();
          onStatus(`再生失敗: ${String(error)}`);
        }
      };
      if (active.current === run) run.raf = requestAnimationFrame(tick);
    } catch (error) {
      stop();
      onStatus(`再生失敗: ${String(error)}`);
    }
  };

  return { play, playing, stop, stats, invalidate: () => active.current?.invalidate() };
}

function useCameraPreview(docId: string, active: boolean, pose: CameraPose, playing: boolean) {
  const preserveCenter = useRef(false);
  const baseline = useRef<Viewport>();

  useLayoutEffect(() => {
    const { doc, viewport, setViewport } = useStore.getState();
    if (!active || doc.id !== docId) return;
    const saved = { ...viewport };
    baseline.current = saved;
    // Enabling preview mid-run must not recenter the stage under the viewer.
    preserveCenter.current = playing;
    return () => {
      baseline.current = undefined;
      setViewport(saved);
    };
  }, [active, docId]);

  useLayoutEffect(() => {
    const base = baseline.current;
    if (!base) return;
    const { doc, setViewport } = useStore.getState();
    const stage = preserveCenter.current ? null : document.querySelector('.stage');
    setViewport(resolveCameraPreviewViewport(base, pose, doc, {
      width: stage?.clientWidth ?? 0,
      height: stage?.clientHeight ?? 0,
    }));
  }, [active, docId, pose]);
}

function NumberDraft({ label, value, min, max, onChange, onBlur }: {
  label: string;
  value: string;
  min: number;
  max: number;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  return (
    <label className="ex-row">
      <span>{label}</span>
      <input type="number" className="tabular-nums" aria-label={label} value={value}
        min={min} max={max} step="any" style={{ width: 96 }} onChange={(event) => onChange(event.target.value)} onBlur={onBlur} />
    </label>
  );
}

const cameraFields = [
  { id: 'x', label: 'パン X', min: -1_000_000, max: 1_000_000 },
  { id: 'y', label: 'パン Y', min: -1_000_000, max: 1_000_000 },
  { id: 'zoom', label: 'ズーム', min: 0.25, max: 4 },
  { id: 'rotationDeg', label: '回転 (°)', min: -180, max: 180 },
] as const;

type CameraPatch = Partial<Omit<CameraKeyframe, 'frame'>>;
function CameraEditor({ pose, current, candidate, enabled, onSave, onDelete }: {
  pose: CameraPose;
  current?: CameraKeyframe;
  candidate?: CameraKeyframe;
  enabled: boolean;
  onSave: (patch: CameraPatch) => void;
  onDelete: () => void;
}) {
  const base = current ?? pose;
  const [draft, setDraft] = useState<Partial<Record<keyof CameraPose, string>>>({});
  const [easing, setEasing] = useState<CameraEasing>();
  const previous = useRef(base);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = base;
    if (old === base) return;
    setDraft(fields => Object.fromEntries(cameraFields.filter(({ id }) =>
      id in fields && old[id] === base[id]).map(({ id }) => [id, fields[id]])));
  }, [base]);
  useLayoutEffect(() => setEasing(undefined), [current?.easing]);
  const value = (id: keyof CameraPose) => {
    const raw = (candidate ?? base)[id];
    const initial = current && id !== 'rotationDeg' ? raw : normalizeChannelValue(id, raw);
    return (!candidate && draft[id] !== undefined) ? draft[id]! : String(initial);
  };
  const clamp = ({ id, min, max }: typeof cameraFields[number]) =>
    clampDraft(value(id), min, max, id === 'zoom' ? 1 : 0);
  const save = () => {
    const fields = cameraFields.filter(({ id }) => !current || id in draft);
    onSave({ ...Object.fromEntries(fields.map(f => [f.id, clamp(f)])), ...(easing && { easing }) });
    setDraft({});
    setEasing(undefined);
  };

  return (
    <>
      {cameraFields.map((field) => (
        <NumberDraft key={field.id} label={field.label} value={value(field.id)} min={field.min} max={field.max}
          onChange={(value) => setDraft({ ...draft, [field.id]: value })}
          onBlur={() => { if (field.id in draft) setDraft({ ...draft, [field.id]: String(clamp(field)) }); }} />
      ))}
      <label className="ex-row">
        <span>イージング</span>
        <select aria-label="イージング" value={candidate?.easing ?? easing ?? current?.easing ?? 'linear'} onChange={(event) => setEasing(event.target.value as CameraEasing)}>
          <option value="linear">リニア</option>
          <option value="hold">ホールド</option>
          <option value="cubic-bezier">キュービックベジェ</option>
          <option value="catmull-rom">Catmull-Rom</option>
        </select>
      </label>
      <div className="ex-row">
        <button type="button" className="ex-btn" disabled={!enabled || !!candidate} onClick={save}>キー追加/更新</button>
        <button type="button" className="ex-btn" disabled={!current || !!candidate} onClick={onDelete}>キー削除</button>
      </div>
    </>
  );
}

export function AnimExControls({ docId, rate, onStatus }: {
  docId: string;
  rate: RationalRate;
  onStatus: (message: string) => void;
}) {
  const frame = useStore((state) => state.timeline.currentIndex);
  const frameCount = useStore((state) => state.timeline.frames.length);
  const gotoAnimFrame = useStore((state) => state.gotoAnimFrame);
  const [session, setSession] = useState(() => getAnimSession(docId));
  const [previewDocId, setPreviewDocId] = useState<string>();
  const [loading, setLoading] = useState(false);
  const pendingLoad = useRef<symbol>();
  const [mode, setMode] = useState<PlaybackMode>('once');
  const { play, playing, stop, stats, invalidate } = useAnimPlayback(docId, rate, loading || session.audio ? 'once' : mode, onStatus);

  useEffect(() => () => { pendingLoad.current = undefined; }, []);

  type Patch = Partial<AnimSessionState>;
  const update = (patch: Patch | ((current: AnimSessionState) => Patch)) => {
    if (useStore.getState().doc.id !== docId) return;
    const current = getAnimSession(docId);
    const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
    if (next.keyframes.length || next.audio || next.lipSettings || next.lipPins?.size) sessions.set(docId, next);
    else sessions.delete(docId);
    setSession(getAnimSession(docId));
  };
  const { keyframes, audio } = session;
  const [open, setOpen] = useState(false);
  const graphId = useId();
  const audioId = useId();
  const [audioOpen, setAudioOpen] = useState(false);
  const pin = (index?: number, shape?: MouthShape) => {
    const { doc, timeline } = useStore.getState();
    if (doc.id !== docId || !audio || getAnimSession(docId).audio?.samples !== audio.samples ||
        timeline.frames.length !== frameCount || (index !== undefined && clampCameraFrame(index, frameCount) !== index)) return false;
    update(current => {
      const lipPins = new Map(current.lipPins);
      if (index === undefined) lipPins.clear();
      else if (shape) lipPins.set(index, shape);
      else lipPins.delete(index);
      return { lipPins };
    });
    return true;
  };
  const cancelDrag = useRef<() => void>();
  const [draft, setDraft] = useState<{ result: EditResult; target: number | null }>();
  const [notice, setNotice] = useState('');
  const effective = draft?.result.keys ?? keyframes;
  const committed = useMemo(() => prepareCameraTrack(keyframes), [keyframes]);
  const track = useMemo(() => effective === keyframes ? committed : prepareCameraTrack(effective),
    [effective, keyframes, committed]);
  const displayFrame = draft?.target ?? frame;
  const basePose = useMemo(() => evaluatePreparedCamera(committed, frame), [committed, frame]);
  const pose = useMemo(() => track === committed && frame === displayFrame ? basePose : evaluatePreparedCamera(track, displayFrame),
    [track, committed, frame, displayFrame, basePose]);
  useCameraPreview(docId, previewDocId === docId && keyframes.length > 0, pose, playing);
  const current = frame < frameCount ? keyframes.find(k => k.frame === frame) : undefined;
  const latest = () => getAnimSession(docId).keyframes;
  const seek = (target: number) => {
    const state = useStore.getState();
    if (state.doc.id !== docId || clampCameraFrame(target, state.timeline.frames.length) !== target) return false;
    stop();
    if (state.timeline.currentIndex !== target) gotoAnimFrame(target);
    const after = useStore.getState();
    const ok = after.doc.id === docId && after.timeline.currentIndex === target;
    setNotice(ok ? '' : 'コマを移動できませんでした');
    return ok;
  };
  const commit = (result: EditResult, follow = false) => {
    stop();
    if (result.status !== 'applied' && result.status !== 'unchanged') {
      setNotice(result.status === 'occupied' ? '使用済みのコマです (occupied)' : 'キーを編集できません');
      return false;
    }
    if (follow && result.selectedFrame !== null && !seek(result.selectedFrame)) return false;
    if (result.status === 'applied') {
      update({ keyframes: result.keys });
      setNotice(result.selectedFrame === null ? 'キーを削除しました' : (result.selectedFrame + 1) + ' コマのキーを確定しました');
    } else setNotice('');
    return true;
  };
  const save = (patch: CameraPatch) => {
    const keys = latest();
    const added = current ? undefined : insertCameraKey(keys, frame, frameCount);
    if (added && added.status !== 'applied') return void commit(added);
    const result = patchCameraKey(added?.keys ?? keys, frame, frameCount, patch);
    commit(added && result.status === 'unchanged' ? added : result);
  };

  // Only the final pointer position can publish keys. Unsubscribe before our own seek.
  const begin = (source: number | null, release: () => void) => {
    if (cancelDrag.current || latest() !== keyframes || !seek(source ?? frame)) return;
    const start = useStore.getState().timeline;
    const valid = () => {
      const state = useStore.getState();
      return state.doc.id === docId && state.timeline.currentIndex === start.currentIndex &&
        state.timeline.frames === start.frames && latest() === keyframes;
    };
    const unsubscribe = useStore.subscribe(() => { if (!valid()) cancel(); });
    const cancel = (finish = false) => {
      if (cancelDrag.current !== cancel) return;
      cancelDrag.current = undefined;
      unsubscribe();
      release();
      setDraft(undefined);
      if (!finish) setNotice('操作を取り消しました');
    };
    cancelDrag.current = cancel;
    return (result: EditResult, finish: boolean) => {
      if (cancelDrag.current !== cancel || !valid()) { cancel(); return false; }
      if (!finish) {
        setDraft({ result, target: source === null ? null : result.selectedFrame });
        return true;
      }
      cancel(true);
      return commit(result, source !== null);
    };
  };
  useLayoutEffect(() => { cancelDrag.current?.(); }, [keyframes]);
  useLayoutEffect(() => () => cancelDrag.current?.(), []);

  const load = async () => {
    if (pendingLoad.current) return;
    const token = Symbol();
    pendingLoad.current = token;
    setLoading(true);
    try {
      const picked = await pickFile('.wav,audio/wav');
      if (!picked || pendingLoad.current !== token) return;
      const { samples, sampleRate } = decodePcm16Wav(new Uint8Array(picked.buffer));
      stop();
      setMode('once');
      update({
        lipPins: undefined,
        audio: { name: picked.name, samples, sampleRate, draft: { offset: '0', start: '0', end: String(samples.length / sampleRate) } },
      });
      onStatus(`WAV読込完了 (${picked.name})`);
    } catch (error) {
      if (pendingLoad.current === token) onStatus(`WAV読込失敗: ${String(error)}`);
    } finally {
      if (pendingLoad.current === token) {
        pendingLoad.current = undefined;
        setLoading(false);
      }
    }
  };

  const audioFields = audio && [
    { id: 'offset', label: '開始オフセット (秒)', min: -10, max: 60 },
    { id: 'start', label: 'トリム開始 (秒)', min: 0, max: audio.samples.length / audio.sampleRate },
    { id: 'end', label: 'トリム終了 (秒)', min: 0, max: audio.samples.length / audio.sampleRate },
  ] as const;
  const normalizeAudioDraft = () => {
    if (!audio) return;
    const clip = getAnimAudioClip(audio)!;
    update({ audio: { ...audio, draft: {
      offset: String(clip.offsetSec), start: String(clip.trimStartSec), end: String(clip.trimEndSec),
    } } });
  };

  const exportXdtsSheet = async () => {
    try {
      const { timeline, basename } = snapshotTimesheet(rate);
      const [{ exportXdts }, { downloadBlob }] = await Promise.all([
        import('../../io/xdts'),
        import('../../io/files'),
      ]);
      const text = exportXdts(timeline, { scene: basename, cut: '', name: basename });
      downloadBlob(new Blob([text], { type: 'application/json' }), `${basename}.xdts`);
      onStatus(`XDTS書出完了 (${timeline.totalFrames}コマ)`);
    } catch (error) {
      onStatus(`XDTS書出失敗: ${String(error)}`);
    }
  };

  const exportTimesheetCsvFile = async () => {
    try {
      const { timeline, basename } = snapshotTimesheet(rate);
      const [{ exportTimesheetCsv }, { downloadBlob }] = await Promise.all([
        import('../../io/xdts'),
        import('../../io/files'),
      ]);
      const text = exportTimesheetCsv(timeline);
      downloadBlob(new Blob([text], { type: 'text/csv' }), `${basename}.csv`);
      onStatus(`CSVタイムシート書出完了 (${timeline.totalFrames}コマ)`);
    } catch (error) {
      onStatus(`CSVタイムシート書出失敗: ${String(error)}`);
    }
  };

  return (
    <>
      <div className="ex-card">
        <h4>2Dカメラ</h4>
        <label className="ex-row">
          <span>カメラプレビュー</span>
          <input type="checkbox" aria-label="カメラプレビュー" checked={previewDocId === docId}
            onChange={(event) => { invalidate(); setPreviewDocId(event.target.checked ? docId : undefined); }} />
        </label>
        <CameraEditor key={`${docId}:${frame}:${Boolean(current)}`} pose={basePose} current={current}
          candidate={draft && effective.find(k => k.frame === displayFrame)} enabled={frameCount > 0}
          onSave={save} onDelete={() => commit(deleteCameraKey(latest(), frame, frameCount))} />
        {keyframes.length > 0 && (
          <>
            <div className="ex-status tabular-nums" role="group" aria-label="カメラ補間姿勢">
              X {pose.x.toFixed(2)} / Y {pose.y.toFixed(2)} / {pose.zoom.toFixed(2)}× / {pose.rotationDeg.toFixed(2)}°
            </div>
            <div className="ex-row" role="group" aria-label="カメラキーフレーム" style={{ flexWrap: 'wrap', justifyContent: 'flex-start' }}>
              {track.keys.filter(k => k.frame < frameCount).map((keyframe) => (
                <button key={keyframe.frame} type="button" className="ex-btn tabular-nums"
                  aria-current={keyframe.frame === frame ? 'true' : undefined} disabled={keyframe.frame >= frameCount}
                  onClick={() => { seek(keyframe.frame); }}>
                  {keyframe.frame + 1}コマ
                </button>
              ))}
            </div>
          </>
        )}
        <button type="button" className="ex-btn" aria-expanded={open} aria-controls={graphId}
          style={open ? { background: 'var(--studio-active-bg)', borderColor: 'var(--studio-accent)' } : undefined}
          onClick={e => {
            cancelDrag.current?.();
            setOpen(!open);
            setNotice('');
            e.currentTarget.focus();
          }}><svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"
            style={{ verticalAlign: 'middle', marginInlineEnd: 4 }}
            fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d={open ? 'M2 4l4 4 4-4' : 'M4 2l4 4-4 4'} />
          </svg>グラフエディタ</button>
        <section id={graphId} hidden={!open} aria-labelledby={graphId + '-title'}>
          {open && <>
            <h4 id={graphId + '-title'}>キーフレーム</h4>
            <LazyPart fallback={<div aria-busy="true">グラフを読み込み中…</div>}>
              <KeyframeGraphEditor keys={keyframes} track={track} frame={frame} count={frameCount}
                candidate={draft?.target ?? null} collision={draft?.result.status === 'occupied'}
                seek={seek} commit={commit} begin={begin} cancel={() => cancelDrag.current?.()} notice={notice} />
            </LazyPart>
          </>}
        </section>
      </div>
      <div className="ex-card">
        <h4>音声トラック</h4>
        <div className="ex-row">
          <button type="button" className="ex-btn" disabled={loading} onClick={() => void load()}>{loading ? 'WAV読込中…' : 'WAV読込'}</button>
          <button type="button" className="ex-btn" disabled={!audio || loading}
            onClick={() => { stop(); update({ audio: undefined, lipPins: undefined }); onStatus('音声を解除しました'); }}>音声解除</button>
        </div>
        {audio && <div className="ex-status" style={{ overflowWrap: 'anywhere' }}>{audio.name}</div>}
        {audio && audioFields && audioFields.map(({ id, ...field }) => (
          <NumberDraft key={id} {...field} value={audio.draft[id]}
            onChange={(value) => {
              if (playing) stop();
              update({ audio: { ...audio, draft: { ...audio.draft, [id]: value } } });
            }}
            onBlur={normalizeAudioDraft} />
        ))}
        <label className="ex-row" data-audio-keyboard-scope="" onKeyDown={guardAudioKeys}>
          <span>再生モード</span>
          <select aria-label="再生モード" value={audio || loading ? 'once' : mode} disabled={!!audio || loading}
            style={{ minHeight: 44 }} onChange={event => { stop(); setMode(event.target.value as PlaybackMode); }}>
            <option value="once">1回</option>
            <option value="loop">ループ</option>
            <option value="pingpong">往復</option>
          </select>
        </label>
        <div className="ex-row">
          <button type="button" className="ex-btn" disabled={playing || loading || !frameCount}
            onClick={() => { cancelDrag.current?.(); normalizeAudioDraft(); void play(); }}>再生</button>
          <button type="button" className="ex-btn" disabled={!playing} onClick={stop}>停止</button>
        </div>
        <output className="ex-status" aria-label="再生キャッシュ統計" aria-live="off">
          ヒット {stats.hits} / ミス {stats.misses} / {Math.round(100 * (stats.hits / (stats.hits + stats.misses || 1)))}%
        </output>
        <button type="button" className="ex-btn" style={{ minHeight: 44 }} disabled={!playing}
          onClick={invalidate}>キャッシュをクリア</button>
        <button type="button" className="ex-btn" data-audio-keyboard-scope="" aria-expanded={audioOpen}
          aria-controls={audioId} id={audioId + '-toggle'} style={{ minHeight: 44, whiteSpace: 'normal' }}
          onKeyDown={guardAudioKeys}
          onClick={e => {
            if (audioOpen) e.currentTarget.focus();
            setAudioOpen(!audioOpen);
          }}>
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none"
            style={{ verticalAlign: 'middle', marginInlineEnd: 4 }} stroke="currentColor" strokeWidth="1.5">
            <path d={audioOpen ? 'M2 4l4 4 4-4' : 'M4 2l4 4-4 4'} />
          </svg>波形・リップシンク</button>
        <section id={audioId} hidden={!audioOpen} aria-labelledby={audioId + '-toggle'}
          data-audio-keyboard-scope="" onKeyDown={guardAudioKeys}>
          {audioOpen && <LazyPart fallback={<div role="status" aria-busy="true">波形・リップシンクを読み込み中…</div>}>
            <AudioWaveformLipSyncPanel clip={getAnimAudioClip(audio)} rate={rate} count={frameCount} frame={frame}
              settings={session.lipSettings} pins={session.lipPins} pin={pin}
              configure={lipSettings => update({ lipSettings })}
              seek={target => { cancelDrag.current?.(); return seek(target); }} />
          </LazyPart>}
        </section>
      </div>
      <div className="ex-card">
        <h4>タイムシート書出</h4>
        <div className="ex-row">
          <button type="button" className="ex-btn" disabled={!frameCount}
            onClick={() => void exportXdtsSheet()}>XDTS書出</button>
          <button type="button" className="ex-btn" disabled={!frameCount}
            onClick={() => void exportTimesheetCsvFile()}>CSVシート</button>
        </div>
        <XdtsCheck />
      </div>
    </>
  );
}

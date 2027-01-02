import { useSyncExternalStore } from 'react';
import type { AppState } from '../state/app-state';
import type { RgbaFrame } from '../domain/anim/frame-prefetch-cache';

interface DisplayKey {
  run: symbol;
  generation: number;
  docId: string;
  pageSession: number;
  frameIndex: number;
  frameId: string;
  rev: number;
}
export interface DisplayReader {
  run: symbol;
  generation: number;
  pull(frame: number): RgbaFrame | undefined;
  count(hit: boolean): void;
}
let slot: DisplayKey | undefined;
let reader: DisplayReader | undefined;
let revision = 0;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const snapshot = () => revision;
export function usePlaybackRevision() {
  return useSyncExternalStore(subscribe, snapshot);
}

export function requestDisplay(owner: DisplayReader, { doc, timeline, rev, pageSession }: AppState) {
  const frameIndex = timeline.currentIndex;
  reader = owner;
  slot = { run: owner.run, generation: owner.generation, docId: doc.id, pageSession,
    frameIndex, frameId: timeline.frames[frameIndex].id, rev };
  revision++;
  listeners.forEach(notify => notify());
}

export function discardDisplay(run: symbol) {
  if (reader?.run === run) {
    slot = undefined;
    reader = undefined;
  }
}

// Borrow pixels only for this upload. The slot itself never owns a frame.
export function consumeDisplay(state: AppState, bypass: boolean) {
  const key = slot;
  const owner = reader;
  if (!owner || !key) return;
  discardDisplay(owner.run);
  if (bypass) return;
  const { timeline, doc } = state;
  const matches = key.run === owner.run && key.generation === owner.generation
    && key.docId === doc.id && key.pageSession === state.pageSession && key.rev === state.rev
    && key.frameIndex === timeline.currentIndex && key.frameId === timeline.frames[key.frameIndex]?.id;
  const value = matches ? owner.pull(key.frameIndex) : undefined;
  owner.count(!!value);
  return value;
}

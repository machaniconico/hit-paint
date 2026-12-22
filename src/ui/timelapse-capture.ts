/**
 * タイムラプスの自動録画。rev が進むたびに合成結果を 1 フレーム記録する。
 * useStore.withRollback で取り消された操作の記録は、ロールバック時に開始前のフレーム列へ戻して捨てる。
 */
import { composite } from '../core/compositor';
import type { TimelapseRecorder } from '../domain/workflow/timelapse';
import { useStore, type AppState } from '../state/store';

/** 録画を始め、止める関数を返す。onCount には記録後のフレーム数を渡す。 */
export function startTimelapseCapture(rec: TimelapseRecorder, onCount: (count: number) => void): () => void {
  let lastRev = -1;
  const capture = (s: AppState) => {
    if (s.rev === lastRev) return;
    lastRev = s.rev;
    const frame = composite(s.doc);
    if (rec.capture(frame.data, frame.width, frame.height, s.rev)) onCount(rec.frameCount);
  };
  capture(useStore.getState());
  const unsubscribe = useStore.subscribe(capture);
  const unhook = useStore.onRollback(() => {
    const restore = rec.snapshot();
    // ロールバックの setState で記録した分も捨て、その rev を記録済みにして後で拾い直さない。
    return () => {
      restore();
      lastRev = useStore.getState().rev;
      onCount(rec.frameCount);
    };
  });
  return () => {
    unsubscribe();
    unhook();
  };
}

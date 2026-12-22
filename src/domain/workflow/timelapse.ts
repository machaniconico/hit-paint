/**
 * Wave 4: CLIP STUDIO PAINT Timelapse Recorder (タイムラプス録画).
 * Captures downscaled snapshots on each committed revision within a bounded ring buffer,
 * keeping memory overhead tiny and exporting cleanly as sequential frames.
 */

export interface TimelapseFrame {
  readonly rev: number;
  readonly timestampMs: number;
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
}

export class TimelapseRecorder {
  private enabled = false;
  private readonly frames: TimelapseFrame[] = [];
  private readonly maxWidth: number;
  private readonly maxFrames: number;

  constructor(maxWidth = 640, maxFrames = 300) {
    this.maxWidth = Math.max(32, maxWidth);
    this.maxFrames = Math.max(10, maxFrames);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get frameCount(): number {
    return this.frames.length;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  clear(): void {
    this.frames.length = 0;
  }

  /** 今のフレーム列を覚え、その状態へ戻す関数を返す(取り消された操作の記録を捨てる)。 */
  snapshot(): () => void {
    const kept = this.frames.slice();
    return () => { this.frames.splice(0, this.frames.length, ...kept); };
  }

  getFrames(): readonly TimelapseFrame[] {
    return this.frames;
  }

  /**
   * Capture a downscaled snapshot of the composited canvas at revision `rev`.
   * Skips duplicate consecutive revisions.
   */
  capture(
    sourcePixels: Uint8ClampedArray,
    srcWidth: number,
    srcHeight: number,
    rev: number,
    timestampMs = Date.now(),
  ): boolean {
    if (!this.enabled) return false;
    const last = this.frames[this.frames.length - 1];
    if (last && last.rev === rev) return false;

    const scale = srcWidth > this.maxWidth ? this.maxWidth / srcWidth : 1;
    const dstW = Math.max(1, Math.round(srcWidth * scale));
    const dstH = Math.max(1, Math.round(srcHeight * scale));
    const dst = new Uint8ClampedArray(dstW * dstH * 4);

    for (let y = 0; y < dstH; y += 1) {
      const sy = Math.min(srcHeight - 1, Math.floor((y + 0.5) / scale));
      for (let x = 0; x < dstW; x += 1) {
        const sx = Math.min(srcWidth - 1, Math.floor((x + 0.5) / scale));
        const si = (sy * srcWidth + sx) * 4;
        const di = (y * dstW + x) * 4;
        dst[di] = sourcePixels[si];
        dst[di + 1] = sourcePixels[si + 1];
        dst[di + 2] = sourcePixels[si + 2];
        dst[di + 3] = sourcePixels[si + 3];
      }
    }

    if (this.frames.length >= this.maxFrames) {
      // Thin every other frame when hitting maxFrames to preserve full-session arc
      for (let i = this.frames.length - 1; i >= 1; i -= 2) {
        this.frames.splice(i, 1);
      }
    }

    this.frames.push({ rev, timestampMs, width: dstW, height: dstH, pixels: dst });
    return true;
  }
}

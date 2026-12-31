// Opposite corners need at most ceil(2 * sqrt(2) * 100_000 / 0.5) = 565_686 steps, below both engines' 1e6 limit.
export const MAX_STROKE_COORD = 100_000;

export function isValidStrokeCoord(x: number, y: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y)
    && Math.abs(x) <= MAX_STROKE_COORD && Math.abs(y) <= MAX_STROKE_COORD;
}

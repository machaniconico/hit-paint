import { useMemo } from 'react';
import { samplePressureCurve } from '../../domain/pressure-curve';
import { useStore } from '../../state/store';
import type { PressureCurve } from '../../types';

interface CurvePreset {
  readonly id: string;
  readonly label: string;
  readonly points: readonly number[];
}

const LINEAR_POINTS: readonly number[] = [0, 0.25, 0.5, 0.75, 1];

const CURVE_PRESETS: readonly CurvePreset[] = [
  { id: 'linear', label: 'リニア', points: LINEAR_POINTS },
  { id: 'soft', label: '軟らかめ', points: [0, 0.42, 0.68, 0.86, 1] },
  { id: 'hard', label: '硬め', points: [0, 0.08, 0.24, 0.55, 1] },
  { id: 's-curve', label: 'S字', points: [0, 0.12, 0.5, 0.88, 1] },
];

const GRAPH_WIDTH = 160;
const GRAPH_HEIGHT = 120;
const PLOT_LEFT = 12;
const PLOT_RIGHT = 152;
const PLOT_TOP = 10;
const PLOT_BOTTOM = 110;
const SAMPLE_STEPS = 40;

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function controlPoints(curve: PressureCurve | null | undefined): number[] {
  const source = curve && Array.isArray(curve.points) && curve.points.length > 0
    ? curve
    : { points: [...LINEAR_POINTS] };
  return [0, 0.25, 0.5, 0.75, 1].map((x) => clamp01(samplePressureCurve(source, x)));
}

function toPath(curve: PressureCurve): string {
  const commands: string[] = [];
  for (let i = 0; i <= SAMPLE_STEPS; i += 1) {
    const x = i / SAMPLE_STEPS;
    const y = clamp01(samplePressureCurve(curve, x));
    const px = PLOT_LEFT + x * (PLOT_RIGHT - PLOT_LEFT);
    const py = PLOT_TOP + (1 - y) * (PLOT_BOTTOM - PLOT_TOP);
    commands.push(`${i === 0 ? 'M' : 'L'}${px.toFixed(2)} ${py.toFixed(2)}`);
  }
  return commands.join(' ');
}

function samePoints(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) < 0.005);
}

export function PressureCurveEditor() {
  const curve = useStore((state) => state.brush.pressureCurve);
  const points = useMemo(() => controlPoints(curve), [curve]);

  const applyPoints = (nextPoints: readonly number[]) => {
    let previous = 0;
    const pressureCurve: PressureCurve = {
      points: nextPoints.map((point) => {
        previous = Math.max(previous, clamp01(point));
        return previous;
      }),
    };
    useStore.getState().setBrush({ pressureCurve });
  };

  const displayCurve: PressureCurve = curve && curve.points.length > 0
    ? curve
    : { points: [...LINEAR_POINTS] };
  const path = useMemo(() => toPath(displayCurve), [displayCurve]);

  const gridValues = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <svg
        width={GRAPH_WIDTH}
        height={GRAPH_HEIGHT}
        viewBox={`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`}
        role="img"
        aria-label="筆圧カーブプレビュー"
        style={{ display: 'block', background: 'var(--studio-bg)', border: '1px solid var(--studio-border)' }}
      >
        {gridValues.map((value) => {
          const gx = PLOT_LEFT + value * (PLOT_RIGHT - PLOT_LEFT);
          const gy = PLOT_TOP + (1 - value) * (PLOT_BOTTOM - PLOT_TOP);
          return (
            <g key={value}>
              <line
                x1={gx}
                y1={PLOT_TOP}
                x2={gx}
                y2={PLOT_BOTTOM}
                stroke="var(--studio-border)"
                strokeWidth={1}
              />
              <line
                x1={PLOT_LEFT}
                y1={gy}
                x2={PLOT_RIGHT}
                y2={gy}
                stroke="var(--studio-border)"
                strokeWidth={1}
              />
            </g>
          );
        })}
        <path
          className="pressure-curve-path"
          d={path}
          fill="none"
          stroke="var(--studio-accent)"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>

      <div className="ex-row" style={{ flexWrap: 'wrap', gap: 4 }}>
        {CURVE_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={samePoints(preset.points, points) ? 'ex-btn primary' : 'ex-btn'}
            aria-pressed={samePoints(preset.points, points)}
            onClick={() => applyPoints(preset.points)}
          >
            {preset.label}
          </button>
        ))}
      </div>

      {[0.25, 0.5, 0.75].map((x, index) => {
        const percent = Math.round(x * 100);
        const value = points[index + 1] ?? clamp01(samplePressureCurve(displayCurve, x));
        return (
          <label key={percent} className="ex-row ex-row-value">
            <span>{percent}%</span>
            <input
              type="range"
              aria-label={`筆圧カーブ ${percent}%`}
              min={0}
              max={1}
              step={0.01}
              value={value}
              onChange={(event) => {
                const next = [...points];
                next[index + 1] = Math.max(next[index], Math.min(next[index + 2], Number(event.target.value)));
                applyPoints(next);
              }}
            />
            <span className="tabular-nums">{Math.round(value * 100)}%</span>
          </label>
        );
      })}
    </div>
  );
}

export default PressureCurveEditor;

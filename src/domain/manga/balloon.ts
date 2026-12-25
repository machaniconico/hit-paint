/**
 * Phase 3 (M5): Manga Speech Balloons (フキダシ).
 * 4 balloon body shapes × 3 tail styles with seamless Polygon Union (zero internal seam lines
 * at the tail root) and re-editable horizontal/vertical text payload.
 */
import type { BalloonSpec, BalloonTail, BalloonTailStyle } from '../../types';
import type { Vec2 } from './panel-folder';

import { layoutVerticalJapanese, splitGlyphs, type PlacedGlyph } from './japanese-typeset';

export type { BalloonBodyShape, BalloonSpec, BalloonTail, BalloonTailStyle } from '../../types';

/** Signed distance to the balloon body (negative inside, positive outside). */
function bodySdf(spec: BalloonSpec, x: number, y: number): number {
  const dx = x - spec.cx;
  const dy = y - spec.cy;
  const nx = dx / Math.max(1, spec.rx);
  const ny = dy / Math.max(1, spec.ry);

  switch (spec.shape) {
    case 'ellipse': {
      const r = Math.hypot(nx, ny);
      return (r - 1) * Math.min(spec.rx, spec.ry);
    }
    case 'rounded-rect': {
      const cr = Math.min(spec.rx, spec.ry) * 0.25;
      const qx = Math.abs(dx) - (spec.rx - cr);
      const qy = Math.abs(dy) - (spec.ry - cr);
      return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cr;
    }
    case 'cloud': {
      const angle = Math.atan2(ny, nx);
      const bump = 1 + 0.08 * Math.abs(Math.sin(angle * 6));
      return (Math.hypot(nx, ny) - bump) * Math.min(spec.rx, spec.ry);
    }
    case 'flash': {
      const angle = Math.atan2(ny, nx);
      const spike = 1 + 0.18 * Math.cos(angle * 12);
      return (Math.hypot(nx, ny) - spike) * Math.min(spec.rx, spec.ry);
    }
  }
}

type DistanceField = (x: number, y: number) => number;
type Bounds = { left: number; top: number; right: number; bottom: number };

function polygonField(points: Vec2[]): DistanceField {
  const edges = points.map((a, i) => {
    const b = points[(i + 1) % points.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return { a, b, dx, dy, inverseLengthSq: 1 / Math.max(dx * dx + dy * dy, 1e-9) };
  });

  return (x, y) => {
    let inside = false;
    let distanceSq = Infinity;
    for (const { a, b, dx, dy, inverseLengthSq } of edges) {
      const wx = x - a.x;
      const wy = y - a.y;
      if ((a.y > y) !== (b.y > y) && wx < dx * wy / dy) inside = !inside;
      const t = Math.max(0, Math.min(1, (wx * dx + wy * dy) * inverseLengthSq));
      const ox = wx - dx * t;
      const oy = wy - dy * t;
      distanceSq = Math.min(distanceSq, ox * ox + oy * oy);
    }
    return Math.sqrt(distanceSq) * (inside ? -1 : 1);
  };
}

function buildTailField(spec: BalloonSpec, tail: BalloonTail): { distance: DistanceField; bounds: Bounds } {
  const cos = Math.cos(tail.baseAngleRad);
  const sin = Math.sin(tail.baseAngleRad);
  const halfWidth = tail.baseWidthPx * 0.5;
  const tip = { x: tail.tipX, y: tail.tipY };

  if (tail.style === 'thought') {
    const x = (spec.cx + cos * spec.rx) * 0.6 + tip.x * 0.4;
    const y = (spec.cy + sin * spec.ry) * 0.6 + tip.y * 0.4;
    const r = tail.baseWidthPx * 0.35;
    const tipRadius = tail.baseWidthPx * 0.2;
    return {
      bounds: {
        left: Math.min(x - r, tip.x - tipRadius), top: Math.min(y - r, tip.y - tipRadius),
        right: Math.max(x + r, tip.x + tipRadius), bottom: Math.max(y + r, tip.y + tipRadius),
      },
      distance: (px, py) => Math.min(Math.hypot(px - x, py - y) - r, Math.hypot(px - tip.x, py - tip.y) - tipRadius),
    };
  }

  const bx = spec.cx + cos * spec.rx * 0.75;
  const by = spec.cy + sin * spec.ry * 0.75;
  const left = [{ x: bx - sin * halfWidth, y: by + cos * halfWidth }];
  const right = [{ x: bx + sin * halfWidth, y: by - cos * halfWidth }];

  if (tail.style === 'curved') {
    const dx = tip.x - bx;
    const dy = tip.y - by;
    const length = Math.hypot(dx, dy);
    if (length > 0) {
      const offset = tail.curveOffset ?? length * 0.25;
      const qx = dx * 0.5 - dy / length * offset;
      const qy = dy * 0.5 + dx / length * offset;
      const segments = Math.max(8, Math.min(32, Math.ceil(Math.sqrt(length + Math.abs(offset)))));
      // Sample both tapered edges into a single outline, so sample joins carry no stroke.
      for (let i = 1; i < segments; i += 1) {
        const t = i / segments;
        const u = 1 - t;
        const x = bx + 2 * u * t * qx + t * t * dx;
        const y = by + 2 * u * t * qy + t * t * dy;
        const tx = u * qx + t * (dx - qx);
        const ty = u * qy + t * (dy - qy);
        const width = halfWidth * u / Math.hypot(tx, ty);
        left.push({ x: x - ty * width, y: y + tx * width });
        right.push({ x: x + ty * width, y: y - tx * width });
      }
    }
  }

  const outline = [...left, tip, ...right.reverse()];
  return {
    distance: polygonField(outline),
    bounds: {
      left: Math.min(...outline.map(({ x }) => x)), top: Math.min(...outline.map(({ y }) => y)),
      right: Math.max(...outline.map(({ x }) => x)), bottom: Math.max(...outline.map(({ y }) => y)),
    },
  };
}

/**
 * Unified signed distance field: Union(body, tail_0, tail_1, ...) = min(d_body, d_tails...).
 * A tail root inside the body uses the negative body distance,
 * so only the boundary of the combined silhouette is stroked.
 */
export function evaluateBalloonUnionSdf(spec: BalloonSpec, x: number, y: number): number {
  let d = bodySdf(spec, x, y);
  for (const tail of spec.tails) {
    d = Math.min(d, buildTailField(spec, tail).distance(x, y));
  }
  return d;
}

/**
 * Rasterize the seamless union balloon (fill + outer border only, zero internal root lines).
 */
export function rasterizeBalloon(
  spec: BalloonSpec,
  width: number,
  height: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  const sw = spec.strokeWidth;
  const { fillColor, strokeColor } = spec;
  const edge = 0.5;

  const tails = spec.tails.map((tail) => buildTailField(spec, tail));
  const bodyScale = spec.shape === 'flash' ? 1.18 : spec.shape === 'cloud' ? 1.08 : 1;
  const bodyRx = Math.max(1, spec.rx);
  const bodyRy = Math.max(1, spec.ry);
  // Radial body fields scale distance by the smaller radius.
  const edgeScale = spec.shape === 'rounded-rect' ? 0 : edge / Math.max(1, Math.min(spec.rx, spec.ry));
  const rx = bodyRx * (bodyScale + edgeScale);
  const ry = bodyRy * (bodyScale + edgeScale);
  const body = { left: spec.cx - rx, top: spec.cy - ry, right: spec.cx + rx, bottom: spec.cy + ry };
  const bounds = [body, ...tails.map((tail) => tail.bounds)];
  const left = Math.max(0, Math.floor(Math.min(...bounds.map((b) => b.left)) - edge));
  const top = Math.max(0, Math.floor(Math.min(...bounds.map((b) => b.top)) - edge));
  const right = Math.min(width, Math.ceil(Math.max(...bounds.map((b) => b.right)) + edge));
  const bottom = Math.min(height, Math.ceil(Math.max(...bounds.map((b) => b.bottom)) + edge));

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      let d = bodySdf(spec, px, py);
      for (const { bounds, distance } of tails) {
        if (d <= Math.min(-sw, -edge)) break;
        if (px >= bounds.left - edge && px <= bounds.right + edge
          && py >= bounds.top - edge && py <= bounds.bottom + edge) {
          d = Math.min(d, distance(px, py));
        }
      }
      if (d >= edge) continue;

      const coverage = Math.min(1, edge - d);
      const strokeMix = sw > 0 ? Math.max(0, Math.min(1, d + sw)) : 0;
      const idx = (y * width + x) * 4;
      if (strokeMix === 0 || strokeMix === 1) {
        const color = strokeMix === 0 ? fillColor : strokeColor;
        out[idx] = color.r;
        out[idx + 1] = color.g;
        out[idx + 2] = color.b;
        out[idx + 3] = color.a * coverage;
      } else {
        // Blend in premultiplied space so translucent colors don't create fringes.
        const fillAlpha = fillColor.a * (1 - strokeMix);
        const strokeAlpha = strokeColor.a * strokeMix;
        const alpha = fillAlpha + strokeAlpha;
        if (alpha === 0) continue;
        out[idx] = (fillColor.r * fillAlpha + strokeColor.r * strokeAlpha) / alpha;
        out[idx + 1] = (fillColor.g * fillAlpha + strokeColor.g * strokeAlpha) / alpha;
        out[idx + 2] = (fillColor.b * fillAlpha + strokeColor.b * strokeAlpha) / alpha;
        out[idx + 3] = alpha * coverage;
      }
    }
  }
  return out;
}

/** Add a tail in the direction with the most space from the existing roots. */
export function addBalloonTail(spec: BalloonSpec, style: BalloonTailStyle = 'straight', maxTails = 4): BalloonSpec {
  if (spec.tails.length >= maxTails) return spec;
  const candidates = [Math.PI / 2, Math.PI * 0.78, Math.PI * 0.22, -Math.PI / 2, Math.PI, 0];
  let baseAngleRad = candidates[0];
  let largestGap = -Infinity;
  for (const angle of candidates) {
    const gap = Math.min(...spec.tails.map((tail) => Math.acos(Math.cos(angle - tail.baseAngleRad))));
    if (gap > largestGap) {
      largestGap = gap;
      baseAngleRad = angle;
    }
  }
  const tail: BalloonTail = {
    style,
    baseAngleRad,
    baseWidthPx: Math.max(10, Math.min(spec.rx, spec.ry) * 0.65),
    tipX: spec.cx + Math.cos(baseAngleRad) * spec.rx * 1.7,
    tipY: spec.cy + Math.sin(baseAngleRad) * spec.ry * 1.7,
  };
  return { ...spec, tails: [...spec.tails, tail] };
}

export function removeBalloonTail(spec: BalloonSpec, index = spec.tails.length - 1): BalloonSpec {
  if (!Number.isInteger(index) || index < 0 || index >= spec.tails.length) return spec;
  return { ...spec, tails: spec.tails.filter((_, i) => i !== index) };
}

function layoutHorizontalText(text: string, fontSizePx: number, maxWidth: number): PlacedGlyph[] {
  const glyphs: PlacedGlyph[] = [];
  const lineHeight = fontSizePx * 1.2;
  let lineStart = 0;
  let lineWidth = 0;
  let line = 0;

  const finishLine = () => {
    for (let i = lineStart; i < glyphs.length; i += 1) {
      glyphs[i] = { ...glyphs[i], x: glyphs[i].x - lineWidth * 0.5 };
    }
    lineStart = glyphs.length;
    lineWidth = 0;
    line += 1;
  };

  for (const textGlyph of splitGlyphs(text)) {
    if (textGlyph === '\n') {
      finishLine();
      continue;
    }
    const advance = fontSizePx * (/^[\x00-\x7f]$/.test(textGlyph) ? 0.55 : 1);
    if (lineWidth > 0 && lineWidth + advance > maxWidth) finishLine();
    glyphs.push({
      text: textGlyph, x: lineWidth + advance * 0.5, y: line * lineHeight,
      fontSizePx, rotateDeg: 0, isRuby: false, isTatechuyoko: false, columnIndex: line,
    });
    lineWidth += advance;
  }
  finishLine();
  return glyphs;
}

/** The flash valleys are at 0.82 of the radii. Keep the clip inside the fill. */
export function balloonTextClipScale(spec: BalloonSpec): number {
  const flash = spec.shape === 'flash';
  const innerScale = (flash ? 0.82 : 1) - spec.strokeWidth / Math.min(spec.rx, spec.ry);
  return Math.min(innerScale, flash ? 0.78 : spec.shape === 'rounded-rect' ? 0.92 : 0.86);
}

/** Lay out glyph boxes inside the same ellipse used to clip the canvas text. */
export function layoutBalloonText(spec: BalloonSpec, opts?: { fontSizePx?: number }): PlacedGlyph[] {
  if (!Number.isFinite(spec.rx) || !Number.isFinite(spec.ry) || spec.rx <= 0 || spec.ry <= 0
    || !Number.isFinite(spec.cx) || !Number.isFinite(spec.cy)) return [];
  const text = spec.text.trim().replace(/\r\n?/g, '\n');
  if (!text) return [];

  // A corner at (0.7, 0.7) of the clip radii sits strictly inside the ellipse.
  const boxScale = balloonTextClipScale(spec) * 0.7;
  if (!(boxScale > 0)) return [];
  const maxWidth = Math.min(spec.rx * boxScale * 2, Number.MAX_SAFE_INTEGER);
  const maxHeight = Math.min(spec.ry * boxScale * 2, Number.MAX_SAFE_INTEGER);
  let fontSizePx = Math.max(8, opts?.fontSizePx ?? Math.min(spec.rx, spec.ry) * 0.38);
  if (!Number.isFinite(fontSizePx)) return [];
  for (;;) {
    const glyphs = spec.vertical
      ? layoutVerticalJapanese(text, { fontSizePx, maxColumnHeightPx: maxHeight }).glyphs
      : layoutHorizontalText(text, fontSizePx, maxWidth);
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const glyph of glyphs) {
      const half = glyph.fontSizePx * 0.5;
      left = Math.min(left, glyph.x - half);
      right = Math.max(right, glyph.x + half);
      top = Math.min(top, glyph.y - half);
      bottom = Math.max(bottom, glyph.y + half);
    }
    const centerX = spec.vertical ? (left + right) * 0.5 : 0;
    const centerY = (top + bottom) * 0.5;
    const width = spec.vertical ? right - left : 2 * Math.max(-left, right);
    const scale = Math.min(1, maxWidth / width, maxHeight / (bottom - top));
    if (!(scale > 0)) return [];
    const nextSize = Math.max(8, Math.floor(fontSizePx * scale));
    if (opts?.fontSizePx !== undefined || scale === 1 || nextSize >= fontSizePx) {
      // At the minimum wrapping size, scale the full layout to retain every glyph.
      return glyphs.map((glyph) => ({
        ...glyph,
        x: spec.cx + (glyph.x - centerX) * scale,
        y: spec.cy + (glyph.y - centerY) * scale,
        fontSizePx: glyph.fontSizePx * scale,
      }));
    }
    fontSizePx = nextSize;
  }
}

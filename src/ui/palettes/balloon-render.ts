import { cssFamily } from '../../platform/browser/font-family-css';
import { balloonTextClipScale, layoutBalloonText, rasterizeBalloon, type BalloonSpec } from '../../domain/manga/balloon';

export function renderBalloonWithText(
  spec: BalloonSpec,
  width: number,
  height: number,
  fontFamily = 'sans-serif',
  { throwOnError = false }: { throwOnError?: boolean } = {},
): Uint8ClampedArray {
  const pixels = rasterizeBalloon(spec, width, height);
  if (width === 0 || height === 0 || !spec.text.trim()) return pixels;

  try {
    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : typeof CanvasRenderingContext2D !== 'undefined' && typeof document !== 'undefined'
        ? document.createElement('canvas')
        : null;
    if (!canvas) {
      if (throwOnError) throw new Error('Balloon text rendering requires a 2D canvas');
      return pixels;
    }
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (throwOnError) throw new Error('Balloon text rendering requires a 2D canvas context');
      return pixels;
    }

    const image = ctx.createImageData(width, height);
    image.data.set(pixels);
    ctx.putImageData(image, 0, 0);
    const glyphs = layoutBalloonText(spec);
    if (!glyphs.length) return pixels;
    const scale = balloonTextClipScale(spec);
    ctx.beginPath();
    ctx.ellipse(spec.cx, spec.cy, spec.rx * scale, spec.ry * scale, 0, 0, Math.PI * 2);
    ctx.clip();

    const stroke = spec.strokeColor;
    ctx.fillStyle = `rgba(${stroke.r}, ${stroke.g}, ${stroke.b}, ${stroke.a / 255})`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const token = cssFamily(fontFamily);
    const family = token && token !== 'sans-serif' ? `${token}, sans-serif` : 'sans-serif';
    for (const glyph of glyphs) {
      ctx.font = `${glyph.fontSizePx}px ${family}`;
      const metrics = ctx.measureText(glyph.text);
      // Fit the actual ink, including ruby and fallback glyphs, in its layout box.
      const extent = Math.max(metrics.actualBoundingBoxLeft, metrics.actualBoundingBoxRight,
        metrics.actualBoundingBoxAscent, metrics.actualBoundingBoxDescent);
      const fit = extent > glyph.fontSizePx / 2 ? (glyph.fontSizePx / 2) / extent : 1;
      if (glyph.rotateDeg || fit < 1) {
        ctx.save();
        ctx.translate(glyph.x, glyph.y);
        if (glyph.rotateDeg) ctx.rotate(glyph.rotateDeg * Math.PI / 180);
        if (fit < 1) ctx.scale(fit, fit);
        ctx.fillText(glyph.text, 0, 0);
        ctx.restore();
      } else {
        ctx.fillText(glyph.text, glyph.x, glyph.y);
      }
    }
    return ctx.getImageData(0, 0, width, height).data;
  } catch (error) {
    if (throwOnError) throw error;
    return pixels;
  }
}

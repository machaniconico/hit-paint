/** screen px -> document px, inverting pan/rotate/zoom (applied in that order). */
export function screenToDoc(
  sx: number,
  sy: number,
  vp: { panX: number; panY: number; zoom: number; rotation: number },
) {
  const x = sx - vp.panX;
  const y = sy - vp.panY;
  const cos = Math.cos(-vp.rotation);
  const sin = Math.sin(-vp.rotation);
  const rx = x * cos - y * sin;
  const ry = x * sin + y * cos;
  return { x: rx / vp.zoom, y: ry / vp.zoom };
}

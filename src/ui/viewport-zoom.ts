import type { CameraPose } from '../domain/anim/camera2d';
import type { Viewport } from '../types';

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 32;

export const isValidZoom = (zoom: number): boolean => Number.isFinite(zoom) && zoom > 0;

type Size = { width: number; height: number };

export function resolveCameraPreviewViewport(
  base: Viewport, pose: CameraPose, docSize: Size, stageSize: Size,
): Viewport {
  const centerX = docSize.width / 2;
  const centerY = docSize.height / 2;
  const baseRotation = Number.isFinite(base.rotation) ? base.rotation : 0;
  const basePanX = Number.isFinite(base.panX) ? base.panX : 0;
  const basePanY = Number.isFinite(base.panY) ? base.panY : 0;
  const validBaseZoom = isValidZoom(base.zoom);
  const baseZoom = validBaseZoom ? base.zoom : MIN_ZOOM;
  const measured = stageSize.width > 0 && stageSize.height > 0;
  const cx = measured ? stageSize.width / 2
    : basePanX + (centerX * Math.cos(baseRotation) - centerY * Math.sin(baseRotation)) * baseZoom;
  const cy = measured ? stageSize.height / 2
    : basePanY + (centerX * Math.sin(baseRotation) + centerY * Math.cos(baseRotation)) * baseZoom;
  const candidate = validBaseZoom && isValidZoom(pose.zoom) ? baseZoom * pose.zoom : baseZoom;
  const target = isValidZoom(candidate) ? candidate : baseZoom;
  const zoom = Math.min(MAX_ZOOM, baseZoom < MIN_ZOOM ? target : Math.max(MIN_ZOOM, target));
  const rotation = baseRotation - (Number.isFinite(pose.rotationDeg) ? pose.rotationDeg : 0) * (Math.PI / 180);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const x = centerX + pose.x;
  const y = centerY + pose.y;
  const panX = cx - (x * cos - y * sin) * zoom;
  const panY = cy - (x * sin + y * cos) * zoom;
  return {
    zoom, rotation,
    panX: Number.isFinite(panX) ? panX : 0,
    panY: Number.isFinite(panY) ? panY : 0,
  };
}

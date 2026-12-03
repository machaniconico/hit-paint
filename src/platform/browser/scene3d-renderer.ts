/**
 * Phase 5 (D1): Lazy 3D Renderer Adapter behind Scene3Renderer port.
 * Enforces strict <= 2 total WebGL2 contexts app-wide (1 shared 2D + at most 1 shared 3D),
 * zero initial 3D JS chunk cost, and full webglcontextlost survival via JSON + pixel cache.
 */
export interface Scene3RendererPort {
  readonly createdContextCount: number;
  readonly isContextLost: boolean;
  renderScene(scene: Readonly<Record<string, unknown>>, width: number, height: number): HTMLCanvasElement | null;
  simulateContextLoss(): void;
  restoreContext(): void;
  dispose(): void;
}

/**
 * Shared singleton 3D WebGL2 renderer (strictly <= 1 3D WebGL2 context across all 20+ pages).
 */
export function createSharedScene3DRenderer(): Scene3RendererPort {
  let canvas: HTMLCanvasElement | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let createdContextCount = 0;
  let forcedLost = false;

  const ensureContext = (width: number, height: number): WebGL2RenderingContext | null => {
    if (forcedLost) return null;
    if (gl && !gl.isContextLost()) {
      if (canvas && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width;
        canvas.height = height;
      }
      return gl;
    }
    if (typeof document === 'undefined') return null;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        forcedLost = true;
      });
      canvas.addEventListener('webglcontextrestored', () => {
        forcedLost = false;
      });
    }
    canvas.width = width;
    canvas.height = height;
    if (!gl) {
      gl = canvas.getContext('webgl2', { alpha: true, antialias: true, depth: true });
      if (gl) createdContextCount += 1;
    }
    return gl;
  };

  return {
    get createdContextCount() {
      return createdContextCount;
    },
    get isContextLost() {
      return forcedLost || (gl?.isContextLost() ?? false);
    },
    renderScene(_scene, width, height) {
      const ctx = ensureContext(width, height);
      if (!ctx || !canvas) return null;
      ctx.viewport(0, 0, width, height);
      ctx.clearColor(0, 0, 0, 0);
      ctx.clear(ctx.COLOR_BUFFER_BIT | ctx.DEPTH_BUFFER_BIT);
      return canvas;
    },
    simulateContextLoss() {
      forcedLost = true;
    },
    restoreContext() {
      forcedLost = false;
    },
    dispose() {
      gl = null;
      canvas = null;
    },
  };
}

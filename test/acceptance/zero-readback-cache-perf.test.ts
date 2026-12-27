import { describe, expect, it, vi } from 'vitest';

import { createDocument, createLayerMask, createRasterLayer } from '../../src/core/document';
import { createZeroReadbackPresenter } from '../../src/platform/browser/viewport-presenter';

type Texture = { id: number; sample?: number[]; dimensions?: number[]; format?: string };

function mockPresenter(layerTextureBudgetBytes?: number) {
  const canvas = document.createElement('canvas');
  const live = new Set<Texture>();
  const deleted: Texture[] = [];
  const uploads: Array<{ tex: Texture; data: Uint8ClampedArray | null; dimensions: number[] }> = [];
  const patches: Array<{ tex: Texture; data: Uint8ClampedArray; rect: number[] }> = [];
  const clears: Array<{ tex: Texture; rgba: number[]; scissor: boolean }> = [];
  const draws: Array<{ target: Texture | null; source: number[]; clip?: number[]; opacity: number; blend: number }> = [];
  const units: Texture[] = [];
  const uniforms = new Map<string, number>();
  const readPixels = vi.fn();
  let id = 0;
  let unit = 0;
  let boundFbo = false;
  let attachment: Texture | null = null;
  let rgba = [0, 0, 0, 0];
  let scissor = false;
  let lost = false;
  let screen: number[] = [];

  const bound = () => {
    const tex = units[unit];
    expect(live.has(tex)).toBe(true);
    return tex;
  };
  const sample = (tex: Texture) => {
    expect(live.has(tex)).toBe(true);
    expect(tex.sample).toBeDefined();
    return tex.sample!;
  };
  const methods = {
    readPixels,
    isContextLost: () => lost,
    getError: () => 'NO_ERROR',
    getParameter: (name: string) => name === 'MAX_TEXTURE_SIZE' ? 8192 : [8192, 8192],
    createTexture: () => {
      const tex = { id: ++id };
      live.add(tex);
      return tex;
    },
    deleteTexture: (tex: Texture) => {
      expect(live.delete(tex)).toBe(true);
      deleted.push(tex);
    },
    activeTexture: (name: string) => { unit = Number(name.slice(7)); },
    bindTexture: (_target: string, tex: Texture) => { units[unit] = tex; },
    bindFramebuffer: (_target: string, fbo: object | null) => { boundFbo = !!fbo; },
    framebufferTexture2D: (_target: string, _slot: string, _textureTarget: string, tex: Texture) => {
      expect(boundFbo && live.has(tex)).toBe(true);
      attachment = tex;
    },
    texImage2D: (_target: string, _level: number, _internalFormat: string, w: number, h: number,
      _border: number, format: string, _type: string, data: Uint8ClampedArray | null) => {
      const tex = bound();
      tex.dimensions = [w, h];
      tex.format = format;
      tex.sample = data ? Array.from(data.subarray(0, 4)) : [0, 0, 0, 0];
      uploads.push({ tex, data, dimensions: [w, h] });
    },
    texSubImage2D: (_target: string, _level: number, x: number, y: number, w: number, h: number,
      format: string, _type: string, data: Uint8ClampedArray) => {
      const tex = bound();
      sample(tex);
      expect(format).toBe(tex.format);
      if (x === 0 && y === 0) tex.sample = Array.from(data.subarray(0, 4));
      patches.push({ tex, data, rect: [x, y, w, h] });
    },
    copyTexImage2D: () => {
      expect(boundFbo).toBe(true);
      expect(attachment).not.toBe(bound());
      const tex = bound();
      tex.sample = [...sample(attachment!)];
      tex.dimensions = attachment!.dimensions;
      tex.format = attachment!.format;
    },
    copyTexSubImage2D: () => {
      sample(bound());
      methods.copyTexImage2D();
    },
    enable: (cap: string) => { if (cap === 'SCISSOR_TEST') scissor = true; },
    disable: (cap: string) => { if (cap === 'SCISSOR_TEST') scissor = false; },
    clearColor: (...color: number[]) => { rgba = color; },
    clear: (mask: string) => {
      expect(mask).toBe('COLOR_BUFFER_BIT');
      expect(boundFbo).toBe(true);
      const tex = attachment!;
      sample(tex);
      clears.push({ tex, rgba, scissor });
      tex.sample = [...rgba];
    },
    getUniformLocation: (_program: object, name: string) => name,
    uniform1i: (name: string, value: number) => { uniforms.set(name, value); },
    uniform1f: (name: string, value: number) => { uniforms.set(name, value); },
    drawArrays: () => {
      const target = boundFbo ? attachment : null;
      const enabledUnits = [0, 1, ...(uniforms.get('u_hasMask') ? [2] : []), ...(uniforms.get('u_hasClipMask') ? [3] : [])];
      for (const i of enabledUnits) {
        sample(units[i]);
        expect(units[i]).not.toBe(target);
      }
      const source = sample(units[1]);
      const opacity = uniforms.get('u_opacity')!;
      const blend = uniforms.get('u_blendMode')!;
      const clip = uniforms.get('u_hasClipMask') ? [...sample(units[3])] : undefined;
      draws.push({ target, source: [...source], clip, opacity, blend });
      // Track one pixel for the transparent and opaque passes in these tests.
      const maskedOut = uniforms.get('u_hasMask') && sample(units[2])[0] === 0;
      const color = opacity > 0 && source[3] > 0 && !maskedOut && clip?.[3] !== 0 ? source : sample(units[0]);
      if (target) target.sample = [...color];
      else screen = [...color];
    },
  };
  const gl = new Proxy(methods as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (/^[A-Z_0-9]+$/.test(name) ? name : () => ({})),
  }) as unknown as WebGL2RenderingContext;
  vi.spyOn(canvas, 'getContext').mockReturnValue(gl);
  const presenter = createZeroReadbackPresenter(canvas, { layerTextureBudgetBytes })!;
  return {
    presenter, live, deleted, uploads, patches, clears, draws, readPixels,
    get screen() { return screen; },
    get clipTexture() { return uniforms.get('u_hasClipMask') ? units[3] : undefined; },
    resetCalls() {
      uploads.length = patches.length = clears.length = draws.length = deleted.length = 0;
    },
    lose() {
      lost = true;
      live.clear();
      const event = new Event('webglcontextlost', { cancelable: true });
      canvas.dispatchEvent(event);
      return event;
    },
    restore() {
      lost = false;
      units.length = 0;
      attachment = null;
      boundFbo = false;
      canvas.dispatchEvent(new Event('webglcontextrestored'));
    },
  };
}

function scene(count: number) {
  const doc = createDocument(2, 2);
  const layers = Array.from({ length: count }, (_, i) => createRasterLayer(2, 2, `Layer ${i}`, {
    r: i + 1, g: 0, b: 0, a: 255,
  }));
  return { ...doc, layers, activeLayerId: layers[count - 1].id };
}

const dirty = { x: 0, y: 0, width: 1, height: 1 };

describe('Zero-readback presenter texture cache', () => {
  it('reuses scratch and both sides of a 20-layer chain across common edits', () => {
    const gpu = mockPresenter();
    const { presenter } = gpu;
    const doc = scene(20);
    const assertZeroReadback = () => {
      expect(gpu.readPixels).not.toHaveBeenCalled();
      expect(presenter.readbackCount).toBe(0);
    };
    const render = () => {
      expect(presenter.setDocument(doc, doc.activeLayerId)).toBe(true);
      assertZeroReadback();
    };
    render();
    expect(gpu.uploads.filter(upload => upload.data === null)).toHaveLength(4);
    expect(gpu.uploads.filter(upload => upload.data !== null)).toHaveLength(20);
    expect(gpu.patches).toHaveLength(0);
    const activeTex = gpu.uploads.find(upload => upload.data === doc.layers[19].pixels)!.tex;

    const renderWithOnlyActiveUpload = () => {
      gpu.resetCalls();
      render();
      expect(gpu.uploads).toEqual([]);
      expect(gpu.patches).toEqual([{ tex: activeTex, data: doc.layers[9].pixels, rect: [0, 0, 2, 2] }]);
    };
    doc.activeLayerId = doc.layers[9].id;
    gpu.resetCalls();
    render();
    expect(gpu.uploads.map(upload => upload.data)).toEqual([doc.layers[19].pixels]);
    expect(gpu.patches).toEqual([{ tex: activeTex, data: doc.layers[9].pixels, rect: [0, 0, 2, 2] }]);
    expect(gpu.draws.map(draw => draw.source[0])).toEqual(doc.layers.map(layer => layer.pixels![0]));
    doc.layers[2].visible = doc.layers[17].visible = false;
    renderWithOnlyActiveUpload();
    expect(gpu.draws.map(draw => draw.source[0])).not.toContain(3);
    expect(gpu.draws.map(draw => draw.source[0])).not.toContain(18);
    doc.layers[2].visible = doc.layers[17].visible = true;
    renderWithOnlyActiveUpload();
    doc.layers[2].blendMode = 'multiply';
    doc.layers[17].opacity = 0.4;
    renderWithOnlyActiveUpload();
    expect(gpu.draws.find(draw => draw.source[0] === 3)?.blend).toBe(1);
    expect(gpu.draws.find(draw => draw.source[0] === 18)?.opacity).toBe(0.4);

    gpu.resetCalls();
    const active = doc.layers[9];
    active.pixels![0] = 123;
    expect(presenter.setDocument(doc, active.id, dirty)).toBe(true);
    expect(gpu.uploads).toEqual([]);
    expect(gpu.patches.map(patch => patch.rect)).toEqual([[0, 0, 1, 1]]);
    expect(gpu.draws[0].source[0]).toBe(123);
    assertZeroReadback();
    presenter.dispose();
  });

  it.each(['preview', 'dirty document', 'dirty document with a layout change'] as const)(
    'discards stale cached pixels after an in-place %s edit',
    edit => {
      const gpu = mockPresenter();
      const { presenter } = gpu;
      const doc = scene(3);
      const [bottom, middle, top] = doc.layers;
      expect(presenter.setDocument(doc, top.id)).toBe(true);
      const oldMiddle = gpu.uploads.find(upload => upload.data === middle.pixels)!.tex;
      expect(presenter.setDocument(doc, middle.id)).toBe(true);

      expect(gpu.deleted).toContain(oldMiddle);
      middle.pixels![0] = 200;
      gpu.resetCalls();
      if (edit === 'preview') {
        expect(presenter.updateActivePreview(middle.pixels!, dirty)).toBe(true);
      } else {
        if (edit === 'dirty document with a layout change') bottom.opacity = 0.5;
        expect(presenter.setDocument(doc, middle.id, dirty)).toBe(true);
      }

      for (const next of [top, bottom]) {
        gpu.resetCalls();
        expect(presenter.setDocument(doc, next.id)).toBe(true);
        expect(gpu.draws.some(draw => draw.source[0] === 200)).toBe(true);
        expect(gpu.draws.some(draw => draw.source[0] === 2)).toBe(false);
      }
      presenter.dispose();
    },
  );

  it.each(['switch', 'visibility', 'opacity'])('refreshes unmarked active edits on a full render with a %s change', change => {
    const gpu = mockPresenter();
    const doc = scene(2);
    const [other, active] = doc.layers;
    const initial = change === 'switch' ? other : active;
    expect(gpu.presenter.setDocument(doc, initial.id)).toBe(true);
    const activeTex = gpu.uploads.find(upload => upload.data === initial.pixels)!.tex;

    gpu.resetCalls();
    active.pixels![0] = 231;
    if (change === 'visibility') other.visible = false;
    if (change === 'opacity') other.opacity = 0.5;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.patches).toEqual([{ tex: activeTex, data: active.pixels, rect: [0, 0, 2, 2] }]);
    expect(gpu.screen).toEqual([231, 0, 0, 255]);
    gpu.presenter.dispose();
  });

  it.each([true, false])('keeps a shared transparent clip base separate from the active preview (visible=%s)', visible => {
    const gpu = mockPresenter();
    const doc = scene(2);
    const [base, active] = doc.layers;
    base.visible = visible;
    base.pixels!.fill(0);
    active.pixels = base.pixels;
    active.clipping = true;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    const baseTexture = gpu.clipTexture;
    expect(baseTexture).toBeDefined();
    base.opacity = 0.5;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.deleted).not.toContain(baseTexture);

    const red = [255, 0, 0, 255];
    const preview = new Uint8ClampedArray([...red, ...red, ...red, ...red]);
    gpu.resetCalls();
    expect(gpu.presenter.updateActivePreview(preview)).toBe(true);
    expect(gpu.draws[0]).toMatchObject({ source: red, clip: [0, 0, 0, 0] });
    expect(gpu.screen).toEqual([0, 0, 0, 0]);
  });

  it.each(['unclip', 'hide', 'transparent'])('drops a hidden clip base after %s even while its pixels remain in the document', change => {
    const gpu = mockPresenter();
    const doc = scene(2);
    const [base, active] = doc.layers;
    base.visible = false;
    active.clipping = true;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    const clip = gpu.uploads.find(upload => upload.data === base.pixels)!.tex;
    if (change === 'unclip') active.clipping = false;
    if (change === 'hide') active.visible = false;
    if (change === 'transparent') active.opacity = 0;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.deleted).toContain(clip);
    expect(gpu.live.size).toBe(6);
    gpu.presenter.dispose();
  });

  it('releases the streaming clip texture when a hidden base becomes visible and active', () => {
    const gpu = mockPresenter(0);
    const doc = scene(2);
    const [base, clipped] = doc.layers;
    base.visible = false;
    clipped.clipping = true;
    expect(gpu.presenter.setDocument(doc, clipped.id)).toBe(true);
    expect(gpu.live.size).toBe(7);

    base.visible = true;
    expect(gpu.presenter.setDocument(doc, base.id)).toBe(true);
    expect(gpu.live.size).toBe(6);
    gpu.presenter.dispose();
  });

  it.each([0, 15, 16])('streams multiple hidden bases through one clip texture with a %i-byte budget', budget => {
    const gpu = mockPresenter(budget);
    const doc = scene(4);
    const [first, clipped, second, active] = doc.layers;
    first.visible = second.visible = false;
    clipped.clipping = active.clipping = true;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    const stream = gpu.uploads.find(upload => upload.data === first.pixels)!.tex;
    expect(gpu.patches.find(patch => patch.data === second.pixels)?.tex).toBe(stream);
    expect(gpu.draws.map(draw => draw.source[0])).toEqual([2, 4]);
    expect(gpu.live.size).toBe(budget < 16 ? 7 : 8);
    clipped.clipping = active.clipping = false;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.deleted).toContain(stream);
    gpu.presenter.dispose();
    expect(gpu.live.size).toBe(0);
  });

  it.each([[1.5, 2], [2, 1.5], [NaN, 2], [2, Infinity], [0, 2], [2, -1]])(
    'releases resources and rejects previews after invalid dimensions %s by %s',
    (width, height) => {
      const gpu = mockPresenter();
      const doc = scene(2);
      const active = doc.layers[1];
      expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
      expect(gpu.presenter.setDocument({ ...doc, width, height }, active.id)).toBe(false);
      expect(gpu.live.size).toBe(0);
      expect(gpu.presenter.updateActivePreview(active.pixels!, dirty)).toBe(false);
      expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
      gpu.presenter.dispose();
    },
  );

  it('keeps a separate preview buffer out of the layer cache on switch', () => {
    const gpu = mockPresenter();
    const doc = scene(2);
    const [bottom, top] = doc.layers;
    expect(gpu.presenter.setDocument(doc, top.id)).toBe(true);
    const preview = top.pixels!.slice();
    preview[0] = 210;
    expect(gpu.presenter.updateActivePreview(preview)).toBe(true);

    gpu.resetCalls();
    expect(gpu.presenter.setDocument(doc, bottom.id)).toBe(true);
    expect(gpu.draws[gpu.draws.length - 1].source[0]).toBe(2);
    gpu.presenter.dispose();
  });

  it.each([false, true])('uploads in-place edits when leaving the active layer (previously cached: %s)', cached => {
    const gpu = mockPresenter();
    const doc = scene(2);
    const [bottom, top] = doc.layers;
    if (cached) expect(gpu.presenter.setDocument(doc, bottom.id)).toBe(true);
    expect(gpu.presenter.setDocument(doc, top.id)).toBe(true);
    expect(gpu.screen).toEqual([2, 0, 0, 255]);

    top.pixels![0] = 210;
    expect(gpu.presenter.setDocument(doc, bottom.id)).toBe(true);
    expect(gpu.screen).toEqual([210, 0, 0, 255]);
    gpu.presenter.dispose();
  });

  it('refreshes in-place mask edits on a full render and reuses the mask texture', () => {
    const gpu = mockPresenter();
    const doc = scene(2);
    const [bottom, active] = doc.layers;
    const mask = active.mask = createLayerMask(2, 2);
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.screen).toEqual([2, 0, 0, 255]);
    const maskTex = gpu.uploads.find(upload => upload.data === mask)!.tex;

    gpu.resetCalls();
    mask.fill(0);
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.screen).toEqual([1, 0, 0, 255]);
    expect(gpu.patches.find(patch => patch.data === mask)?.tex).toBe(maskTex);
    expect(gpu.deleted).not.toContain(maskTex);
    expect(gpu.uploads.some(upload => upload.data === mask || upload.tex === maskTex)).toBe(false);

    // Full document updates can also change layer properties in the same call.
    mask.fill(255);
    bottom.visible = false;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    expect(gpu.screen).toEqual([2, 0, 0, 255]);
    gpu.presenter.dispose();
  });

  it('clears reused ping and below textures before their transparent contents are sampled', () => {
    const gpu = mockPresenter();
    const doc = scene(4);
    const active = doc.layers[3];
    const render = () => expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    render();
    const [below, , ping] = gpu.uploads.filter(upload => upload.data === null).map(upload => upload.tex);
    expect(below.sample?.[3]).toBe(255);
    expect(ping.sample?.[3]).toBe(255);
    expect(gpu.clears.map(clear => clear.tex)).toEqual([ping]);

    for (const layer of doc.layers) layer.visible = false;
    gpu.resetCalls();
    render();
    expect(gpu.uploads).toEqual([]);
    expect(gpu.clears).toEqual([{ tex: below, rgba: [0, 0, 0, 0], scissor: false }]);
    expect(gpu.screen).toEqual([0, 0, 0, 0]);

    doc.layers[0].visible = true;
    gpu.resetCalls();
    render();
    expect(gpu.clears).toEqual([{ tex: ping, rgba: [0, 0, 0, 0], scissor: false }]);
    expect(gpu.screen).toEqual([1, 0, 0, 255]);
    gpu.presenter.dispose();
  });

  it('preserves referenced masks and clips and drops all dimension-dependent cache entries on resize', () => {
    const gpu = mockPresenter();
    const doc = scene(4);
    const [hiddenBase, clipped, other, active] = doc.layers;
    hiddenBase.visible = false;
    clipped.clipping = true;
    clipped.mask = createLayerMask(2, 2, 64);
    other.mask = createLayerMask(2, 2, 128);
    const render = () => expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    render();
    const textureFor = (pixels: Uint8ClampedArray) => {
      const upload = gpu.uploads.find(entry => entry.data === pixels);
      expect(upload).toBeDefined();
      return upload!.tex;
    };
    const maskTex = textureFor(clipped.mask);
    const oldClip = textureFor(hiddenBase.pixels!);
    const oldLayer = textureFor(clipped.pixels!);
    const removedMask = textureFor(other.mask);
    other.visible = false;
    gpu.resetCalls();
    render();
    expect(gpu.uploads).toEqual([]);
    expect(gpu.deleted).toEqual([]);

    other.mask = undefined;
    gpu.resetCalls();
    render();
    expect(gpu.uploads).toEqual([]);
    expect(gpu.deleted).toEqual([removedMask]);

    hiddenBase.pixels = hiddenBase.pixels!.slice();
    gpu.resetCalls();
    render();
    expect(gpu.deleted).toEqual([oldClip]);
    const clipTex = textureFor(hiddenBase.pixels);

    const updated = { ...doc, width: 1, height: 4 };
    gpu.resetCalls();
    expect(gpu.presenter.setDocument(updated, active.id)).toBe(true);
    expect(gpu.uploads.filter(upload => upload.data === null).map(upload => upload.dimensions))
      .toEqual(Array.from({ length: 4 }, () => [1, 4]));
    expect(gpu.uploads.find(upload => upload.data === active.pixels)?.dimensions).toEqual([1, 4]);
    for (const tex of [maskTex, clipTex, oldLayer]) expect(gpu.deleted).toContain(tex);
    expect(gpu.uploads.map(upload => upload.data)).toContain(clipped.mask);
    expect(gpu.uploads.map(upload => upload.data)).toContain(hiddenBase.pixels);
    gpu.presenter.dispose();
    expect(gpu.live.size).toBe(0);
  });

  it('evicts the least recently used texture when the layer budget fills', () => {
    const gpu = mockPresenter(2 * 2 * 4 * 2);
    const doc = scene(4);
    const [first, second, third, active] = doc.layers;
    third.visible = false;
    const render = () => expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    render();
    const firstTex = gpu.uploads.find(upload => upload.data === first.pixels)!.tex;
    const secondTex = gpu.uploads.find(upload => upload.data === second.pixels)!.tex;

    gpu.resetCalls();
    second.visible = false;
    third.visible = true;
    render();
    expect(gpu.uploads.map(upload => upload.data)).toEqual([third.pixels]);
    expect(gpu.deleted).toEqual([secondTex]);
    expect(gpu.live.has(firstTex)).toBe(true);
    const thirdTex = gpu.uploads[0].tex;

    gpu.resetCalls();
    second.visible = true;
    third.visible = false;
    render();
    expect(gpu.uploads.map(upload => upload.data)).toEqual([second.pixels]);
    expect(gpu.deleted).toEqual([thirdTex]);
    gpu.presenter.dispose();
    expect(gpu.live.size).toBe(0);
  });

  it('streams layers that individually exceed the budget through one scratch source', () => {
    const gpu = mockPresenter(2 * 2 * 4 - 1);
    const doc = scene(3);
    const [below, active, above] = doc.layers;
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    const sources = gpu.uploads.filter(upload => upload.data !== null);
    expect(sources.map(upload => upload.data)).toEqual([active.pixels, below.pixels]);
    const aboveUpload = gpu.patches.find(patch => patch.data === above.pixels);
    expect(aboveUpload?.tex).toBe(sources[1].tex);
    expect(gpu.draws.map(draw => draw.source[0])).toEqual([1, 2, 3]);
    expect(gpu.live.size).toBe(6);
    gpu.presenter.dispose();
    expect(gpu.live.size).toBe(0);
  });

  it('releases large streaming, mask and clip allocations when resizing to an active-only document', () => {
    const gpu = mockPresenter(0);
    const small = createDocument(1, 1);
    const size = 4096;
    const base = createRasterLayer(size, size);
    const clipped = createRasterLayer(size, size);
    const active = createRasterLayer(size, size);
    base.visible = false;
    clipped.clipping = true;
    clipped.mask = new Uint8ClampedArray(size * size);
    const large = { ...small, width: size, height: size, layers: [base, clipped, active], activeLayerId: active.id };
    expect(gpu.presenter.setDocument(large, active.id)).toBe(true);
    for (const data of [clipped.pixels, clipped.mask, base.pixels]) {
      const upload = gpu.uploads.find(entry => entry.data === data);
      expect(upload?.tex.dimensions).toEqual([size, size]);
    }

    small.layers = [small.layers[1]];
    expect(gpu.presenter.setDocument(small, small.activeLayerId)).toBe(true);
    for (const tex of gpu.live) {
      if (tex.dimensions) expect(tex.dimensions).toEqual([1, 1]);
    }
    gpu.presenter.dispose();
  });

  it('streams an early cache miss without evicting sources needed later in the same render', () => {
    const gpu = mockPresenter(2 * 2 * 4 * 2);
    const doc = scene(4);
    const [first, second, third, active] = doc.layers;
    const render = () => expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    render();
    expect(gpu.deleted).toEqual([gpu.uploads.find(upload => upload.data === first.pixels)!.tex]);
    const cached = [second, third].map(layer => gpu.uploads.find(upload => upload.data === layer.pixels)!.tex);

    gpu.resetCalls();
    active.opacity = 0.5;
    render();
    expect(gpu.uploads.map(upload => upload.data)).toEqual([first.pixels]);
    expect(gpu.deleted).toEqual([]);
    expect(cached.every(tex => gpu.live.has(tex))).toBe(true);
    gpu.presenter.dispose();
  });

  it('rebuilds allocation and caches after loss, restore, and suspend', () => {
    const gpu = mockPresenter();
    const doc = scene(3);
    const [base, clipped, active] = doc.layers;
    base.visible = false;
    clipped.clipping = true;
    clipped.mask = createLayerMask(2, 2, 128);
    const render = () => expect(gpu.presenter.setDocument(doc, active.id)).toBe(true);
    render();
    const allUploads = gpu.uploads.map(upload => upload.data);
    const old = new Set(gpu.live);

    gpu.resetCalls();
    expect(gpu.lose().defaultPrevented).toBe(true);
    expect(gpu.presenter.setDocument(doc, active.id)).toBe(false);
    expect(gpu.presenter.updateActivePreview(active.pixels!, dirty)).toBe(false);
    expect(gpu.deleted).toEqual([]);
    expect(gpu.uploads).toEqual([]);
    expect(gpu.draws).toEqual([]);

    gpu.restore();
    render();
    expect(gpu.uploads.map(upload => upload.data)).toEqual(allUploads);
    for (const tex of gpu.live) expect(old.has(tex)).toBe(false);
    expect(gpu.readPixels).not.toHaveBeenCalled();
    expect(gpu.presenter.readbackCount).toBe(0);

    gpu.presenter.suspend();
    expect(gpu.live.size).toBe(0);
    gpu.resetCalls();
    gpu.presenter.resume();
    render();
    expect(gpu.uploads.map(upload => upload.data)).toEqual(allUploads);
    gpu.presenter.dispose();
    expect(gpu.live.size).toBe(0);
  });
});

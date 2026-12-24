import { describe, it, expect } from 'vitest';
import {
  useStore,
  type FilterName,
  type LayerEffectKind,
} from '../../src/state/store';

// Sampled-args footnote: every applyFilter/applyLayerEffect call below uses the
// command's default options only; parameter-sweep coverage is out of scope here.

type CounterDelta = readonly [
  rev: number,
  previewRev: number,
  selectionRev: number,
  structureRev: number,
];
type PublishRecord = readonly [CounterDelta, boolean];
type Branch = 'ordinary' | 'selected' | 'locked' | 'non-raster';

// locked and non-raster active layers are guarded: no publish is expected to occur.
const BRANCHES: readonly Branch[] = ['ordinary', 'selected', 'locked', 'non-raster'];

const st = () => useStore.getState();

type State = ReturnType<typeof st>;

function activeLayer(state: State) {
  return state.doc.layers.find((layer) => layer.id === state.doc.activeLayerId);
}

function readCounters(state: State): CounterDelta {
  return [state.rev, state.previewRev, state.selectionRev, state.structureRev];
}

function subtractCounters(current: CounterDelta, previous: CounterDelta): CounterDelta {
  return [
    current[0] - previous[0],
    current[1] - previous[1],
    current[2] - previous[2],
    current[3] - previous[3],
  ];
}

function pixelsEqual(a: Uint8ClampedArray | null, b: Uint8ClampedArray | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function recordPublishes(action: () => void): PublishRecord[] {
  const records: PublishRecord[] = [];
  const initialState = st();
  let previousCounters = readCounters(initialState);
  let previousPixels = activeLayer(initialState)?.pixels?.slice() ?? null;

  const unsubscribe = useStore.subscribe((state) => {
    const counters = readCounters(state);
    const currentPixels = activeLayer(state)?.pixels?.slice() ?? null;
    const delta = subtractCounters(counters, previousCounters);
    const changed = !pixelsEqual(currentPixels, previousPixels);
    records.push([delta, changed]);
    previousCounters = counters;
    previousPixels = currentPixels;
  });

  try {
    action();
  } finally {
    unsubscribe();
  }

  return records;
}

function seedActiveLayerPixels(pixels: Uint8ClampedArray): void {
  for (let i = 0; i < 64; i += 1) {
    pixels.set(
      [(i * 29) % 256, (i * 53) % 256, (i * 7) % 256, i % 5 === 0 ? 0 : 130 + (i % 125)],
      i * 4,
    );
  }
}

function setUpBranch(branch: Branch): void {
  st().newDocument(8, 8, 'filter baseline');
  const layer = activeLayer(st());
  if (!layer?.pixels) throw new Error('expected a raster active layer after newDocument');
  seedActiveLayerPixels(layer.pixels);

  if (branch === 'selected') {
    st().selectRect({ x: 1, y: 1, w: 4, h: 3 });
  } else if (branch === 'locked') {
    st().setLayerProps(layer.id, { locked: true });
  } else if (branch === 'non-raster') {
    st().addAdjustmentLayer('invert');
  }
}

type FilterPublishFixture = Record<FilterName, Record<Branch, PublishRecord[]>>;
type LayerEffectPublishFixture = Record<LayerEffectKind, Record<Branch, PublishRecord[]>>;

const expectedFilterPublishes: FilterPublishFixture = {
  'adaptive-threshold': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'auto-contrast': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'auto-levels': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  bloom: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  blur: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'brightness-contrast': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'channel-mixer': { ordinary: [], selected: [], locked: [], 'non-raster': [] },
  chromakey: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  chromatic: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  clarity: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'color-balance': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  curves: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  dehaze: { ordinary: [], selected: [], locked: [], 'non-raster': [] },
  duotone: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  emboss: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  equalize: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  gamma: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  gaussian: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'gradient-map': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  grayscale: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  halftone: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'hue-saturation': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  invert: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  lens: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  levels: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  mosaic: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'motion-blur': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  oil: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'ordered-dither': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  posterize: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  quantize: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'replace-color': { ordinary: [[[1, 0, 0, 0], true]], selected: [], locked: [], 'non-raster': [] },
  sepia: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  sharpen: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  sketch: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'sobel-edge': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  threshold: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  unsharp: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  vignette: { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'white-balance': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
  'zoom-blur': { ordinary: [[[1, 0, 0, 0], true]], selected: [[[1, 0, 0, 0], true]], locked: [], 'non-raster': [] },
};

const expectedLayerEffectPublishes: LayerEffectPublishFixture = {
  'bevel-emboss': {
    ordinary: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    selected: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    locked: [],
    'non-raster': [],
  },
  'drop-shadow': {
    ordinary: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    selected: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    locked: [],
    'non-raster': [],
  },
  glow: {
    ordinary: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    selected: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    locked: [],
    'non-raster': [],
  },
  'inner-shadow': {
    ordinary: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    selected: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    locked: [],
    'non-raster': [],
  },
  stroke: {
    ordinary: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    selected: [[[0, 0, 0, 0], true], [[1, 0, 0, 0], false]],
    locked: [],
    'non-raster': [],
  },
};

describe('command filter and layer effect publication baseline', () => {
  for (const name of Object.keys(expectedFilterPublishes) as FilterName[]) {
    for (const branch of BRANCHES) {
      it(`applyFilter("${name}") publishes as expected for a ${branch} active layer`, () => {
        setUpBranch(branch);

        const records = recordPublishes(() => {
          st().applyFilter(name);
        });

        expect(records).toEqual(expectedFilterPublishes[name][branch]);
      });
    }
  }

  for (const kind of Object.keys(expectedLayerEffectPublishes) as LayerEffectKind[]) {
    for (const branch of BRANCHES) {
      it(`applyLayerEffect("${kind}") publishes as expected for a ${branch} active layer`, () => {
        setUpBranch(branch);

        const records = recordPublishes(() => {
          st().applyLayerEffect(kind);
        });

        expect(records).toEqual(expectedLayerEffectPublishes[kind][branch]);
      });
    }
  }
});

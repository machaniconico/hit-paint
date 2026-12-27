export interface GradientStop {
  pos: number;
  color: [number, number, number];
}

export interface GradientMapPreset {
  id: string;
  name: string;
  stops: readonly GradientStop[];
}

export const GRADIENT_MAP_PRESETS: readonly GradientMapPreset[] = [
  {
    id: 'sepia',
    name: 'セピア',
    stops: [
      { pos: 0, color: [24, 16, 8] },
      { pos: 0.5, color: [112, 66, 20] },
      { pos: 1, color: [255, 240, 214] },
    ],
  },
  {
    id: 'sunset',
    name: '夕焼け',
    stops: [
      { pos: 0, color: [26, 14, 48] },
      { pos: 0.5, color: [214, 72, 96] },
      { pos: 1, color: [255, 226, 140] },
    ],
  },
  {
    id: 'moonlight',
    name: '月光',
    stops: [
      { pos: 0, color: [8, 14, 38] },
      { pos: 0.5, color: [78, 112, 168] },
      { pos: 1, color: [226, 240, 255] },
    ],
  },
  {
    id: 'manga-duotone',
    name: 'マンガ二色刷り',
    stops: [
      { pos: 0, color: [16, 12, 36] },
      { pos: 1, color: [250, 240, 208] },
    ],
  },
  {
    id: 'cyber',
    name: 'サイバーネオン',
    stops: [
      { pos: 0, color: [10, 4, 32] },
      { pos: 0.5, color: [32, 220, 230] },
      { pos: 1, color: [255, 64, 196] },
    ],
  },
  {
    id: 'pastel',
    name: 'パステル',
    stops: [
      { pos: 0, color: [72, 68, 96] },
      { pos: 0.5, color: [178, 196, 238] },
      { pos: 1, color: [255, 238, 246] },
    ],
  },
  {
    id: 'noir',
    name: 'ノワール',
    stops: [
      { pos: 0, color: [0, 0, 0] },
      { pos: 0.5, color: [128, 128, 128] },
      { pos: 1, color: [255, 255, 255] },
    ],
  },
  {
    id: 'emerald',
    name: 'エメラルド',
    stops: [
      { pos: 0, color: [2, 18, 20] },
      { pos: 0.5, color: [16, 128, 96] },
      { pos: 1, color: [220, 252, 224] },
    ],
  },
];

function sampleStops(stops: readonly GradientStop[], t: number): [number, number, number] {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (t <= first.pos) return first.color;
  if (t >= last.pos) return last.color;

  for (let i = 0; i < stops.length - 1; i += 1) {
    const left = stops[i];
    const right = stops[i + 1];
    if (t < left.pos || t > right.pos) continue;
    const span = right.pos - left.pos;
    const amount = span <= 0 ? 0 : (t - left.pos) / span;
    return [
      left.color[0] + (right.color[0] - left.color[0]) * amount,
      left.color[1] + (right.color[1] - left.color[1]) * amount,
      left.color[2] + (right.color[2] - left.color[2]) * amount,
    ];
  }

  return last.color;
}

export function applyGradientMapPreset(
  src: Uint8ClampedArray | Uint8Array,
  preset: GradientMapPreset,
): Uint8ClampedArray {
  if (!(src instanceof Uint8ClampedArray || src instanceof Uint8Array)) {
    throw new TypeError('Source pixels must be a Uint8ClampedArray or Uint8Array.');
  }
  if (src.length % 4 !== 0) {
    throw new Error(`Invalid RGBA pixel length: ${src.length} is not divisible by 4.`);
  }
  if (!preset || preset.stops.length === 0) {
    throw new Error('Gradient map preset requires at least one stop.');
  }

  const stops = preset.stops.slice().sort((a, b) => a.pos - b.pos);
  const out = new Uint8ClampedArray(src.length);

  for (let i = 0; i < src.length; i += 4) {
    const luminance = 0.2126 * src[i] + 0.7152 * src[i + 1] + 0.0722 * src[i + 2];
    const [r, g, b] = sampleStops(stops, luminance / 255);
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = src[i + 3];
  }

  return out;
}

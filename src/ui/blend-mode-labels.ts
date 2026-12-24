import type { BlendMode } from '../types';

/** 合成モード id -> 日本語ラベル。未知 id は id のまま返す。 */
export const BLEND_LABELS: Record<BlendMode, string> = {
  normal: '通常', darken: '比較(暗)', multiply: '乗算', 'color-burn': '焼き込みカラー',
  'linear-burn': '焼き込み(リニア)', 'darker-color': 'カラー比較(暗)', lighten: '比較(明)', screen: 'スクリーン',
  'color-dodge': '覆い焼きカラー', 'glow-dodge': '覆い焼き(発光)', add: '加算', 'add-glow': '加算(発光)',
  'lighter-color': 'カラー比較(明)', overlay: 'オーバーレイ', 'soft-light': 'ソフトライト', 'hard-light': 'ハードライト',
  'vivid-light': 'ビビッドライト', 'linear-light': 'リニアライト', 'pin-light': 'ピンライト', 'hard-mix': 'ハードミックス',
  difference: '差の絶対値', exclusion: '除外', subtract: '減算', divide: '除算', hue: '色相', saturation: '彩度',
  color: 'カラー', luminosity: '輝度', 'pass-through': '通過',
};

export const blendLabel = (id: string): string => (BLEND_LABELS as Record<string, string>)[id] ?? id;

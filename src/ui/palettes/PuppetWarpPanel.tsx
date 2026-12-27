import { useRef, useState } from 'react';
import { useStore } from '../../state/store';
import {
  DuplicatePinDestinationError,
  warpPixelsWithPins,
  type PuppetPin,
} from '../../domain/transform/puppet-warp';
import {
  GRADIENT_MAP_PRESETS,
  applyGradientMapPreset,
} from '../../color/gradient-map-presets';

const numericValue = (raw: string): number => {
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
};

export function PuppetWarpPanel() {
  const isStroking = useStore((state) => state.isStroking);
  const [pinConflict, setPinConflict] = useState(false);
  const [pins, setPins] = useState<PuppetPin[]>([]);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const pinCounterRef = useRef(0);
  const [newPinX, setNewPinX] = useState('0');
  const [newPinY, setNewPinY] = useState('0');
  const [presetId, setPresetId] = useState(GRADIENT_MAP_PRESETS[0].id);

  const selectedPin = pins.find((pin) => pin.id === selectedPinId) ?? null;

  const applyToActiveLayer = (
    label: string,
    transform: (pixels: Uint8ClampedArray, width: number, height: number) => Uint8ClampedArray,
  ) => {
    const state = useStore.getState();
    if (state.isStroking) return;
    const layer = state.doc.layers.find((item) => item.id === state.doc.activeLayerId);
    if (!layer?.pixels || layer.kind !== 'raster' || layer.locked
      || layer.textData || layer.shapeData || layer.vectorData || layer.balloonData) return;

    const before = layer.pixels.slice();
    const { width, height, selection } = state.doc;
    const next = transform(layer.pixels, width, height);
    if (next.length !== before.length) return;

    const mask = selection?.mask;
    if (mask?.length === width * height) {
      for (let i = 0; i < mask.length; i += 1) {
        if (mask[i] === 255) continue;
        const m = mask[i] / 255;
        const k = i * 4;
        const w0 = before[k + 3] * (1 - m);
        const w1 = next[k + 3] * m;
        const a = w0 + w1;
        if (a > 0) {
          next[k] = Math.round((before[k] * w0 + next[k] * w1) / a);
          next[k + 1] = Math.round((before[k + 1] * w0 + next[k + 1] * w1) / a);
          next[k + 2] = Math.round((before[k + 2] * w0 + next[k + 2] * w1) / a);
          next[k + 3] = Math.round(a);
        } else {
          next[k] = next[k + 1] = next[k + 2] = next[k + 3] = 0;
        }
      }
    }

    let changed = false;
    for (let i = 0; i < next.length; i += 1) {
      if (next[i] !== before[i]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;

    const prevRev = state.rev;
    layer.pixels.set(next);
    try {
      state.commitEdit(label, layer.id, before);
    } catch (error) {
      // Subscribers can throw after the history entry has already been published.
      if (useStore.getState().rev === prevRev) layer.pixels.set(before);
      throw error;
    }
  };

  const addPin = () => {
    const srcX = numericValue(newPinX);
    const srcY = numericValue(newPinY);
    pinCounterRef.current += 1;
    const id = `pin-${pinCounterRef.current}`;
    const pin: PuppetPin = { id, srcX, srcY, dstX: srcX, dstY: srcY };
    setPinConflict(false);
    setPins((previous) => [...previous, pin]);
    setSelectedPinId(id);
  };

  const updateSelectedTarget = (axis: 'dstX' | 'dstY', raw: string) => {
    if (!selectedPin) return;
    const value = numericValue(raw);
    setPinConflict(false);
    setPins((previous) => previous.map((pin) => (
      pin.id === selectedPin.id ? { ...pin, [axis]: value } : pin
    )));
  };

  const removeSelectedPin = () => {
    if (!selectedPin) return;
    const remaining = pins.filter((pin) => pin.id !== selectedPin.id);
    setPinConflict(false);
    setPins(remaining);
    setSelectedPinId(remaining[0]?.id ?? null);
  };

  const resetPins = () => {
    setPinConflict(false);
    setPins([]);
    setSelectedPinId(null);
  };

  const applyWarp = () => {
    try {
      applyToActiveLayer('パペットワープ', (pixels, width, height) =>
        warpPixelsWithPins(pixels, width, height, pins));
    } catch (error) {
      if (!(error instanceof DuplicatePinDestinationError)) throw error;
      setPinConflict(true);
    }
  };

  const applyGradientMap = () => {
    const preset = GRADIENT_MAP_PRESETS.find((item) => item.id === presetId)
      ?? GRADIENT_MAP_PRESETS[0];
    applyToActiveLayer('グラデーションマップ', (pixels) =>
      applyGradientMapPreset(pixels, preset));
  };

  return (
    <>
      <div className="ex-card">
        <h4>パペットワープ</h4>
        <label className="ex-row">
          <span>ピン元X</span>
          <input
            type="number"
            aria-label="ピン元X"
            className="tabular-nums"
            value={newPinX}
            step={1}
            onChange={(event) => setNewPinX(event.target.value)}
          />
        </label>
        <label className="ex-row">
          <span>ピン元Y</span>
          <input
            type="number"
            aria-label="ピン元Y"
            className="tabular-nums"
            value={newPinY}
            step={1}
            onChange={(event) => setNewPinY(event.target.value)}
          />
        </label>
        <button type="button" className="ex-btn" onClick={addPin}>ピンを追加</button>
        {pins.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {pins.map((pin, index) => (
              <button
                key={pin.id}
                type="button"
                className={pin.id === selectedPinId ? 'ex-btn primary' : 'ex-btn'}
                aria-pressed={pin.id === selectedPinId}
                onClick={() => setSelectedPinId(pin.id)}
              >
                {`ピン ${index + 1}`}
              </button>
            ))}
          </div>
        )}
        <label className="ex-row">
          <span>移動先X (dX)</span>
          <input
            type="number"
            aria-label="移動先X"
            className="tabular-nums"
            disabled={!selectedPin}
            value={selectedPin ? selectedPin.dstX : 0}
            step={1}
            onChange={(event) => updateSelectedTarget('dstX', event.target.value)}
          />
        </label>
        <label className="ex-row">
          <span>移動先Y (dY)</span>
          <input
            type="number"
            aria-label="移動先Y"
            className="tabular-nums"
            disabled={!selectedPin}
            value={selectedPin ? selectedPin.dstY : 0}
            step={1}
            onChange={(event) => updateSelectedTarget('dstY', event.target.value)}
          />
        </label>
        <div className="ex-row">
          <button type="button" className="ex-btn" disabled={!selectedPin} onClick={removeSelectedPin}>
            選択ピンを削除
          </button>
          <button type="button" className="ex-btn" disabled={pins.length === 0} onClick={resetPins}>
            全ピンをリセット
          </button>
        </div>
        <button type="button" className="ex-btn primary" disabled={isStroking} onClick={applyWarp}>ワープ確定</button>
        {pinConflict && <div role="status">ピンの移動先が重複しています。別の座標を指定してください。</div>}
      </div>

      <div className="ex-card">
        <h4>グラデーションマップ</h4>
        <label className="ex-row">
          <span>プリセット</span>
          <select
            className="ex-select"
            aria-label="グラデーションマップ プリセット"
            value={presetId}
            onChange={(event) => setPresetId(event.target.value)}
          >
            {GRADIENT_MAP_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>{preset.name}</option>
            ))}
          </select>
        </label>
        <button type="button" className="ex-btn primary" disabled={isStroking} onClick={applyGradientMap}>レイヤーに適用</button>
      </div>
    </>
  );
}

export default PuppetWarpPanel;

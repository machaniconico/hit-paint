// @vitest-environment jsdom
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

it('M42-08 loads the audio panel only on expansion and isolates lazy failures', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    for (const failure of [false, true]) {
      vi.resetModules();
      vi.doMock('react', () => React);
      let settle!: () => void;
      const gate = new Promise<void>(resolve => { settle = resolve; });
      const loader = vi.fn(async () => {
        await gate;
        if (failure) throw new Error('audio panel offline');
        return vi.importActual<typeof import('../../src/ui/palettes/AudioWaveformLipSyncPanel')>('../../src/ui/palettes/AudioWaveformLipSyncPanel');
      });
      vi.doMock('../../src/ui/palettes/AudioWaveformLipSyncPanel', loader);
      const { encodePcm16Wav } = await import('../../src/io/audio-wav');
      const { registerFilePicker } = await import('../../src/io/files');
      const { useStore } = await import('../../src/state/store');
      const buffer = new Uint8Array(encodePcm16Wav(Float32Array.of(.25))).buffer;
      registerFilePicker({ pickFile: async () => ({ name: 'voice.wav', buffer }) });
      const { ExStudioDock } = await import('../../src/ui/palettes/ExStudioDock');
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      const button = (name: string) => [...container.querySelectorAll('button')].find(b => b.textContent === name)!;
      const click = (name: string) => act(() => button(name).click());
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await act(async () => root.render(createElement(ExStudioDock)));
        click('アニメ');
        await act(async () => { button('WAV読込').click(); });
        expect(container.textContent).toContain('voice.wav');
        click('グラフエディタ');
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector('.keyframe-graph-editor')).toBeTruthy();
        const toggle = '波形・リップシンク';
        expect(button(toggle).getAttribute('aria-expanded')).toBe('false');
        expect(loader).not.toHaveBeenCalled();
        click(toggle);
        await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
        expect(container.querySelector('[aria-busy="true"]')?.textContent).toContain('波形・リップシンクを読み込み中…');
        if (!failure) click(toggle);
        await act(async () => { settle(); await vi.dynamicImportSettled(); });
        if (!failure) {
          expect(button(toggle).getAttribute('aria-expanded')).toBe('false');
          expect(container.querySelector('.audio-waveform-lip-sync')).toBeNull();
          click(toggle);
          expect(container.querySelector('.audio-waveform-lip-sync')).toBeTruthy();
        } else {
          expect(container.querySelector('[role="alert"]')?.textContent).toContain('作品を保存して再読込');
        }
        click('現在コマにキーを追加');
        expect(button('キー削除').disabled).toBe(false);
        click('音声解除');
        expect(button('音声解除').disabled).toBe(true);
        act(() => {
          const store = useStore.getState();
          store.setTool('brush');
          store.beginStroke({ x: 2, y: 2, pressure: 1, t: 0 });
          expect(useStore.getState().isStroking).toBe(true);
          store.endStroke();
        });
        expect(loader).toHaveBeenCalledTimes(1);
        click(toggle);
        expect(document.activeElement).toBe(button(toggle));
        click('キー追加/更新');
        expect(button('キー削除').disabled).toBe(false);
      } finally {
        act(() => root.unmount());
        container.remove();
        error.mockRestore();
        vi.doUnmock('../../src/ui/palettes/AudioWaveformLipSyncPanel');
        vi.doUnmock('react');
      }
    }
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
}, 20000);

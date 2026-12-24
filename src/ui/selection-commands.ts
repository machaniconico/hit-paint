import { notifyStudio } from './studio-notify';

export function runCommand(action: () => unknown) {
  const pending = action();
  if (pending instanceof Promise) {
    pending.catch(error => notifyStudio('操作に失敗しました: ' + String(error), 'error'));
  }
}

export const modifiers = {
  borderSelectionBy: '枠線',
  smoothSelectionBy: '滑らかに',
  growSelectionBy: '拡張',
  shrinkSelectionBy: '縮小',
  featherSelectionBy: '境界をぼかす',
};
export type Modify = keyof typeof modifiers | 'strokeSelection';

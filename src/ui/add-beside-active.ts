import { useStore } from '../state/store';
import { applyLayerOrder } from './layer-groups';

/** 作成自体は既存の履歴付きアクションに任せ、選択中の子の直上に挿入する。 */
export function addBesideActive(add: () => void) {
  const before = useStore.getState().doc;
  const prev = before.activeLayerId;
  add();
  const { doc } = useStore.getState();
  const added = doc.layers.find((l) => l.id === doc.activeLayerId);
  if (!prev || !added || before.layers.some((l) => l.id === added.id)) return;
  const wraps = added.kind === 'group' && added.children?.includes(prev);
  const layers = doc.layers.map((l) => {
    if (l === added || l.kind !== 'group' || !l.children?.includes(prev)) return l;
    // 新規グループは選択中の子を包む。Undo で一時的に消えた他の子の ID は保持する。
    const children = [...l.children];
    const index = children.indexOf(prev);
    if (wraps) children[index] = added.id;
    else children.splice(index + 1, 0, added.id);
    return { ...l, children };
  });
  applyLayerOrder({ ...doc, layers });
}

import { useStore } from '../state/store';
import type { Layer, PaintDocument } from '../types';

/** 合成と同じく最上位は配列順、子は children 順。グループ行は子孫の直後に置く。 */
export function layerOrder(layers: readonly Layer[]) {
  const byId = new Map(layers.map((l) => [l.id, l]));
  const parents = new Map<string, string[]>();
  for (const g of layers) {
    if (g.kind !== 'group') continue;
    for (const id of g.children ?? []) {
      const list = parents.get(id);
      if (list) list.push(g.id);
      else parents.set(id, [g.id]);
    }
  }
  const roots = layers.filter((l) => !parents.has(l.id));
  const rows: { layer: Layer; depth: number; key: string }[] = [];
  // 深い入れ子でもコールスタックを消費しない。DAG の共有子は最初の親の位置にだけ表示し、
  // 走査全体で visited を共有して再展開しない(行数は最大 O(N)、循環もここで止まる)。
  const stack = roots.map((layer) => ({ layer, depth: 0, exit: false })).reverse();
  const visited = new Set<string>();
  while (stack.length) {
    const { layer, depth, exit } = stack.pop()!;
    if (!exit) {
      if (visited.has(layer.id)) continue;
      visited.add(layer.id);
    }
    if (exit || layer.kind !== 'group') {
      rows.push({ layer, depth, key: layer.id });
      continue;
    }
    stack.push({ layer, depth, exit: true });
    const children = layer.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = byId.get(children[i]);
      if (child && !visited.has(child.id)) stack.push({ layer: child, depth: depth + 1, exit: false });
    }
  }
  return { byId, parents, roots, rows };
}

/** 追加・移動の操作中だけ、所属と描画順をまとめて反映する。共有層の実体は一つだけ残す。 */
export function applyLayerOrder(doc: PaintDocument) {
  const layers = [...new Set(layerOrder(doc.layers).rows.map((row) => row.layer))];
  const state = useStore.getState();
  if (layers.length !== doc.layers.length || layers.every((l, i) => l === state.doc.layers[i])) return;
  useStore.setState({ doc: { ...doc, layers }, rev: state.rev + 1 });
}

/**
 * Undo / Redo の直後に呼ぶ。追加・移動時の配列順と children 順の整合(applyLayerOrder)は履歴外なので、
 * 履歴の復元で配列順だけが戻り children 順と食い違うことがある。children 順から配列順を作り直す。
 * applyLayerOrder は setState だけで履歴を積まないので、Redo の残りは消えない。
 */
export function undoRedoWithOrder(action: 'undo' | 'redo') {
  useStore.getState()[action]();
  applyLayerOrder(useStore.getState().doc);
}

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

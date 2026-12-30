import { isQuickMaskPending, subscribeQuickMaskPending } from '../state/slices/selection-slice';
import { useStore } from '../state/store';
import { clearCurrentFile } from './desktop-session';
import { isDocumentDirty, subscribeDocumentSaved } from './document-dirty';
import type {
  AutosaveMetadata,
  AutosaveRef,
  AutosaveStore,
} from '../platform/browser/autosave-store'

export const AUTOSAVE_DEBOUNCE_MS = 2000;

export interface RecoveryView {
  readonly candidate: AutosaveMetadata
  readonly busy: 'restore' | 'discard' | null
  readonly restoreBlockedReason: string | null
  readonly error: string | null
}

export interface AutosaveControllerOptions {
  onRecoveryChange(view: RecoveryView | null): void
  onNotice(message: string, tone: 'info' | 'warn' | 'error'): void
  openStore?: () => Promise<AutosaveStore>
}

export interface AutosaveController {
  readonly ready: Promise<void>
  restore(ref: AutosaveRef): Promise<boolean>
  discard(ref: AutosaveRef): Promise<boolean>
  dismiss(ref: AutosaveRef): void
  dispose(): void
}

function uniqueId() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

function blockedReason() {
  const state = useStore.getState();
  if (state.isStroking || state.quickMaskMode || isQuickMaskPending() ||
    (typeof document !== 'undefined' && document.querySelector('.canvas-text-popover'))) {
    return '編集中の操作を終えてから復元してください';
  }
  return isDocumentDirty() ? '現在の作品を保存してから復元してください' : null;
}

const openDefault = async () => (await import('../platform/browser/autosave-store')).openAutosaveStore();

export function startAutosaveController({
  onRecoveryChange, onNotice, openStore = openDefault,
}: AutosaveControllerOptions): AutosaveController {
  let disposed = false;
  let store: AutosaveStore | undefined;
  let candidates: AutosaveMetadata[] = [];
  let busy: RecoveryView['busy'] = null;
  let error: string | null = null;
  let permanent: string | null = null;
  let previous: RecoveryView | null = null;
  const warned = new Set<string>();
  const owned = new Map<string, AutosaveRef>();
  let sessionId: string | undefined;

  function warn(key: string, message: string) {
    if (disposed || warned.has(key)) return;
    warned.add(key);
    onNotice(message, 'warn');
  }

  function report(cause: unknown) {
    const code = (cause as { code?: string })?.code ?? 'storage';
    warn(code, code === 'quota'
      ? '空き容量が不足しているため、自動保存できません。作品を保存してください'
      : '自動保存を利用できません。作品を保存してください');
  }

  async function connect() {
    if (disposed) return;
    if (store && !('closed' in store && store.closed)) return store;
    const opened = await openStore();
    if (disposed) { opened.close(); return; }
    store = opened;
    return store;
  }

  function publish() {
    if (disposed) return;
    const candidate = candidates[0];
    if (!candidate) {
      observer?.disconnect();
      if (previous) onRecoveryChange(null);
      previous = null;
      return;
    }
    const restoreBlockedReason = permanent ?? blockedReason();
    if (previous?.candidate === candidate && previous.busy === busy &&
      previous.error === error && previous.restoreBlockedReason === restoreBlockedReason) return;
    previous = { candidate, busy, error, restoreBlockedReason };
    onRecoveryChange(previous);
  }

  // Canvas text is local React state, outside the workspace subscription.
  const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(publish);
  async function scan() {
    try {
      const db = await connect();
      if (!db || disposed) return;
      const result = await db.scan();
      if (disposed) return;
      candidates = [...result.candidates];
      if (candidates.length) observer?.observe(document.body, { childList: true, subtree: true });
      if (result.invalidCount) warn('invalid', '読み込めない自動保存データを除外しました');
      publish();
    } catch (cause) {
      if ((cause as Error & { code?: string })?.code !== 'unavailable') report(cause);
    }
  }

  const ready = scan();
  let tail = ready;
  function serialize<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    return result;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  function cancel() {
    clearTimeout(timer);
    generation++;
  }
  function schedule() {
    cancel();
    const ticket = generation;
    timer = setTimeout(() => {
      void serialize(async () => {
        if (disposed || ticket !== generation || !isDocumentDirty() || useStore.getState().isStroking) return;
        const db = await connect();
        const state = useStore.getState();
        if (!db || disposed || ticket !== generation || !isDocumentDirty() || state.isStroking) return;
        const { project, rev } = state;
        const projectId = project.id;
        const prior = owned.get(projectId);
        sessionId ??= uniqueId();
        let slotId = prior?.slotId ?? JSON.stringify([sessionId, projectId]);
        const content = {
          schemaVersion: 1 as const, projectId, documentName: project.name, pageCount: project.pages.length,
          activePageId: project.activePageId, revision: rev, savedAt: Date.now(), bookJson: state.saveBookJson(),
        };
        for (let attempt = 0; attempt < 2 && !disposed; attempt++) {
          const ref = { slotId, snapshotId: uniqueId() };
          if (await db.write({ ...content, ...ref }, attempt ? null : prior?.snapshotId ?? null)) {
            owned.set(projectId, ref);
            warned.delete('quota');
            return;
          }
          slotId = JSON.stringify([uniqueId(), projectId]);
        }
      }).catch(report);
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  const unsubscribeMask = subscribeQuickMaskPending(() => queueMicrotask(publish));
  const unsubscribe = useStore.subscribe((state, old) => {
    const edited = state.rev !== old.rev || state.project !== old.project;
    if (edited || (old.isStroking && !state.isStroking)) schedule();
    // File and tab switches reset their dirty baseline just after publication.
    if (candidates.length && (edited || state.isStroking !== old.isStroking ||
      state.quickMaskMode !== old.quickMaskMode)) queueMicrotask(publish);
  });
  if (isDocumentDirty()) schedule();

  const unsubscribeSave = subscribeDocumentSaved(({ projectId }) => {
    publish();
    const state = useStore.getState();
    if (state.project.id !== projectId || state.isStroking || isDocumentDirty()) return;
    cancel();
    void serialize(async () => {
      const ref = owned.get(projectId);
      if (!ref || disposed) return;
      const db = await connect();
      if (!db || disposed) return;
      await db.remove(ref);
      owned.delete(projectId);
    }).catch(() => warn('cleanup', '自動保存データが残っています。次の作品保存時に削除を再試行します'));
  });

  function current(ref: AutosaveRef) {
    return !disposed && !busy && candidates[0]?.slotId === ref.slotId && candidates[0].snapshotId === ref.snapshotId;
  }

  function advance() {
    candidates.shift();
    permanent = error = null;
  }

  async function act(ref: AutosaveRef, action: NonNullable<RecoveryView['busy']>) {
    if (!current(ref) || (action === 'restore' && (permanent || blockedReason()))) return false;
    const candidate = candidates[0];
    const initial = useStore.getState();
    const canApply = () => {
      const state = useStore.getState();
      return !disposed && state.project === initial.project && state.pageSession === initial.pageSession &&
        state.rev === initial.rev && !blockedReason();
    };
    busy = action;
    error = null;
    publish();
    try {
      return await serialize(async () => {
        const db = await connect();
        if (!db || disposed) return false;
        if (action === 'discard') {
          const result = await db.remove(ref);
          if (disposed) return false;
          advance();
          if (result === 'changed') onNotice('別の画面で更新されたため、自動保存データを残しました', 'warn');
          return result !== 'changed';
        }
        const row = await db.read(ref);
        if (disposed) return false;
        if (!row) {
          permanent = error = 'この自動保存データは見つからないか、更新されています';
          return false;
        }
        const conflict = '現在の作業が変わったため復元を中止しました';
        if (!canApply()) { error = conflict; return false; }
        try {
          const applied = await initial.loadBookJsonAsync(Promise.resolve(row.bookJson), canApply);
          const state = useStore.getState();
          if (!applied || disposed || state.pageSession !== initial.pageSession + 1 ||
            state.project.id !== candidate.projectId || state.project.activePageId !== candidate.activePageId) {
            error = conflict;
            return false;
          }
          clearCurrentFile(true);
        } catch {
          permanent = error = '自動保存データの内容を読み込めませんでした';
          return false;
        }
        cancel();
        owned.set(candidate.projectId, { slotId: candidate.slotId, snapshotId: candidate.snapshotId });
        advance();
        onNotice('作品を復元しました。変更を残すには作品を保存してください', 'info');
        return true;
      });
    } catch {
      error = action === 'restore' ? '読み込みに失敗しました。もう一度復元してください' : '破棄できませんでした。もう一度お試しください';
      return false;
    } finally {
      busy = null;
      publish();
    }
  }

  return {
    ready,
    restore: ref => act(ref, 'restore'),
    discard: ref => act(ref, 'discard'),
    dismiss(ref) {
      if (!current(ref)) return;
      candidates = [];
      publish();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancel();
      unsubscribe();
      unsubscribeMask();
      unsubscribeSave();
      observer?.disconnect();
      store?.close();
    },
  };
}

import { normalizeSoftProofSettings, ownValue, patchProofSettings } from '../../color/soft-proof-settings';
import type { AppState, SoftProofFrameKey, SoftProofSlice, SoftProofState } from '../app-state';
import type { StoreApi } from 'zustand';

function initial(preset?: unknown, revision = 0): SoftProofState {
  return { ...normalizeSoftProofSettings(preset), revision, enabled: false, gamutWarning: false,
    tacWarning: false, customIcc: null, customIccName: null };
}

export function proofActive(p: SoftProofState) {
  return p.enabled || p.gamutWarning || p.tacWarning;
}

export function proofKey({ pageSession, doc, timeline, rev, previewRev, softProof }: AppState): SoftProofFrameKey {
  return { pageSession, docId: doc.id, frameId: timeline.frames[timeline.currentIndex]?.id,
    rev, previewRev, proofRevision: softProof.revision };
}

export function sameProofKey(a: SoftProofFrameKey, b: SoftProofFrameKey) {
  return a.pageSession === b.pageSession && a.docId === b.docId && a.frameId === b.frameId
    && a.rev === b.rev && a.previewRev === b.previewRev && a.proofRevision === b.proofRevision;
}

export function syncProofPreview(before: AppState, next: AppState) {
  if (before.pageSession !== next.pageSession) {
    next.softProof = initial(next.doc.softProofSettings, before.softProof.revision + 1);
  }
  const preview = next.softProofPreview;
  if (!proofActive(next.softProof)) {
    if (preview.kind !== 'off') next.softProofPreview = { kind: 'off' };
  } else {
    const key = proofKey(next);
    if (preview.kind === 'off' || !sameProofKey(preview.key, key)) next.softProofPreview = { kind: 'pending', key };
  }
}

export function createSoftProofSlice(set: StoreApi<AppState>['setState']): SoftProofSlice {
  return {
    softProof: initial(), softProofPreview: { kind: 'off' },
    setSoftProofSettings: patch => set(s => {
      const p = s.softProof;
      const preset = patchProofSettings(p, patch);
      if (JSON.stringify(preset) === JSON.stringify(normalizeSoftProofSettings(p))) return s;
      return { doc: { ...s.doc, softProofSettings: preset },
        softProof: { ...p, ...preset, revision: p.revision + 1 } };
    }),
    setSoftProofFlags: patch => set(s => {
      const p = s.softProof;
      const next = { ...p };
      for (const key of ['enabled', 'gamutWarning', 'tacWarning'] as const) {
        const value = ownValue(patch, key);
        if (typeof value === 'boolean') next[key] = value;
      }
      if (next.enabled === p.enabled && next.gamutWarning === p.gamutWarning && next.tacWarning === p.tacWarning) return s;
      return { softProof: { ...next, revision: p.revision + 1 } };
    }),
    toggleSoftProof: () => set(({ softProof: p }) => ({
      softProof: { ...p, enabled: !p.enabled, revision: p.revision + 1 },
    })),
    setSoftProofCustomIcc: customIcc => set(s => s.softProof.customIcc === customIcc ? s : {
      softProof: { ...s.softProof, customIcc, customIccName: customIcc?.name ?? null, revision: s.softProof.revision + 1 },
    }),
    publishSoftProofPreview: preview => set(s => {
      if (preview.kind === 'off' || !proofActive(s.softProof) || !sameProofKey(preview.key, proofKey(s))) return s;
      const prior = s.softProofPreview;
      if (preview.kind === prior.kind && (preview.kind !== 'ready' || prior.kind === 'ready'
        && prior.target === preview.target && JSON.stringify(prior.summary) === JSON.stringify(preview.summary))) return s;
      return { softProofPreview: preview };
    }),
  };
}

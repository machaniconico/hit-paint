import { lazy, useEffect, useRef, useState } from 'react';
import type { AutosaveController, RecoveryView } from './autosave-controller';
import { LazyPart } from './LazyPart';
import { notifyStudio } from './studio-notify';

const RecoveryBanner = lazy(() => import('./RecoveryBanner'));

export default function AutosaveRecoveryHost() {
  const controller = useRef<AutosaveController>();
  const [view, setView] = useState<RecoveryView | null>(null);
  useEffect(() => {
    let active = true;
    void import('./autosave-controller').then(({ startAutosaveController }) => {
      if (active) controller.current = startAutosaveController({ onRecoveryChange: setView, onNotice: notifyStudio });
    }).catch(() => {
      if (active) notifyStudio('自動保存を利用できません。作品を保存してください', 'warn');
    });
    return () => {
      active = false;
      controller.current?.dispose();
      controller.current = undefined;
    };
  }, []);
  return view && (
    <LazyPart>
      <RecoveryBanner view={view}
        onRestore={ref => { void controller.current?.restore(ref); }}
        onDiscard={ref => { void controller.current?.discard(ref); }}
        onDismiss={ref => controller.current?.dismiss(ref)} />
    </LazyPart>
  );
}

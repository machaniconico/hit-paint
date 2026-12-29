import { useState } from 'react';
import {
  MANNEQUIN_FK_JOINTS, mirrorMannequinPose,
  type MannequinFkJointId, type MannequinIkLimb, type MannequinPose,
} from '../../domain/scene3d/mannequin';

const limbForJoint: Partial<Record<MannequinFkJointId, MannequinIkLimb>> = {
  upperArmL: 'handL', forearmL: 'handL', upperArmR: 'handR', forearmR: 'handR',
  thighL: 'footL', shinL: 'footL', thighR: 'footR', shinR: 'footR',
};
const axes = [['pitchDeg', 'Pitch'], ['yawDeg', 'Yaw'], ['rollDeg', 'Roll']] as const;

export function MannequinJointRigControls({ pose, onChange }: {
  pose: MannequinPose;
  onChange(pose: MannequinPose): void;
}) {
  const [joint, setJoint] = useState<MannequinFkJointId>('spine');
  const angles = pose.jointAngles?.[joint] ?? { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };
  const resetJoint = () => {
    const jointAngles = { ...pose.jointAngles };
    delete jointAngles[joint];
    onChange({ ...pose, jointAngles });
  };

  return (
    <fieldset className="ex-mannequin-controls">
      <legend>関節 (FK)</legend>
      <label className="ex-row">
        <span>関節</span>
        <select aria-label="FK関節" value={joint} onChange={e => setJoint(e.target.value as MannequinFkJointId)}>
          {MANNEQUIN_FK_JOINTS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      {axes.map(([key, label]) => (
        <label key={key} className="ex-row ex-row-value">
          <span>{label}</span>
          <input type="range" aria-label={label} min={-120} max={120} value={angles[key]}
            onChange={e => {
              const ikTargets = { ...pose.ikTargets };
              const limb = limbForJoint[joint];
              if (limb) delete ikTargets[limb];
              const next = { ...angles, [key]: Number(e.target.value) };
              onChange({ ...pose, ikTargets, jointAngles: { ...pose.jointAngles, [joint]: next } });
            }} />
          <span className="tabular-nums">{angles[key]}°</span>
        </label>
      ))}
      <div className="ex-mannequin-presets">
        <button type="button" className="ex-btn" onClick={resetJoint}>関節リセット</button>
        <button type="button" className="ex-btn" onClick={() => onChange({ ...pose, jointAngles: {} })}>全FKリセット</button>
        <button type="button" className="ex-btn" onClick={() => onChange(mirrorMannequinPose(pose))}>左右反転</button>
      </div>
    </fieldset>
  );
}

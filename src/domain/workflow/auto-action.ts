/**
 * Wave 4: CLIP STUDIO PAINT Auto Action (オートアクション) Macro Recorder & Player.
 * Records named actions with JSON-serializable payloads, replays them deterministically,
 * and exports/imports action sets as JSON.
 */

export interface AutoActionStep {
  readonly action: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface AutoActionSet {
  readonly version: 1;
  readonly id: string;
  readonly name: string;
  readonly steps: readonly AutoActionStep[];
}

export type AutoActionExecutor = (action: string, params?: Readonly<Record<string, unknown>>) => void | Promise<void>;

export class AutoActionRecorder {
  private recording = false;
  private buffer: AutoActionStep[] = [];

  get isRecording(): boolean {
    return this.recording;
  }

  get recordedSteps(): readonly AutoActionStep[] {
    return this.buffer;
  }

  start(): void {
    this.recording = true;
    this.buffer = [];
  }

  record(action: string, params?: Readonly<Record<string, unknown>>): void {
    if (!this.recording) return;
    this.buffer.push({
      action,
      ...(params ? { params: JSON.parse(JSON.stringify(params)) } : {}),
    });
  }

  stop(id: string, name: string): AutoActionSet {
    this.recording = false;
    const set: AutoActionSet = {
      version: 1,
      id,
      name,
      steps: [...this.buffer],
    };
    this.buffer = [];
    return set;
  }
}

export async function playAutoAction(
  set: AutoActionSet,
  executor: AutoActionExecutor,
): Promise<number> {
  let executed = 0;
  for (const step of set.steps) {
    await executor(step.action, step.params);
    executed += 1;
  }
  return executed;
}

export function serializeAutoAction(set: AutoActionSet): string {
  return JSON.stringify(set, null, 2);
}

export function deserializeAutoAction(json: string): AutoActionSet {
  const parsed = JSON.parse(json) as Partial<AutoActionSet>;
  if (!parsed || parsed.version !== 1 || typeof parsed.id !== 'string' || !Array.isArray(parsed.steps)) {
    throw new Error('AUTO_ACTION_INVALID_JSON');
  }
  return parsed as AutoActionSet;
}

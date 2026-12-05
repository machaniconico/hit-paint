export interface HitbookGenerationPointer {
  readonly generation: number;
  readonly fileName: string;
  readonly revision: number;
  readonly bookName?: string;
}

export function sameHitbookGeneration(a: HitbookGenerationPointer | null, b: HitbookGenerationPointer | null): boolean {
  return a === b || (a !== null && b !== null && a.generation === b.generation
    && a.fileName === b.fileName && a.revision === b.revision);
}

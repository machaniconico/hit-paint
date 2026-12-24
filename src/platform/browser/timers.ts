export function scheduleIdleRelease(release: () => void, delayMs: number): () => void {
  const timeout = setTimeout(release, delayMs);
  if (typeof timeout === 'object' && timeout !== null && 'unref' in timeout) timeout.unref();
  return () => clearTimeout(timeout);
}

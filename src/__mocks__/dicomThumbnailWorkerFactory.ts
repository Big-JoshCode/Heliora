/**
 * Jest mock for `dicomThumbnailWorkerFactory.ts` (mirrors `zkWorkerFactory.ts`).
 * Returns `null` so tests exercise the inline downsampling fallback unless a mock
 * Worker is injected explicitly via `generateDicomThumbnail(..., { worker })`.
 */
export function createDicomThumbnailWorker(): Worker | null {
  return null;
}

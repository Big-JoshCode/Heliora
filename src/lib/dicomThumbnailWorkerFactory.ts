/**
 * Spawns the DICOM thumbnail downsampling Web Worker.
 *
 * Isolated in its own module because `import.meta.url` cannot be parsed by CommonJS
 * Jest runners; Jest maps this module to `src/__mocks__/dicomThumbnailWorkerFactory.ts`
 * (mirroring `zkWorkerFactory.ts`).
 */
export function createDicomThumbnailWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('./dicomThumbnail.worker.ts', import.meta.url), { type: 'module' });
}

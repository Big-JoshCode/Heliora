/**
 * Loads PDF.js for offline record viewing (#350).
 *
 * The worker is resolved with `new URL(..., import.meta.url)`, so the bundler
 * emits it as a local asset and no CDN is ever contacted. Kept in its own module
 * because CommonJS Jest cannot parse `import.meta` (it is mapped to a mock).
 */
import type { PdfEngine } from './offlinePdfViewer';

let enginePromise: Promise<PdfEngine> | null = null;

export function loadPdfJsEngine(): Promise<PdfEngine> {
  if (!enginePromise) {
    enginePromise = import('pdfjs-dist').then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        'pdfjs-dist/build/pdf.worker.min.mjs',
        import.meta.url,
      ).toString();
      return pdfjs as unknown as PdfEngine;
    });
    enginePromise.catch(() => {
      enginePromise = null;
    });
  }
  return enginePromise;
}

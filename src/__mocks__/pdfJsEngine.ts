import type { PdfEngine } from '@/lib/offlinePdfViewer';

/** Jest stand-in for `src/lib/pdfJsEngine.ts`, whose `import.meta.url` CommonJS cannot parse. */
export function loadPdfJsEngine(): Promise<PdfEngine> {
  return Promise.reject(new Error('PDF.js is not available in the test environment; inject an engine.'));
}

/**
 * Offline PDF rendering from a local binary cache (#350).
 *
 * PDFs are rendered from cached `Uint8Array` buffers with PDF.js onto a
 * `<canvas>`. The engine is configured so that viewing never touches the
 * network: the document is passed as bytes (never a URL), range/stream/auto
 * fetching are disabled, fonts come from the system instead of a remote
 * `standardFontDataUrl`, no CMap URL is set, and the worker script is bundled
 * with the app (see `pdfJsEngine.ts`).
 *
 * The PDF.js surface is described by small structural interfaces so the
 * viewer can be driven by a fake engine in tests.
 */

export interface PdfViewport {
  width: number;
  height: number;
}

export interface PdfRenderTask {
  promise: Promise<void>;
  cancel(): void;
}

export interface PdfPageLike {
  getViewport(params: { scale: number }): PdfViewport;
  render(params: {
    canvas: HTMLCanvasElement;
    canvasContext: CanvasRenderingContext2D;
    viewport: PdfViewport;
    transform?: number[];
  }): PdfRenderTask;
  cleanup?(): void;
}

export interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
  destroy(): Promise<void>;
}

/** Options passed to PDF.js `getDocument`; kept explicit so tests can assert them. */
export interface OfflinePdfLoadParams {
  data: Uint8Array;
  isEvalSupported: false;
  disableAutoFetch: true;
  disableStream: true;
  disableRange: true;
  disableFontFace: false;
  useSystemFonts: true;
  enableXfa: false;
  stopAtErrors: false;
}

export interface PdfEngine {
  getDocument(params: OfflinePdfLoadParams): { promise: Promise<PdfDocumentLike>; destroy?(): Promise<void> };
}

export class OfflinePdfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfflinePdfError';
  }
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
/** PDF 1.7 §7.5.2: the header may follow up to 1024 bytes of leading junk. */
const HEADER_SEARCH_BYTES = 1024;

/** True when `bytes` carries a `%PDF-` header within its first 1 KiB. */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length - PDF_MAGIC.length, HEADER_SEARCH_BYTES);
  for (let start = 0; start <= limit; start++) {
    if (PDF_MAGIC.every((byte, i) => bytes[start + i] === byte)) return true;
  }
  return false;
}

/** The PDF.js options used for every offline load. */
export function offlineLoadParams(bytes: Uint8Array): OfflinePdfLoadParams {
  return {
    // PDF.js transfers (detaches) the buffer it is given; pass a copy so the
    // cached buffer stays usable for the next render.
    data: bytes.slice(),
    isEvalSupported: false,
    disableAutoFetch: true,
    disableStream: true,
    disableRange: true,
    disableFontFace: false,
    useSystemFonts: true,
    enableXfa: false,
    stopAtErrors: false,
  };
}

/** Opens a cached PDF buffer. Throws {@link OfflinePdfError} for empty or non-PDF data. */
export async function loadCachedPdf(bytes: Uint8Array, engine: PdfEngine): Promise<PdfDocumentLike> {
  // `ArrayBuffer.isView` rather than `instanceof`: buffers from IndexedDB, workers or
  // another frame come from a different realm and fail an `instanceof Uint8Array` check.
  if (!ArrayBuffer.isView(bytes) || bytes.byteLength === 0) {
    throw new OfflinePdfError('No cached PDF is available for offline viewing.');
  }
  if (!hasPdfHeader(bytes)) {
    throw new OfflinePdfError('The cached file is not a PDF document.');
  }
  try {
    return await engine.getDocument(offlineLoadParams(bytes)).promise;
  } catch (err) {
    throw new OfflinePdfError(
      `The cached PDF could not be opened: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface RenderPdfPageOptions {
  scale: number;
  /** Device pixel ratio for crisp output on HiDPI screens (default `window.devicePixelRatio`). */
  pixelRatio?: number;
}

/**
 * Renders page `pageNumber` (1-based) onto `canvas` at `scale`.
 * Returns the render task so the caller can cancel it when the page or zoom
 * changes before rendering finishes.
 */
export async function renderPdfPage(
  doc: PdfDocumentLike,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  options: RenderPdfPageOptions,
): Promise<{ task: PdfRenderTask; viewport: PdfViewport }> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > doc.numPages) {
    throw new OfflinePdfError(`Page ${pageNumber} is outside 1–${doc.numPages}.`);
  }
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: options.scale });
  const ratio =
    options.pixelRatio ?? (typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1);

  const context = canvas.getContext('2d');
  if (!context) throw new OfflinePdfError('This browser cannot draw on a canvas.');

  canvas.width = Math.floor(viewport.width * ratio);
  canvas.height = Math.floor(viewport.height * ratio);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;

  const task = page.render({
    canvas,
    canvasContext: context,
    viewport,
    ...(ratio !== 1 ? { transform: [ratio, 0, 0, ratio, 0, 0] } : {}),
  });
  return { task, viewport };
}

/* ── Pagination & zoom state ─────────────────────────────────────── */

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;
export const ZOOM_STEP = 0.25;

export interface PdfViewerState {
  page: number;
  numPages: number;
  zoom: number;
}

export type PdfViewerAction =
  | { type: 'loaded'; numPages: number }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'goto'; page: number }
  | { type: 'zoomIn' }
  | { type: 'zoomOut' }
  | { type: 'setZoom'; zoom: number }
  | { type: 'resetZoom' };

export const initialPdfViewerState: PdfViewerState = { page: 1, numPages: 0, zoom: 1 };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
/** Rounds to the zoom grid so repeated steps never drift (0.1 + 0.2 ≠ 0.3). */
const snapZoom = (zoom: number) => clamp(Math.round(zoom * 100) / 100, MIN_ZOOM, MAX_ZOOM);

/** Pure reducer for the viewer's page and zoom controls. */
export function pdfViewerReducer(state: PdfViewerState, action: PdfViewerAction): PdfViewerState {
  switch (action.type) {
    case 'loaded':
      return { ...state, numPages: action.numPages, page: clamp(state.page, 1, Math.max(1, action.numPages)) };
    case 'next':
      return { ...state, page: clamp(state.page + 1, 1, Math.max(1, state.numPages)) };
    case 'previous':
      return { ...state, page: clamp(state.page - 1, 1, Math.max(1, state.numPages)) };
    case 'goto': {
      if (!Number.isFinite(action.page)) return state;
      return { ...state, page: clamp(Math.trunc(action.page), 1, Math.max(1, state.numPages)) };
    }
    case 'zoomIn':
      return { ...state, zoom: snapZoom(state.zoom + ZOOM_STEP) };
    case 'zoomOut':
      return { ...state, zoom: snapZoom(state.zoom - ZOOM_STEP) };
    case 'setZoom':
      return Number.isFinite(action.zoom) ? { ...state, zoom: snapZoom(action.zoom) } : state;
    case 'resetZoom':
      return { ...state, zoom: 1 };
    default:
      return state;
  }
}

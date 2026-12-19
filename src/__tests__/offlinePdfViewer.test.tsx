import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import OfflinePdfViewer from '@/components/records/OfflinePdfViewer';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  OfflinePdfError,
  hasPdfHeader,
  initialPdfViewerState,
  loadCachedPdf,
  offlineLoadParams,
  pdfViewerReducer,
  renderPdfPage,
  type OfflinePdfLoadParams,
  type PdfDocumentLike,
  type PdfEngine,
} from '@/lib/offlinePdfViewer';
import { createMemoryRecordPdfCache } from '@/lib/offlineRecordCache';
import { cacheRecordPdfForOffline, loadOfflineRecordPdf } from '@/lib/medicalPdfGenerator';
import type { MedicalRecord } from '@/types';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');

interface FakeEngine extends PdfEngine {
  calls: OfflinePdfLoadParams[];
  renders: Array<{ page: number; scale: number }>;
  destroyed: number;
}

function fakeEngine(numPages = 3): FakeEngine {
  const engine: FakeEngine = {
    calls: [],
    renders: [],
    destroyed: 0,
    getDocument(params) {
      engine.calls.push(params);
      const doc: PdfDocumentLike = {
        numPages,
        async getPage(page) {
          return {
            getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
            render: ({ viewport }) => {
              engine.renders.push({ page, scale: viewport.width / 600 });
              return { promise: Promise.resolve(), cancel: jest.fn() };
            },
          };
        },
        async destroy() {
          engine.destroyed++;
        },
      };
      return { promise: Promise.resolve(doc) };
    },
  };
  return engine;
}

function installCanvasContext() {
  const ctx = {} as CanvasRenderingContext2D;
  return jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as never);
}

describe('offline PDF loading (#350)', () => {
  it('recognises the %PDF- header, including after leading junk', () => {
    expect(hasPdfHeader(PDF_BYTES)).toBe(true);
    const junk = new Uint8Array(10 + PDF_BYTES.length);
    junk.set(PDF_BYTES, 10);
    expect(hasPdfHeader(junk)).toBe(true);
    expect(hasPdfHeader(new TextEncoder().encode('<html>not a pdf</html>'))).toBe(false);
  });

  it('opens the cached buffer as data, with every network path disabled', async () => {
    const engine = fakeEngine();
    await loadCachedPdf(PDF_BYTES, engine);
    const params = engine.calls[0]!;
    expect(params).not.toHaveProperty('url');
    expect(params).not.toHaveProperty('standardFontDataUrl');
    expect(params).not.toHaveProperty('cMapUrl');
    expect(params).toMatchObject({
      isEvalSupported: false,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: true,
      useSystemFonts: true,
    });
    expect(Array.from(params.data)).toEqual(Array.from(PDF_BYTES));
  });

  it('passes a copy so PDF.js cannot detach the cached buffer', () => {
    const cached = PDF_BYTES.slice();
    const params = offlineLoadParams(cached);
    expect(params.data).not.toBe(cached);
    expect(params.data.buffer).not.toBe(cached.buffer);
  });

  it('rejects empty and non-PDF buffers before calling PDF.js', async () => {
    const engine = fakeEngine();
    await expect(loadCachedPdf(new Uint8Array(0), engine)).rejects.toBeInstanceOf(OfflinePdfError);
    await expect(loadCachedPdf(new TextEncoder().encode('nope'), engine)).rejects.toBeInstanceOf(OfflinePdfError);
    expect(engine.calls).toHaveLength(0);
  });

  it('wraps PDF.js load failures', async () => {
    const engine: PdfEngine = { getDocument: () => ({ promise: Promise.reject(new Error('Invalid PDF structure')) }) };
    await expect(loadCachedPdf(PDF_BYTES, engine)).rejects.toThrow('Invalid PDF structure');
  });
});

describe('renderPdfPage (#350)', () => {
  it('sizes the canvas for the zoom and pixel ratio and renders the page', async () => {
    const spy = installCanvasContext();
    const engine = fakeEngine();
    const doc = await loadCachedPdf(PDF_BYTES, engine);
    const canvas = document.createElement('canvas');

    const { viewport } = await renderPdfPage(doc, 2, canvas, { scale: 1.5, pixelRatio: 2 });
    expect(viewport).toEqual({ width: 900, height: 1200 });
    expect(canvas.width).toBe(1800);
    expect(canvas.height).toBe(2400);
    expect(canvas.style.width).toBe('900px');
    expect(engine.renders).toEqual([{ page: 2, scale: 1.5 }]);
    spy.mockRestore();
  });

  it('rejects pages outside the document', async () => {
    const doc = await loadCachedPdf(PDF_BYTES, fakeEngine(2));
    const canvas = document.createElement('canvas');
    await expect(renderPdfPage(doc, 0, canvas, { scale: 1 })).rejects.toBeInstanceOf(OfflinePdfError);
    await expect(renderPdfPage(doc, 3, canvas, { scale: 1 })).rejects.toBeInstanceOf(OfflinePdfError);
  });
});

describe('pdfViewerReducer (#350)', () => {
  const loaded = pdfViewerReducer(initialPdfViewerState, { type: 'loaded', numPages: 3 });

  it('paginates within bounds', () => {
    expect(pdfViewerReducer(loaded, { type: 'previous' }).page).toBe(1);
    const last = pdfViewerReducer(pdfViewerReducer(pdfViewerReducer(loaded, { type: 'next' }), { type: 'next' }), {
      type: 'next',
    });
    expect(last.page).toBe(3);
    expect(pdfViewerReducer(loaded, { type: 'goto', page: 99 }).page).toBe(3);
    expect(pdfViewerReducer(loaded, { type: 'goto', page: -4 }).page).toBe(1);
    expect(pdfViewerReducer(loaded, { type: 'goto', page: Number.NaN })).toBe(loaded);
  });

  it('zooms in fixed steps between the limits without drifting', () => {
    let state = loaded;
    for (let i = 0; i < 20; i++) state = pdfViewerReducer(state, { type: 'zoomIn' });
    expect(state.zoom).toBe(MAX_ZOOM);
    for (let i = 0; i < 20; i++) state = pdfViewerReducer(state, { type: 'zoomOut' });
    expect(state.zoom).toBe(MIN_ZOOM);
    expect(pdfViewerReducer(state, { type: 'resetZoom' }).zoom).toBe(1);
    expect(pdfViewerReducer(loaded, { type: 'setZoom', zoom: 1.234 }).zoom).toBe(1.23);
  });
});

describe('<OfflinePdfViewer /> (#350)', () => {
  let getContextSpy: jest.SpyInstance;
  let fetchSpy: jest.Mock;
  let xhrOpen: jest.SpyInstance;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    getContextSpy = installCanvasContext();
    fetchSpy = jest.fn(() => Promise.reject(new Error('network is not allowed offline')));
    (globalThis as { fetch?: unknown }).fetch = fetchSpy;
    xhrOpen = jest.spyOn(XMLHttpRequest.prototype, 'open');
  });

  afterEach(() => {
    getContextSpy.mockRestore();
    xhrOpen.mockRestore();
    (globalThis as { fetch?: unknown }).fetch = originalFetch;
  });

  it('renders pages from the cached buffer with pagination and zoom, making zero network requests', async () => {
    const engine = fakeEngine(3);
    render(<OfflinePdfViewer data={PDF_BYTES} title="Record r1 PDF" engine={engine} />);

    await waitFor(() => expect(screen.getByText('of 3')).toBeInTheDocument());
    await waitFor(() => expect(engine.renders).toContainEqual({ page: 1, scale: 1 }));

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(engine.renders).toContainEqual({ page: 2, scale: 1 }));

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    await waitFor(() => expect(engine.renders).toContainEqual({ page: 2, scale: 1.25 }));
    expect(screen.getByText('125%')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Page number'), { target: { value: '3' } });
    await waitFor(() => expect(engine.renders).toContainEqual({ page: 3, scale: 1.25 }));
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrOpen).not.toHaveBeenCalled();
  });

  it('shows an error for a cached file that is not a PDF', async () => {
    render(<OfflinePdfViewer data={new TextEncoder().encode('garbage')} title="Bad" engine={fakeEngine()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('not a PDF');
  });

  it('destroys the document on unmount', async () => {
    const engine = fakeEngine();
    const { unmount } = render(<OfflinePdfViewer data={PDF_BYTES} title="Record" engine={engine} />);
    await waitFor(() => expect(engine.renders.length).toBeGreaterThan(0));
    act(() => unmount());
    await waitFor(() => expect(engine.destroyed).toBe(1));
  });
});

describe('offline PDF cache helpers (#350)', () => {
  const record: MedicalRecord = {
    id: 'rec-9',
    date: '2026-05-05',
    doctorName: 'Dr. Ada',
    diagnosis: 'Hypertension',
    patientAddress: 'GPATIENT',
  };

  it('stores the generated PDF and reads it back without generating again', async () => {
    const store = createMemoryRecordPdfCache();
    const generate = jest.fn(async () => PDF_BYTES);
    await cacheRecordPdfForOffline(record, { patientName: 'P', patientAddress: 'GPATIENT' }, store, generate);
    expect(generate).toHaveBeenCalledWith([record], { patientName: 'P', patientAddress: 'GPATIENT' });

    const cached = await loadOfflineRecordPdf(record, 'GPATIENT', store);
    expect(Array.from(cached!)).toEqual(Array.from(PDF_BYTES));
    expect(await loadOfflineRecordPdf(record, 'GSOMEONE_ELSE', store)).toBeNull();
  });
});

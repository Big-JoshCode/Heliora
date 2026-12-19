'use client';

import { useEffect, useReducer, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut, RotateCcw } from 'lucide-react';
import {
  MAX_ZOOM,
  MIN_ZOOM,
  initialPdfViewerState,
  loadCachedPdf,
  pdfViewerReducer,
  renderPdfPage,
  type PdfDocumentLike,
  type PdfEngine,
  type PdfRenderTask,
} from '@/lib/offlinePdfViewer';
import { loadPdfJsEngine } from '@/lib/pdfJsEngine';

interface Props {
  /** Cached PDF bytes; rendering never touches the network. */
  data: Uint8Array;
  /** Accessible name of the document, e.g. "Record rec-1 PDF". */
  title: string;
  /** PDF.js engine override (tests inject a fake). */
  engine?: PdfEngine;
}

/**
 * Canvas PDF viewer with pagination and zoom, rendering from a local buffer (#350).
 */
export default function OfflinePdfViewer({ data, title, engine }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, dispatch] = useReducer(pdfViewerReducer, initialPdfViewerState);
  const [doc, setDoc] = useState<PdfDocumentLike | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  // Open the document whenever the cached bytes change.
  useEffect(() => {
    let cancelled = false;
    let opened: PdfDocumentLike | null = null;
    setDoc(null);
    setError(null);

    void (async () => {
      try {
        const pdfEngine = engine ?? (await loadPdfJsEngine());
        opened = await loadCachedPdf(data, pdfEngine);
        if (cancelled) {
          void opened.destroy();
          return;
        }
        dispatch({ type: 'loaded', numPages: opened.numPages });
        setDoc(opened);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'The PDF could not be opened.');
      }
    })();

    return () => {
      cancelled = true;
      if (opened) void opened.destroy();
    };
  }, [data, engine]);

  // Render the current page; a newer page/zoom cancels the in-flight render.
  useEffect(() => {
    if (!doc || !canvasRef.current) return;
    let task: PdfRenderTask | null = null;
    let cancelled = false;
    setRendering(true);

    void (async () => {
      try {
        const result = await renderPdfPage(doc, state.page, canvasRef.current!, { scale: state.zoom });
        task = result.task;
        if (cancelled) {
          task.cancel();
          return;
        }
        await task.promise;
        if (!cancelled) setError(null);
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (!cancelled && name !== 'RenderingCancelledException') {
          setError(err instanceof Error ? err.message : 'The page could not be rendered.');
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, state.page, state.zoom]);

  const zoomPercent = Math.round(state.zoom * 100);
  const buttonClass =
    'inline-flex items-center justify-center rounded border border-slate-200 bg-white p-1.5 text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-green';

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50" aria-label={title} role="region">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={buttonClass}
            onClick={() => dispatch({ type: 'previous' })}
            disabled={!doc || state.page <= 1}
            aria-label="Previous page"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <div className="flex items-center gap-1 text-xs text-slate-600">
            <input
              type="number"
              aria-label="Page number"
              min={1}
              max={Math.max(1, state.numPages)}
              value={state.page}
              disabled={!doc}
              onChange={(e) => dispatch({ type: 'goto', page: Number(e.target.value) })}
              className="w-12 rounded border border-slate-200 px-1 py-0.5 text-center text-xs"
            />
            <span aria-live="polite">of {state.numPages || '–'}</span>
          </div>
          <button
            type="button"
            className={buttonClass}
            onClick={() => dispatch({ type: 'next' })}
            disabled={!doc || state.page >= state.numPages}
            aria-label="Next page"
          >
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={buttonClass}
            onClick={() => dispatch({ type: 'zoomOut' })}
            disabled={!doc || state.zoom <= MIN_ZOOM}
            aria-label="Zoom out"
          >
            <ZoomOut className="h-4 w-4" aria-hidden="true" />
          </button>
          <span className="w-12 text-center font-mono text-xs text-slate-700" aria-live="polite">
            {zoomPercent}%
          </span>
          <button
            type="button"
            className={buttonClass}
            onClick={() => dispatch({ type: 'zoomIn' })}
            disabled={!doc || state.zoom >= MAX_ZOOM}
            aria-label="Zoom in"
          >
            <ZoomIn className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            className={buttonClass}
            onClick={() => dispatch({ type: 'resetZoom' })}
            disabled={!doc || state.zoom === 1}
            aria-label="Reset zoom"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="p-4 text-xs text-red-700">
          {error}
        </p>
      ) : (
        <div className="max-h-[70vh] overflow-auto p-3" aria-busy={rendering || !doc}>
          {!doc && <p className="text-xs text-slate-500">Opening cached PDF…</p>}
          <canvas
            ref={canvasRef}
            data-testid="offline-pdf-canvas"
            aria-label={`${title}, page ${state.page} of ${state.numPages}`}
            role="img"
            className="mx-auto block bg-white shadow"
          />
        </div>
      )}
    </div>
  );
}

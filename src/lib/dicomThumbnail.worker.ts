/**
 * Dedicated Web Worker for off-main-thread DICOM thumbnail downsampling (#353).
 *
 * Parses uncompressed DICOM pixel data and downsamples to a `128x128` RGBA buffer.
 * When `OffscreenCanvas` is available in the worker context, encodes a PNG data URL
 * directly off the main thread; otherwise transfers the raw RGBA buffer zero-copy.
 */

import { buildDicomThumbnailPixels, DICOM_THUMBNAIL_SIZE } from './dicomImage';

interface ThumbnailWorkerRequest {
  id: string;
  buffer: ArrayBuffer;
  size?: number;
  frame?: number;
  invert?: boolean;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<ThumbnailWorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

async function encodeWithOffscreenCanvas(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  size: number,
): Promise<string | null> {
  if (typeof OffscreenCanvas === 'undefined') return null;
  try {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const imageData = new ImageData(rgba, size, size);
    ctx.putImageData(imageData, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]!);
    }
    return `data:image/png;base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

workerScope.onmessage = (event: MessageEvent<ThumbnailWorkerRequest>) => {
  const { id, buffer, size = DICOM_THUMBNAIL_SIZE, frame = 0, invert = false } = event.data;

  void (async () => {
    try {
      const result = buildDicomThumbnailPixels(buffer, { size, frame, invert });
      const dataUrl = await encodeWithOffscreenCanvas(result.rgba, result.size);

      if (dataUrl) {
        workerScope.postMessage({ id, ok: true, size: result.size, dataUrl });
        return;
      }

      const rawBuffer = result.rgba.buffer;
      workerScope.postMessage({ id, ok: true, size: result.size, rgba: rawBuffer }, [rawBuffer]);
    } catch (err) {
      workerScope.postMessage({
        id,
        ok: false,
        size,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
};

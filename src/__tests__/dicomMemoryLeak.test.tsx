import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createDicomCanvasRenderer,
  type DicomImage,
} from '@/lib/dicomImage';
import DicomViewerModal from '@/components/records/DicomViewerModal';

jest.mock('@/lib/fileSanitizer', () => ({
  sanitizeFile: jest.fn(async (file: File) => ({ file, strippedMetadata: false })),
}));

function buildMultiFrameDicomBuffer(frames: number, rows = 4, cols = 4): ArrayBuffer {
  const parts: number[] = new Array(128).fill(0).concat([...'DICM'].map((c) => c.charCodeAt(0)));
  const u16 = (n: number) => [n & 255, (n >> 8) & 255];
  const u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  const str = (s: string) => [...s].map((c) => c.charCodeAt(0));

  const el = (g: number, e: number, vr: string, value: number[]) => {
    const padded = value.length % 2 ? [...value, vr === 'UI' ? 0 : 0x20] : value;
    parts.push(...u16(g), ...u16(e), ...str(vr));
    if (['OW', 'OB', 'SQ', 'UN', 'UT'].includes(vr)) {
      parts.push(0, 0, ...u32(padded.length));
    } else {
      parts.push(...u16(padded.length));
    }
    parts.push(...padded);
  };

  el(0x0002, 0x0010, 'UI', str('1.2.840.10008.1.2.1'));
  el(0x0028, 0x0002, 'US', u16(1));
  el(0x0028, 0x0008, 'IS', str(String(frames)));
  el(0x0028, 0x0010, 'US', u16(rows));
  el(0x0028, 0x0011, 'US', u16(cols));
  el(0x0028, 0x0100, 'US', u16(8));
  el(0x0028, 0x0103, 'US', u16(0));

  const pixelBytes: number[] = [];
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < rows * cols; i++) {
      pixelBytes.push((f + i) & 0xff);
    }
  }
  el(0x7fe0, 0x0010, 'OB', pixelBytes);

  return new Uint8Array(parts).buffer;
}

describe('DICOM Viewer Memory Leak Prevention (#291)', () => {
  let createdUrls: Set<string>;
  let urlCounter: number;
  let createObjectUrlMock: jest.Mock;
  let revokeObjectUrlMock: jest.Mock;

  beforeEach(() => {
    createdUrls = new Set<string>();
    urlCounter = 0;
    createObjectUrlMock = jest.fn(() => {
      urlCounter += 1;
      const url = `blob:dicom-test-${urlCounter}`;
      createdUrls.add(url);
      return url;
    });
    revokeObjectUrlMock = jest.fn((url: string) => {
      createdUrls.delete(url);
    });

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectUrlMock,
    });
  });

  it('reuses a single persistent Canvas 2D context and ImageData buffer across 200 slice navigations with flat allocations', () => {
    const renderer = createDicomCanvasRenderer();
    const putImageData = jest.fn();
    const clearRect = jest.fn();
    const createImageData = jest.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }));

    const mockCtx = {
      putImageData,
      clearRect,
      createImageData,
    } as unknown as CanvasRenderingContext2D;

    const canvas = document.createElement('canvas');
    const getContextSpy = jest.spyOn(canvas, 'getContext').mockReturnValue(mockCtx);

    const sliceCount = 200;
    const image: DicomImage = {
      rows: 8,
      columns: 8,
      frames: sliceCount,
      slices: Array.from({ length: sliceCount }, (_, f) => {
        const arr = new Float32Array(64);
        arr.fill(f);
        return arr;
      }),
    };

    for (let f = 0; f < sliceCount; f++) {
      // Simulate creating a processed slice blob URL and rendering the next slice
      renderer.createSliceObjectUrl(new Blob([new Uint8Array([f])], { type: 'image/png' }));
      const ok = renderer.render(canvas, image, f, { center: 40, width: 400 });
      expect(ok).toBe(true);
      // After rendering a slice, any previous processed slice blob URL is revoked immediately
      expect(renderer.activeObjectUrlCount).toBe(0);
    }

    // Single persistent Canvas 2D context acquired once across all 200 slices
    expect(getContextSpy).toHaveBeenCalledTimes(1);
    // Single reusable ImageData buffer allocated once (flat heap profile)
    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(200);

    const firstBuffer = putImageData.mock.calls[0]?.[0];
    const lastBuffer = putImageData.mock.calls[199]?.[0];
    expect(lastBuffer).toBe(firstBuffer);

    // All 200 processed blob URLs were revoked
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(200);
    expect(createdUrls.size).toBe(0);

    renderer.dispose();
    expect(clearRect).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('reuses canvas context across 200 slice slider changes in DicomViewerModal and cleans up on unmount', async () => {
    const putImageData = jest.fn();
    const clearRect = jest.fn();
    const createImageData = jest.fn((w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }));

    const mockCtx = {
      putImageData,
      clearRect,
      createImageData,
    } as unknown as CanvasRenderingContext2D;

    const getContextSpy = jest
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(mockCtx);

    const buffer = buildMultiFrameDicomBuffer(200, 4, 4);

    const { unmount } = render(
      <DicomViewerModal isOpen={true} onClose={jest.fn()} buffer={buffer} />,
    );

    const slider = await screen.findByLabelText('Slice');
    const canvas = screen.getByTestId('dicom-canvas') as HTMLCanvasElement;

    await waitFor(() => {
      expect(putImageData).toHaveBeenCalledTimes(1);
    });

    // Navigate across all 200 slices
    for (let f = 1; f < 200; f++) {
      fireEvent.change(slider, { target: { value: String(f) } });
    }

    expect(getContextSpy).toHaveBeenCalledTimes(1);
    expect(createImageData).toHaveBeenCalledTimes(1);
    expect(putImageData).toHaveBeenCalledTimes(200);

    // Every temporary blob URL created during processing has been revoked
    expect(createdUrls.size).toBe(0);

    // Unmount and verify full resource cleanup
    unmount();
    expect(clearRect).toHaveBeenCalled();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(createdUrls.size).toBe(0);

    getContextSpy.mockRestore();
  });
});

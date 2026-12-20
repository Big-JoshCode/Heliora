import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryDicomThumbnailCache,
  DICOM_THUMBNAIL_SIZE,
  downsampleSliceToThumbnail,
  generateDicomThumbnail,
} from '@/lib/dicomImage';
import RecordCard from '@/components/records/RecordCard';
import { createMemoryKeyProvider, createPinnedRecordCache } from '@/lib/encryptedLocalStore';
import type { MedicalRecord } from '@/types';

jest.mock('@/services/api.service', () => ({
  shareRecord: jest.fn(),
  fetchRecordIpfsStorage: jest.fn().mockRejectedValue({ status: 404 }),
}));

jest.mock('@/hooks/useToast', () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

jest.mock('@/hooks/useAddressBook', () => ({
  useContactResolver: () => ({ contacts: [] }),
}));

/** Builds a minimal uncompressed explicit-VR LE 16-bit DICOM buffer. */
function buildDicomBuffer(rows: number, cols: number, pixelFn: (r: number, c: number) => number): ArrayBuffer {
  const parts: number[] = new Array(128).fill(0).concat([...'DICM'].map((c) => c.charCodeAt(0)));
  const u16 = (n: number) => [n & 255, (n >> 8) & 255];
  const u32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
  const el = (g: number, e: number, vr: string, value: number[]) => {
    const padded = value.length % 2 ? [...value, vr === 'UI' ? 0 : 0x20] : value;
    parts.push(...u16(g), ...u16(e), ...[...vr].map((c) => c.charCodeAt(0)));
    if (['OW', 'OB'].includes(vr)) parts.push(0, 0, ...u32(padded.length));
    else parts.push(...u16(padded.length));
    parts.push(...padded);
  };
  const str = (s: string) => [...s].map((c) => c.charCodeAt(0));
  el(0x2, 0x10, 'UI', str('1.2.840.10008.1.2.1'));
  el(0x28, 0x2, 'US', u16(1));
  el(0x28, 0x10, 'US', u16(rows));
  el(0x28, 0x11, 'US', u16(cols));
  el(0x28, 0x100, 'US', u16(16));
  el(0x28, 0x103, 'US', u16(0));

  const pixels: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      pixels.push(...u16(pixelFn(r, c)));
    }
  }
  el(0x7fe0, 0x10, 'OW', pixels);
  return new Uint8Array(parts).buffer;
}

describe('Issue #353: Offline DICOM thumbnail generator for instant image grid review', () => {
  it('downsamples a 256x256 DICOM slice into a 128x128 RGBA thumbnail preserving intensity gradient', () => {
    const cols = 256;
    const rows = 256;
    const slice = new Float32Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        slice[r * cols + c] = c; // Horizontal gradient 0..255
      }
    }

    const rgba = downsampleSliceToThumbnail(slice, cols, rows, DICOM_THUMBNAIL_SIZE);
    expect(rgba.byteLength).toBe(128 * 128 * 4);

    // Left edge near 0, right edge near 255, alpha opaque.
    expect(rgba[0]).toBeLessThanOrEqual(2);
    expect(rgba[3]).toBe(255);
    const rightEdgeIdx = 127 * 4;
    expect(rgba[rightEdgeIdx]).toBeGreaterThanOrEqual(253);
    expect(rgba[rightEdgeIdx + 3]).toBe(255);
  });

  it('letterboxes rectangular slices while keeping output strictly 128x128', () => {
    const cols = 256;
    const rows = 128;
    const slice = new Float32Array(cols * rows).fill(1000);
    const rgba = downsampleSliceToThumbnail(slice, cols, rows, 128, {
      center: 500,
      width: 1000,
    });

    expect(rgba.byteLength).toBe(128 * 128 * 4);
    // Top row (y=0) is letterbox background (black, opaque).
    expect(rgba[0]).toBe(0);
    expect(rgba[3]).toBe(255);
    // Center row (y=64) contains the bright slice pixels.
    const midIdx = (64 * 128 + 64) * 4;
    expect(rgba[midIdx]).toBe(255);
  });

  it('uses injected Web Worker and caches the resulting data URL for instant offline hits', async () => {
    const cache = createMemoryDicomThumbnailCache();
    const expectedDataUrl = 'data:image/png;base64,MOCK_THUMB_128';
    const dicomBuf = buildDicomBuffer(256, 256, (r, c) => (r + c) % 4096);

    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const mockWorker = {
      addEventListener: jest.fn((type: string, cb: (ev: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      }),
      removeEventListener: jest.fn((type: string, cb: (ev: unknown) => void) => {
        const list = (listeners.get(type) ?? []).filter((fn) => fn !== cb);
        listeners.set(type, list);
      }),
      postMessage: jest.fn((msg: { id: string; buffer: ArrayBuffer; size: number }, transfer?: Transferable[]) => {
        expect(msg.size).toBe(128);
        expect(transfer).toHaveLength(1);
        expect(msg.buffer).toBeInstanceOf(ArrayBuffer);
        for (const cb of listeners.get('message') ?? []) {
          cb({ data: { id: msg.id, ok: true, size: 128, dataUrl: expectedDataUrl } });
        }
      }),
      terminate: jest.fn(),
    } as unknown as Worker;

    const first = await generateDicomThumbnail(dicomBuf, {
      cacheKey: 'thumb-1',
      cache,
      worker: mockWorker,
    });
    expect(first).toBe(expectedDataUrl);
    expect(mockWorker.postMessage).toHaveBeenCalledTimes(1);

    // Second call must hit cache without calling worker again.
    const second = await generateDicomThumbnail(dicomBuf, {
      cacheKey: 'thumb-1',
      cache,
      worker: mockWorker,
    });
    expect(second).toBe(expectedDataUrl);
    expect(mockWorker.postMessage).toHaveBeenCalledTimes(1);
  });

  it('displays cached 128x128 DICOM thumbnail on RecordCard before opening viewer', async () => {
    const thumbCache = createMemoryDicomThumbnailCache();
    const record: MedicalRecord = {
      id: 'rec-img-1',
      date: '2026-12-01T00:00:00.000Z',
      doctorName: 'Grace Hopper',
      diagnosis: 'Chest X-Ray Review',
      patientAddress: 'GPATIENT123',
      dicomUrl: 'https://cdn.heliora.test/scans/chest-01.dcm',
    };
    const cacheKey = `dicom-thumb:${record.id}:${record.dicomUrl}`;
    const dataUrl = 'data:image/png;base64,CACHED_CHEST_THUMB';
    await thumbCache.set(cacheKey, dataUrl, 128);

    const pinnedCache = createPinnedRecordCache<MedicalRecord>({
      keyProvider: createMemoryKeyProvider(),
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <RecordCard record={record} pinnedCache={pinnedCache} thumbnailCache={thumbCache} />
      </QueryClientProvider>,
    );

    const img = await screen.findByAltText('DICOM thumbnail for Chest X-Ray Review');
    await waitFor(() => {
      expect(img).toHaveAttribute('src', dataUrl);
      expect(img).toHaveAttribute('width', '128');
      expect(img).toHaveAttribute('height', '128');
    });
    // Viewer drawer is still closed.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

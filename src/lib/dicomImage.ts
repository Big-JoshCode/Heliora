/**
 * Minimal reader for uncompressed little-endian DICOM pixel data (single or multi-frame).
 *
 * Only the tags needed to draw pixels are read; every other attribute (patient name, ID,
 * birth date, …) is skipped without being decoded, so nothing identifying can reach the UI.
 * Compressed transfer syntaxes are rejected rather than half-rendered.
 */

import { runSyncIdbTransaction } from './encryptedLocalStore';
import { createDicomThumbnailWorker } from './dicomThumbnailWorkerFactory';

export interface DicomImage {
  rows: number;
  columns: number;
  frames: number;
  /** Stored values with the modality rescale (slope/intercept) applied, one array per frame. */
  slices: Float32Array[];
  /** Window preset embedded in the file, if any. */
  window?: { center: number; width: number };
}

export interface DicomTag {
  tag: string;
  formattedTag: string;
  group: number;
  element: number;
  name: string;
  vr: string;
  length: number;
  value: string | number;
  redacted?: boolean;
}

export interface ParseDicomTagsOptions {
  /** When false (default), Patient-group (0010,xxxx) values are redacted. */
  includePatientMetadata?: boolean;
}

const IMPLICIT_LE = '1.2.840.10008.1.2';
const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const LONG_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OW', 'SQ', 'UC', 'UN', 'UR', 'UT']);

const DICOM_TAG_NAMES: Record<string, string> = {
  '00020010': 'TransferSyntaxUID',
  '00080016': 'SOPClassUID',
  '00080018': 'SOPInstanceUID',
  '00080020': 'StudyDate',
  '00080030': 'StudyTime',
  '00080060': 'Modality',
  '00080070': 'Manufacturer',
  '00081030': 'StudyDescription',
  '0008103e': 'SeriesDescription',
  '00100010': 'PatientName',
  '00100020': 'PatientID',
  '00100030': 'PatientBirthDate',
  '00100040': 'PatientSex',
  '00180050': 'SliceThickness',
  '00200011': 'SeriesNumber',
  '00200013': 'InstanceNumber',
  '00280002': 'SamplesPerPixel',
  '00280004': 'PhotometricInterpretation',
  '00280008': 'NumberOfFrames',
  '00280010': 'Rows',
  '00280011': 'Columns',
  '00280030': 'PixelSpacing',
  '00280100': 'BitsAllocated',
  '00280101': 'BitsStored',
  '00280102': 'HighBit',
  '00280103': 'PixelRepresentation',
  '00281050': 'WindowCenter',
  '00281051': 'WindowWidth',
  '00281052': 'RescaleIntercept',
  '00281053': 'RescaleSlope',
};

const IMPLICIT_VR_BY_TAG: Record<string, string> = {
  '00080060': 'CS',
  '00280002': 'US',
  '00280004': 'CS',
  '00280008': 'IS',
  '00280010': 'US',
  '00280011': 'US',
  '00280100': 'US',
  '00280101': 'US',
  '00280102': 'US',
  '00280103': 'US',
  '00281050': 'DS',
  '00281051': 'DS',
  '00281052': 'DS',
  '00281053': 'DS',
};

export class DicomError extends Error {}

function decodeTagValue(
  v: DataView,
  buf: ArrayBuffer,
  vr: string,
  start: number,
  len: number,
): string | number {
  if (len === 0) return '';
  if (vr === 'US' && len >= 2) return v.getUint16(start, true);
  if (vr === 'SS' && len >= 2) return v.getInt16(start, true);
  if (vr === 'UL' && len >= 4) return v.getUint32(start, true);
  if (vr === 'SL' && len >= 4) return v.getInt32(start, true);
  if (vr === 'FL' && len >= 4) return v.getFloat32(start, true);
  if (vr === 'FD' && len >= 8) return v.getFloat64(start, true);
  if (LONG_VRS.has(vr) && vr !== 'UT') return `[${vr} ${len} bytes]`;
  return String.fromCharCode(...new Uint8Array(buf, start, len)).replace(/[\0 ]+$/, '');
}

/**
 * Parses DICOM metadata tags from a little-endian DICOM buffer up to PixelData (7fe0,0010).
 * Patient-identifying tags (group 0010) are redacted unless `includePatientMetadata` is true.
 */
export function parseDicomTags(buf: ArrayBuffer, options: ParseDicomTagsOptions = {}): DicomTag[] {
  const v = new DataView(buf);
  const text = (o: number, n: number) =>
    String.fromCharCode(...new Uint8Array(buf, o, n)).replace(/[\0 ]+$/, '');
  if (buf.byteLength < 132 || text(128, 4) !== 'DICM') {
    throw new DicomError('Not a DICOM file');
  }

  const includePatient = options.includePatientMetadata ?? false;
  let explicit = true;
  const tags: DicomTag[] = [];
  let o = 132;

  while (o + 8 <= buf.byteLength) {
    const group = v.getUint16(o, true);
    const elem = v.getUint16(o + 2, true);
    const isExplicit = group === 2 || explicit;
    let vr = '';
    let len: number;
    let header = 8;

    if (isExplicit) {
      vr = text(o + 4, 2);
      if (LONG_VRS.has(vr)) {
        if (o + 12 > buf.byteLength) throw new DicomError('Truncated DICOM file');
        len = v.getUint32(o + 8, true);
        header = 12;
      } else {
        len = v.getUint16(o + 6, true);
      }
    } else {
      len = v.getUint32(o + 4, true);
    }

    const start = o + header;
    const gHex = group.toString(16).padStart(4, '0');
    const eHex = elem.toString(16).padStart(4, '0');
    const key = `${gHex}${eHex}`;

    if (key === '7fe00010') break;
    if (len === 0xffffffff) throw new DicomError('Undefined-length sequences are not supported');
    if (start + len > buf.byteLength) throw new DicomError('Truncated DICOM file');

    const resolvedVr = vr || IMPLICIT_VR_BY_TAG[key] || 'UN';
    if (key === '00020010') {
      const syntax = text(start, len);
      if (syntax !== IMPLICIT_LE && syntax !== EXPLICIT_LE) {
        throw new DicomError(`Unsupported transfer syntax ${syntax}`);
      }
      explicit = syntax === EXPLICIT_LE;
    }

    const isPatientGroup = group === 0x0010;
    const redacted = isPatientGroup && !includePatient;
    const value = redacted ? '[REDACTED]' : decodeTagValue(v, buf, resolvedVr, start, len);

    tags.push({
      tag: key,
      formattedTag: `(${gHex},${eHex})`,
      group,
      element: elem,
      name: DICOM_TAG_NAMES[key] ?? `Tag_${gHex}_${eHex}`,
      vr: resolvedVr,
      length: len,
      value,
      ...(redacted ? { redacted: true } : {}),
    });

    o = start + len;
  }

  return tags;
}

export function parseDicomImage(buf: ArrayBuffer): DicomImage {
  const v = new DataView(buf);
  const text = (o: number, n: number) =>
    String.fromCharCode(...new Uint8Array(buf, o, n)).replace(/[\0 ]+$/, '');
  if (buf.byteLength < 132 || text(128, 4) !== 'DICM') throw new DicomError('Not a DICOM file');

  let explicit = true;
  let syntax = EXPLICIT_LE;
  const t: Record<string, string | number> = {};
  let pixelStart = -1;
  let pixelLength = 0;

  let o = 132;
  while (o + 8 <= buf.byteLength) {
    const group = v.getUint16(o, true);
    const elem = v.getUint16(o + 2, true);
    // File meta (group 0002) is always explicit LE; the dataset follows the declared syntax.
    const isExplicit = group === 2 || explicit;
    let vr = '';
    let len: number;
    let header = 8;
    if (isExplicit) {
      vr = text(o + 4, 2);
      if (LONG_VRS.has(vr)) {
        len = v.getUint32(o + 8, true);
        header = 12;
      } else len = v.getUint16(o + 6, true);
    } else len = v.getUint32(o + 4, true);

    const start = o + header;
    const key = `${group.toString(16).padStart(4, '0')}${elem.toString(16).padStart(4, '0')}`;
    if (key === '7fe00010') {
      if (len === 0xffffffff)
        throw new DicomError('Compressed (encapsulated) DICOM is not supported');
      pixelStart = start;
      pixelLength = len;
      break;
    }
    if (len === 0xffffffff) throw new DicomError('Undefined-length sequences are not supported');
    if (start + len > buf.byteLength) throw new DicomError('Truncated DICOM file');

    if (key === '00020010') {
      syntax = text(start, len);
      if (syntax !== IMPLICIT_LE && syntax !== EXPLICIT_LE)
        throw new DicomError(`Unsupported transfer syntax ${syntax}`);
      explicit = syntax === EXPLICIT_LE;
    } else if (['00280002', '00280010', '00280011', '00280100', '00280103'].includes(key)) {
      t[key] = v.getUint16(start, true);
    } else if (['00280008', '00281050', '00281051', '00281052', '00281053'].includes(key)) {
      t[key] = text(start, len).split('\\')[0] ?? '';
    }
    o = start + len;
  }

  const rows = t['00280010'] as number;
  const columns = t['00280011'] as number;
  const bits = t['00280100'] as number;
  if (pixelStart < 0 || !rows || !columns) throw new DicomError('DICOM file has no pixel data');
  if ((t['00280002'] ?? 1) !== 1)
    throw new DicomError('Only single-channel (grayscale) DICOM is supported');
  if (bits !== 8 && bits !== 16) throw new DicomError(`Unsupported bit depth ${bits}`);

  const frames = Number(t['00280008'] ?? 1) || 1;
  const bytes = bits / 8;
  const frameSize = rows * columns;
  if (
    pixelStart + frames * frameSize * bytes > buf.byteLength ||
    pixelLength < frames * frameSize * bytes
  )
    throw new DicomError('Truncated pixel data');

  const signed = t['00280103'] === 1;
  const slope = Number(t['00281053'] ?? 1) || 1;
  const intercept = Number(t['00281052'] ?? 0) || 0;
  const slices: Float32Array[] = [];
  for (let f = 0; f < frames; f++) {
    const slice = new Float32Array(frameSize);
    const base = pixelStart + f * frameSize * bytes;
    for (let i = 0; i < frameSize; i++) {
      const raw =
        bits === 8
          ? signed
            ? v.getInt8(base + i)
            : v.getUint8(base + i)
          : signed
            ? v.getInt16(base + i * 2, true)
            : v.getUint16(base + i * 2, true);
      slice[i] = raw * slope + intercept;
    }
    slices.push(slice);
  }

  const center = parseFloat(String(t['00281050']));
  const width = parseFloat(String(t['00281051']));
  return {
    rows,
    columns,
    frames,
    slices,
    ...(Number.isFinite(center) && Number.isFinite(width) ? { window: { center, width } } : {}),
  };
}

/** Hounsfield window presets: [center, width]. */
export const WINDOW_PRESETS = {
  'Soft Tissue': { center: 40, width: 400 },
  Lung: { center: -600, width: 1500 },
  Bone: { center: 400, width: 1800 },
} as const;

/**
 * Writes windowed 8-bit RGBA grayscale pixels directly into a pre-allocated target buffer.
 * Avoids per-frame typed-array allocations during rapid slice scrolling (#291).
 */
export function applyWindowInto(
  slice: Float32Array,
  center: number,
  width: number,
  target: Uint8ClampedArray,
  invert = false,
): void {
  const lo = center - width / 2;
  const w = Math.max(width, 1);
  const len = Math.min(slice.length, Math.floor(target.length / 4));
  for (let i = 0; i < len; i++) {
    const clamped = Math.max(0, Math.min(255, Math.round((((slice[i] ?? 0) - lo) / w) * 255)));
    const g = invert ? 255 - clamped : clamped;
    const base = i * 4;
    target[base] = g;
    target[base + 1] = g;
    target[base + 2] = g;
    target[base + 3] = 255;
  }
}

/** Maps Hounsfield values to 8-bit RGBA grayscale for the given window. */
export function applyWindow(
  slice: Float32Array,
  center: number,
  width: number,
  invert = false,
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(slice.length * 4);
  applyWindowInto(slice, center, width, out, invert);
  return out;
}

/** Safely revokes a `blob:` Object URL if present. */
export function revokeObjectUrlSafely(url: string | null | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

export interface DicomRenderOptions {
  center: number;
  width: number;
  invert?: boolean;
}

/**
 * Persistent HTML5 Canvas renderer for multi-slice DICOM series (#291).
 *
 * - Acquires a single persistent CanvasRenderingContext2D per canvas element
 * - Reuses a single ImageData pixel buffer across slice navigations (flat heap profile)
 * - Tracks and revokes all created `blob:` Object URLs on replacement and on `dispose()`
 */
export class DicomCanvasRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private imageData: ImageData | null = null;
  private allocatedCols = 0;
  private allocatedRows = 0;
  private activeObjectUrls = new Set<string>();
  private currentSliceBlobUrl: string | null = null;

  /** Attaches to a canvas element, reusing the existing 2D context if already attached. */
  attach(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
    if (this.canvas === canvas && this.ctx) {
      return this.ctx;
    }
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.imageData = null;
    this.allocatedCols = 0;
    this.allocatedRows = 0;
    return this.ctx;
  }

  /** Renders a slice into the persistent canvas context, reusing the ImageData buffer. */
  render(
    canvas: HTMLCanvasElement,
    image: DicomImage,
    frame: number,
    options: DicomRenderOptions,
  ): boolean {
    const ctx = this.attach(canvas);
    const slice = image.slices[frame];
    if (!ctx || !slice) return false;

    if (canvas.width !== image.columns) canvas.width = image.columns;
    if (canvas.height !== image.rows) canvas.height = image.rows;

    if (
      !this.imageData ||
      this.allocatedCols !== image.columns ||
      this.allocatedRows !== image.rows
    ) {
      this.imageData =
        typeof ctx.createImageData === 'function'
          ? ctx.createImageData(image.columns, image.rows)
          : new ImageData(image.columns, image.rows);
      this.allocatedCols = image.columns;
      this.allocatedRows = image.rows;
    }

    applyWindowInto(
      slice,
      options.center,
      options.width,
      this.imageData.data,
      options.invert ?? false,
    );
    ctx.putImageData(this.imageData, 0, 0);

    // Revoke any previous processed slice blob URL once a new slice is rendered
    if (this.currentSliceBlobUrl) {
      this.revokeObjectUrl(this.currentSliceBlobUrl);
      this.currentSliceBlobUrl = null;
    }

    return true;
  }

  /** Registers an externally created `blob:` URL so it is guaranteed to be revoked on cleanup. */
  trackObjectUrl(url: string): string {
    if (url.startsWith('blob:')) {
      this.activeObjectUrls.add(url);
    }
    return url;
  }

  /** Creates a tracked `blob:` URL from a Blob and revokes the previous slice blob URL if replaced. */
  createSliceObjectUrl(blob: Blob): string {
    if (this.currentSliceBlobUrl) {
      this.revokeObjectUrl(this.currentSliceBlobUrl);
    }
    const url = URL.createObjectURL(blob);
    this.activeObjectUrls.add(url);
    this.currentSliceBlobUrl = url;
    return url;
  }

  /** Revokes a specific tracked object URL immediately. */
  revokeObjectUrl(url: string): void {
    revokeObjectUrlSafely(url);
    this.activeObjectUrls.delete(url);
    if (this.currentSliceBlobUrl === url) {
      this.currentSliceBlobUrl = null;
    }
  }

  /** Returns the number of currently unrevoked blob URLs managed by this renderer. */
  get activeObjectUrlCount(): number {
    return this.activeObjectUrls.size;
  }

  /** Clears canvas backing store, drops pixel buffers, and revokes every tracked object URL. */
  dispose(): void {
    for (const url of this.activeObjectUrls) {
      revokeObjectUrlSafely(url);
    }
    this.activeObjectUrls.clear();
    this.currentSliceBlobUrl = null;

    if (this.ctx && this.canvas) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
    }

    this.imageData = null;
    this.allocatedCols = 0;
    this.allocatedRows = 0;
    this.ctx = null;
    this.canvas = null;
  }
}

export function createDicomCanvasRenderer(): DicomCanvasRenderer {
  return new DicomCanvasRenderer();
}

/* ── HIPAA Safe Harbor de-identification verification (#277) ──────────── */

/**
 * DICOM attributes that carry HIPAA Safe Harbor identifiers. A de-identified
 * file must not retain a value in any of these (the scrubber in
 * `src/lib/fileSanitizer.ts` blanks them in place). Keyed by `ggggeeee`.
 */
export const HIPAA_SAFE_HARBOR_DICOM_TAGS: Record<string, string> = {
  '00100010': 'PatientName',
  '00100020': 'PatientID',
  '00100021': 'IssuerOfPatientID',
  '00100030': 'PatientBirthDate',
  '00100032': 'PatientBirthTime',
  '00101000': 'OtherPatientIDs',
  '00101001': 'OtherPatientNames',
  '00101040': 'PatientAddress',
  '00102154': 'PatientTelephoneNumbers',
  '00080050': 'AccessionNumber',
  '00080080': 'InstitutionName',
  '00080081': 'InstitutionAddress',
  '00080090': 'ReferringPhysicianName',
  '00081050': 'PerformingPhysicianName',
  '00081070': 'OperatorsName',
  '00181000': 'DeviceSerialNumber',
};

/**
 * Clinically significant attributes that MUST survive de-identification; they
 * carry no patient identity and are needed to interpret the pixels.
 */
export const PRESERVED_CLINICAL_DICOM_TAGS: Record<string, string> = {
  '00180050': 'SliceThickness',
  '00280030': 'PixelSpacing',
  '00280010': 'Rows',
  '00280011': 'Columns',
  '00281052': 'RescaleIntercept',
  '00281053': 'RescaleSlope',
  '00080060': 'Modality',
};

export interface DeIdentificationReport {
  /** True when no HIPAA Safe Harbor attribute retains a value. */
  deIdentified: boolean;
  /** Safe Harbor attributes that still carry a value (empty when fully de-identified). */
  residualIdentifiers: Array<{ tag: string; name: string; value: string | number }>;
  /** Clinical attributes found intact in the file. */
  preservedClinical: Array<{ tag: string; name: string; value: string | number }>;
}

const hasValue = (value: string | number): boolean =>
  typeof value === 'number' ? Number.isFinite(value) : value.trim().length > 0;

/**
 * Audits whether a DICOM buffer has been de-identified: confirms no HIPAA Safe
 * Harbor attribute retains a value, and reports which clinical attributes are
 * preserved. Reads the real (non-redacted) values so residual identifiers are
 * detectable. Time O(t) in the number of header elements; space O(t).
 */
export function verifyDeIdentification(buf: ArrayBuffer): DeIdentificationReport {
  const tags = parseDicomTags(buf, { includePatientMetadata: true });
  const residualIdentifiers: DeIdentificationReport['residualIdentifiers'] = [];
  const preservedClinical: DeIdentificationReport['preservedClinical'] = [];

  for (const tag of tags) {
    const identityName = HIPAA_SAFE_HARBOR_DICOM_TAGS[tag.tag];
    if (identityName && hasValue(tag.value)) {
      residualIdentifiers.push({ tag: tag.tag, name: identityName, value: tag.value });
      continue;
    }
    const clinicalName = PRESERVED_CLINICAL_DICOM_TAGS[tag.tag];
    if (clinicalName && hasValue(tag.value)) {
      preservedClinical.push({ tag: tag.tag, name: clinicalName, value: tag.value });
    }
  }

  return { deIdentified: residualIdentifiers.length === 0, residualIdentifiers, preservedClinical };
}

/** Renders a single DICOM frame onto an HTMLCanvasElement with window/level and invert support. */
export function renderDicomToCanvas(
  canvas: HTMLCanvasElement,
  image: DicomImage,
  frame: number,
  options: DicomRenderOptions,
): boolean {
  const ctx = canvas.getContext('2d');
  const slice = image.slices[frame];
  if (!ctx || !slice) return false;
  if (canvas.width !== image.columns) canvas.width = image.columns;
  if (canvas.height !== image.rows) canvas.height = image.rows;
  const pixels = applyWindow(slice, options.center, options.width, options.invert ?? false);
  ctx.putImageData(new ImageData(pixels, image.columns, image.rows), 0, 0);
  return true;
}

/* ── Offline DICOM Thumbnail Generator & IndexedDB Cache (#353) ───── */

export const DICOM_THUMBNAIL_SIZE = 128;
export const DICOM_THUMBNAIL_DB = 'heliora-dicom-thumbnails';
export const DICOM_THUMBNAIL_STORE = 'thumbnails';

export interface DicomThumbnailRecord {
  key: string;
  dataUrl: string;
  size: number;
  cachedAt: number;
}

export interface DicomThumbnailCache {
  get(key: string): Promise<string | null>;
  set(key: string, dataUrl: string, size?: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

/**
 * Safari/WebKit-safe IndexedDB cache storing `128x128` DICOM thumbnail data URLs
 * for instant offline image grid review.
 *
 * Time: O(1) indexed key lookup/put. Space: O(T * S) where S is PNG data URL size (~2–8 KB).
 */
export const indexedDbDicomThumbnailCache: DicomThumbnailCache = {
  async get(key) {
    if (typeof indexedDB === 'undefined') return null;
    try {
      const record = await runSyncIdbTransaction<DicomThumbnailRecord | undefined>(
        {
          dbName: DICOM_THUMBNAIL_DB,
          storeName: DICOM_THUMBNAIL_STORE,
          version: 1,
          storeOptions: { keyPath: 'key' },
        },
        'readonly',
        (store) => store.get(key),
      );
      return record?.dataUrl ?? null;
    } catch {
      return null;
    }
  },

  async set(key, dataUrl, size = DICOM_THUMBNAIL_SIZE) {
    if (typeof indexedDB === 'undefined') return;
    try {
      const record: DicomThumbnailRecord = {
        key,
        dataUrl,
        size,
        cachedAt: Date.now(),
      };
      await runSyncIdbTransaction(
        {
          dbName: DICOM_THUMBNAIL_DB,
          storeName: DICOM_THUMBNAIL_STORE,
          version: 1,
          storeOptions: { keyPath: 'key' },
        },
        'readwrite',
        (store) => store.put(record),
      );
    } catch {
      // Non-critical if IndexedDB quota is exceeded.
    }
  },

  async delete(key) {
    if (typeof indexedDB === 'undefined') return;
    try {
      await runSyncIdbTransaction(
        {
          dbName: DICOM_THUMBNAIL_DB,
          storeName: DICOM_THUMBNAIL_STORE,
          version: 1,
          storeOptions: { keyPath: 'key' },
        },
        'readwrite',
        (store) => store.delete(key),
      );
    } catch {
      // Ignore deletion errors.
    }
  },

  async clear() {
    if (typeof indexedDB === 'undefined') return;
    try {
      await runSyncIdbTransaction(
        {
          dbName: DICOM_THUMBNAIL_DB,
          storeName: DICOM_THUMBNAIL_STORE,
          version: 1,
          storeOptions: { keyPath: 'key' },
        },
        'readwrite',
        (store) => store.clear(),
      );
    } catch {
      // Ignore clear errors.
    }
  },
};

/** In-memory thumbnail cache for unit tests and non-IndexedDB environments. */
export function createMemoryDicomThumbnailCache(): DicomThumbnailCache {
  const store = new Map<string, string>();
  return {
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, dataUrl) {
      store.set(key, dataUrl);
    },
    async delete(key) {
      store.delete(key);
    },
    async clear() {
      store.clear();
    },
  };
}

export interface DownsampleThumbnailOptions {
  center?: number;
  width?: number;
  invert?: boolean;
}

/**
 * Downsamples a single DICOM grayscale slice into an aspect-preserving `targetSize x targetSize`
 * RGBA buffer (letterboxed on black background).
 *
 * - Uses area averaging (box filter) when shrinking to avoid aliasing artifacts.
 * - Uses bilinear sampling when the source dimension is smaller than `targetSize`.
 * - Auto-windows to the slice's min/max range when no explicit window center/width is supplied.
 *
 * Time: O(srcRows * srcCols + targetSize^2).
 * Space: O(targetSize^2) (fixed 64 KB RGBA output for 128x128).
 */
export function downsampleSliceToThumbnail(
  slice: Float32Array,
  srcCols: number,
  srcRows: number,
  targetSize = DICOM_THUMBNAIL_SIZE,
  options: DownsampleThumbnailOptions = {},
): Uint8ClampedArray<ArrayBuffer> {
  if (srcCols <= 0 || srcRows <= 0 || targetSize <= 0) {
    throw new DicomError('Invalid dimensions for DICOM thumbnail downsampling.');
  }

  // Determine intensity window (use embedded/explicit preset or auto min-max).
  let center = options.center;
  let width = options.width;
  if (center === undefined || width === undefined || !Number.isFinite(center) || !Number.isFinite(width)) {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < slice.length; i++) {
      const v = slice[i] ?? 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 1;
    }
    center = (min + max) / 2;
    width = Math.max(max - min, 1);
  }

  const lo = center - width / 2;
  const w = Math.max(width, 1);
  const invert = options.invert ?? false;

  const out = new Uint8ClampedArray(targetSize * targetSize * 4);
  // Pre-fill opaque black background for aspect-ratio letterboxing.
  for (let i = 3; i < out.length; i += 4) {
    out[i] = 255;
  }

  const scale = Math.min(targetSize / srcCols, targetSize / srcRows);
  const dstW = Math.max(1, Math.round(srcCols * scale));
  const dstH = Math.max(1, Math.round(srcRows * scale));
  const offsetX = Math.floor((targetSize - dstW) / 2);
  const offsetY = Math.floor((targetSize - dstH) / 2);

  for (let dy = 0; dy < dstH; dy++) {
    const syStart = (dy * srcRows) / dstH;
    const syEnd = ((dy + 1) * srcRows) / dstH;
    const y0 = Math.floor(syStart);
    const y1 = Math.min(srcRows, Math.max(y0 + 1, Math.ceil(syEnd)));

    for (let dx = 0; dx < dstW; dx++) {
      const sxStart = (dx * srcCols) / dstW;
      const sxEnd = ((dx + 1) * srcCols) / dstW;
      const x0 = Math.floor(sxStart);
      const x1 = Math.min(srcCols, Math.max(x0 + 1, Math.ceil(sxEnd)));

      let sampleValue: number;
      if (srcCols >= dstW || srcRows >= dstH) {
        // Area-averaging box filter over source pixels mapped to this thumbnail pixel.
        let sum = 0;
        let count = 0;
        for (let sy = y0; sy < y1; sy++) {
          const rowBase = sy * srcCols;
          for (let sx = x0; sx < x1; sx++) {
            sum += slice[rowBase + sx] ?? 0;
            count++;
          }
        }
        sampleValue = count > 0 ? sum / count : 0;
      } else {
        // Bilinear interpolation when upscaling tiny DICOM fixtures.
        const sx = ((dx + 0.5) * srcCols) / dstW - 0.5;
        const sy = ((dy + 0.5) * srcRows) / dstH - 0.5;
        const ix = Math.max(0, Math.min(srcCols - 1, Math.floor(sx)));
        const iy = Math.max(0, Math.min(srcRows - 1, Math.floor(sy)));
        const ix2 = Math.min(srcCols - 1, ix + 1);
        const iy2 = Math.min(srcRows - 1, iy + 1);
        const fx = Math.max(0, sx - ix);
        const fy = Math.max(0, sy - iy);
        const v00 = slice[iy * srcCols + ix] ?? 0;
        const v10 = slice[iy * srcCols + ix2] ?? 0;
        const v01 = slice[iy2 * srcCols + ix] ?? 0;
        const v11 = slice[iy2 * srcCols + ix2] ?? 0;
        sampleValue =
          (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      }

      const clamped = Math.max(0, Math.min(255, Math.round(((sampleValue - lo) / w) * 255)));
      const gray = invert ? 255 - clamped : clamped;
      const outIdx = ((dy + offsetY) * targetSize + (dx + offsetX)) * 4;
      out[outIdx] = gray;
      out[outIdx + 1] = gray;
      out[outIdx + 2] = gray;
      out[outIdx + 3] = 255;
    }
  }

  return out;
}

/**
 * Generates a `128x128` thumbnail RGBA buffer directly from a DICOM `ArrayBuffer`.
 * Used both inside `dicomThumbnail.worker.ts` and as an inline fallback when Workers
 * are unavailable.
 */
export function buildDicomThumbnailPixels(
  buf: ArrayBuffer,
  options: { size?: number; frame?: number; invert?: boolean } = {},
): { rgba: Uint8ClampedArray<ArrayBuffer>; size: number } {
  const size = options.size ?? DICOM_THUMBNAIL_SIZE;
  const image = parseDicomImage(buf);
  const frameIdx = Math.max(0, Math.min(image.frames - 1, options.frame ?? 0));
  const slice = image.slices[frameIdx]!;
  const rgba = downsampleSliceToThumbnail(slice, image.columns, image.rows, size, {
    ...(image.window ? { center: image.window.center, width: image.window.width } : {}),
    ...(options.invert !== undefined ? { invert: options.invert } : {}),
  });
  return { rgba, size };
}

/** Encodes an RGBA pixel buffer of `size x size` into a PNG data URL via HTMLCanvasElement. */
export function rgbaToThumbnailDataUrl(rgba: Uint8ClampedArray, size: number): string {
  if (typeof document === 'undefined') {
    throw new DicomError('Canvas encoding requires a browser document context.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new DicomError('Unable to acquire 2D canvas context for thumbnail encoding.');
  }
  const imageData =
    typeof ctx.createImageData === 'function'
      ? ctx.createImageData(size, size)
      : new ImageData(size, size);
  imageData.data.set(rgba);
  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/png');
}

export interface DicomThumbnailWorkerResponse {
  id: string;
  ok: boolean;
  rgba?: ArrayBuffer;
  dataUrl?: string;
  size: number;
  error?: string;
}

export interface GenerateDicomThumbnailOptions {
  /** Cache key for IndexedDB persistence (defaults to `source` when a URL string is passed). */
  cacheKey?: string;
  /** Output square thumbnail dimension in pixels. Default: `128`. */
  size?: number;
  /** Frame index to preview for multi-frame DICOMs. Default: `0`. */
  frame?: number;
  invert?: boolean;
  /** Thumbnail cache override (primarily for tests). */
  cache?: DicomThumbnailCache;
  /** Optional Web Worker instance override (for unit tests). */
  worker?: Worker | null;
  /** Optional fetch implementation override. */
  fetchImpl?: typeof fetch;
  /** Optional AbortSignal to cancel fetching / worker waiting. */
  signal?: AbortSignal;
  /** Optional timeout in ms waiting for the worker. Default: `15_000`. */
  timeoutMs?: number;
}

let thumbnailWorkerSeq = 0;

function runThumbnailInWorker(
  worker: Worker,
  buffer: ArrayBuffer,
  size: number,
  frame: number,
  invert: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ dataUrl?: string; rgba?: Uint8ClampedArray; size: number }> {
  const id = `dcm_thumb_${++thumbnailWorkerSeq}`;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    const cleanup = () => {
      clearTimeout(timer);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`DICOM thumbnail worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const onError = (err: ErrorEvent) => {
      cleanup();
      reject(new Error(err.message || 'DICOM thumbnail worker failed'));
    };

    const onMessage = (event: MessageEvent<DicomThumbnailWorkerResponse>) => {
      if (!event.data || event.data.id !== id) return;
      cleanup();
      if (!event.data.ok) {
        reject(new DicomError(event.data.error || 'Failed to generate DICOM thumbnail'));
        return;
      }
      resolve({
        size: event.data.size,
        ...(event.data.dataUrl ? { dataUrl: event.data.dataUrl } : {}),
        ...(event.data.rgba ? { rgba: new Uint8ClampedArray(event.data.rgba) } : {}),
      });
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    // Clone only when transferring so callers keep their original buffer intact if needed.
    const transferable = buffer.slice(0);
    worker.postMessage({ id, buffer: transferable, size, frame, invert }, [transferable]);
  });
}

/**
 * Generates (or loads from IndexedDB cache) a `128x128` preview data URL for a DICOM image.
 *
 * 1. Checks IndexedDB cache first (`O(1)`) for instant offline grid rendering.
 * 2. Downsamples pixel data inside a dedicated Web Worker (zero-copy `ArrayBuffer` transfer),
 *    falling back cleanly to inline downsampling when Workers are unavailable.
 * 3. Persists the resulting `data:image/png;base64,...` URL in IndexedDB.
 */
export async function generateDicomThumbnail(
  source: ArrayBuffer | string,
  options: GenerateDicomThumbnailOptions = {},
): Promise<string> {
  const size = options.size ?? DICOM_THUMBNAIL_SIZE;
  const frame = options.frame ?? 0;
  const invert = options.invert ?? false;
  const cache = options.cache ?? indexedDbDicomThumbnailCache;
  const cacheKey = options.cacheKey ?? (typeof source === 'string' ? source : undefined);

  if (cacheKey) {
    const cached = await cache.get(cacheKey);
    if (cached) return cached;
  }

  let buffer: ArrayBuffer;
  if (typeof source === 'string') {
    const fetchFn = options.fetchImpl ?? fetch;
    const response = await fetchFn(source, options.signal ? { signal: options.signal } : undefined);
    if (!response.ok) {
      throw new DicomError(`Failed to load DICOM image (${response.status})`);
    }
    buffer = await response.arrayBuffer();
  } else {
    buffer = source;
  }

  let dataUrl: string | null = null;
  let workerInstance: Worker | null = options.worker !== undefined ? options.worker : null;
  let shouldTerminateWorker = false;

  if (options.worker === undefined) {
    workerInstance = createDicomThumbnailWorker();
    shouldTerminateWorker = workerInstance !== null;
  }

  try {
    if (workerInstance) {
      const workerResult = await runThumbnailInWorker(
        workerInstance,
        buffer,
        size,
        frame,
        invert,
        options.timeoutMs ?? 15_000,
        options.signal,
      );
      if (workerResult.dataUrl) {
        dataUrl = workerResult.dataUrl;
      } else if (workerResult.rgba) {
        dataUrl = rgbaToThumbnailDataUrl(workerResult.rgba, workerResult.size);
      }
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    // Fall back to inline downsampling if the Web Worker fails or cannot run in this runtime.
  } finally {
    if (shouldTerminateWorker && workerInstance) {
      workerInstance.terminate();
    }
  }

  if (!dataUrl) {
    const { rgba } = buildDicomThumbnailPixels(buffer, { size, frame, invert });
    dataUrl = rgbaToThumbnailDataUrl(rgba, size);
  }

  if (cacheKey) {
    await cache.set(cacheKey, dataUrl, size);
  }

  return dataUrl;
}

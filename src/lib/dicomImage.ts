/**
 * Minimal reader for uncompressed little-endian DICOM pixel data (single or multi-frame).
 *
 * Only the tags needed to draw pixels are read; every other attribute (patient name, ID,
 * birth date, …) is skipped without being decoded, so nothing identifying can reach the UI.
 * Compressed transfer syntaxes are rejected rather than half-rendered.
 */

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

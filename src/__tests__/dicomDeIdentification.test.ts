/**
 * @jest-environment node
 */
import { sanitizeFile } from '@/lib/fileSanitizer';
import {
  verifyDeIdentification,
  HIPAA_SAFE_HARBOR_DICOM_TAGS,
  PRESERVED_CLINICAL_DICOM_TAGS,
} from '@/lib/dicomImage';

const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const LONG_VRS = new Set(['OB', 'OW', 'OF', 'OD', 'OL', 'SQ', 'UC', 'UN', 'UR', 'UT']);

/** Encodes one explicit-VR little-endian DICOM data element; `value` must be even-length. */
function element(group: number, elem: number, vr: string, value: Uint8Array): Uint8Array {
  const header = LONG_VRS.has(vr) ? 12 : 8;
  const out = new Uint8Array(header + value.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, elem, true);
  out[4] = vr.charCodeAt(0);
  out[5] = vr.charCodeAt(1);
  if (LONG_VRS.has(vr)) {
    view.setUint32(8, value.length, true);
    out.set(value, 12);
  } else {
    view.setUint16(6, value.length, true);
    out.set(value, 8);
  }
  return out;
}

/** Text value padded to even length (space for most VRs, NUL for UI). */
function text(value: string, pad = ' '): Uint8Array {
  const padded = value.length % 2 === 0 ? value : value + pad;
  return new TextEncoder().encode(padded);
}

function uint16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, true);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** A minimal single-frame CT DICOM carrying identity + clinical attributes. */
function buildDicom(): Uint8Array {
  const preamble = new Uint8Array(132);
  preamble.set(new TextEncoder().encode('DICM'), 128);
  return concat([
    preamble,
    element(0x0002, 0x0010, 'UI', text(EXPLICIT_LE, '\0')),
    element(0x0008, 0x0060, 'CS', text('CT')), // Modality (clinical)
    element(0x0008, 0x0080, 'LO', text('Heliora General')), // InstitutionName (identity)
    element(0x0010, 0x0010, 'PN', text('Doe^John')), // PatientName (identity)
    element(0x0010, 0x0020, 'LO', text('MRN-0042')), // PatientID (identity)
    element(0x0010, 0x0030, 'DA', text('19800102')), // PatientBirthDate / DOB (identity)
    element(0x0018, 0x0050, 'DS', text('2.5')), // SliceThickness (clinical)
    element(0x0028, 0x0010, 'US', uint16(4)), // Rows (clinical)
    element(0x0028, 0x0011, 'US', uint16(4)), // Columns (clinical)
    element(0x0028, 0x0030, 'DS', text('0.5\\0.5')), // PixelSpacing (clinical)
    element(0x7fe0, 0x0010, 'OW', new Uint8Array(32)), // PixelData
  ]);
}

describe('DICOM HIPAA Safe Harbor de-identification (#277)', () => {
  it('names PatientName, PatientID, DOB and Institution as identity tags, and the clinical tags as preserved', () => {
    expect(HIPAA_SAFE_HARBOR_DICOM_TAGS['00100010']).toBe('PatientName');
    expect(HIPAA_SAFE_HARBOR_DICOM_TAGS['00100020']).toBe('PatientID');
    expect(HIPAA_SAFE_HARBOR_DICOM_TAGS['00100030']).toBe('PatientBirthDate');
    expect(HIPAA_SAFE_HARBOR_DICOM_TAGS['00080080']).toBe('InstitutionName');
    expect(PRESERVED_CLINICAL_DICOM_TAGS['00180050']).toBe('SliceThickness');
    expect(PRESERVED_CLINICAL_DICOM_TAGS['00280030']).toBe('PixelSpacing');
  });

  it('flags the original file as carrying residual identifiers', () => {
    const report = verifyDeIdentification(buildDicom().buffer);
    expect(report.deIdentified).toBe(false);
    const names = report.residualIdentifiers.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['PatientName', 'PatientID', 'PatientBirthDate', 'InstitutionName']),
    );
  });

  it('scrubs identity headers and preserves SliceThickness and PixelSpacing after sanitization', async () => {
    const sanitized = await sanitizeFile(new File([buildDicom()], 'scan.dcm'));
    expect(sanitized.format).toBe('dicom');

    const report = verifyDeIdentification(await sanitized.file.arrayBuffer());

    expect(report.deIdentified).toBe(true);
    expect(report.residualIdentifiers).toEqual([]);

    const preserved = report.preservedClinical.reduce<Record<string, string | number>>((acc, c) => {
      acc[c.name] = c.value;
      return acc;
    }, {});
    expect(preserved.SliceThickness).toBe('2.5');
    expect(preserved.PixelSpacing).toBe('0.5\\0.5');
    expect(preserved.Modality).toBe('CT');
    expect(preserved.Rows).toBe(4);
  });
});

/**
 * @jest-environment jsdom
 */
import { parseCCDA } from '@/lib/bulkRecordParser';

/** A compact but structurally valid C-CDA with the four target sections. */
const SAMPLE_CCDA = `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <component><structuredBody>

    <component><section>
      <templateId root="2.16.840.1.113883.10.20.22.2.5.1"/>
      <code code="11450-4" codeSystem="2.16.840.1.113883.6.1" displayName="Problem List"/>
      <title>Problems</title>
      <entry><act><entryRelationship>
        <observation classCode="OBS" moodCode="EVN">
          <templateId root="2.16.840.1.113883.10.20.22.4.4"/>
          <statusCode code="completed"/>
          <effectiveTime><low value="20180312"/></effectiveTime>
          <value xsi:type="CD" code="E11.9" codeSystem="2.16.840.1.113883.6.90"
                 codeSystemName="ICD-10-CM" displayName="Type 2 diabetes mellitus"/>
        </observation>
      </entryRelationship></act></entry>
    </section></component>

    <component><section>
      <templateId root="2.16.840.1.113883.10.20.22.2.1.1"/>
      <code code="10160-0" codeSystem="2.16.840.1.113883.6.1" displayName="History of medication use"/>
      <title>Medications</title>
      <entry><substanceAdministration classCode="SBADM" moodCode="EVN">
        <templateId root="2.16.840.1.113883.10.20.22.4.16"/>
        <statusCode code="active"/>
        <effectiveTime xsi:type="IVL_TS"><low value="20200101"/></effectiveTime>
        <doseQuantity value="500" unit="mg"/>
        <consumable><manufacturedProduct><manufacturedMaterial>
          <code code="860975" codeSystem="2.16.840.1.113883.6.88" codeSystemName="RxNorm"
                displayName="Metformin"/>
        </manufacturedMaterial></manufacturedProduct></consumable>
      </substanceAdministration></entry>
    </section></component>

    <component><section>
      <templateId root="2.16.840.1.113883.10.20.22.2.6.1"/>
      <code code="48765-2" codeSystem="2.16.840.1.113883.6.1" displayName="Allergies"/>
      <title>Allergies</title>
      <entry><act><entryRelationship>
        <observation classCode="OBS" moodCode="EVN">
          <templateId root="2.16.840.1.113883.10.20.22.4.7"/>
          <statusCode code="completed"/>
          <participant typeCode="CSM"><participantRole classCode="MANU"><playingEntity classCode="MMAT">
            <code code="7980" codeSystem="2.16.840.1.113883.6.88" displayName="Penicillin G"/>
          </playingEntity></participantRole></participant>
          <entryRelationship typeCode="MFST">
            <observation classCode="OBS" moodCode="EVN">
              <templateId root="2.16.840.1.113883.10.20.22.4.9"/>
              <value xsi:type="CD" code="247472004" codeSystem="2.16.840.1.113883.6.96"
                     displayName="Hives"/>
            </observation>
          </entryRelationship>
        </observation>
      </entryRelationship></act></entry>
    </section></component>

    <component><section>
      <templateId root="2.16.840.1.113883.10.20.22.2.2.1"/>
      <code code="11369-6" codeSystem="2.16.840.1.113883.6.1" displayName="History of immunizations"/>
      <title>Immunizations</title>
      <entry><substanceAdministration classCode="SBADM" moodCode="EVN" negationInd="false">
        <templateId root="2.16.840.1.113883.10.20.22.4.52"/>
        <statusCode code="completed"/>
        <effectiveTime value="20211015"/>
        <consumable><manufacturedProduct><manufacturedMaterial>
          <code code="141" codeSystem="2.16.840.1.113883.12.292" codeSystemName="CVX"
                displayName="Influenza, seasonal, injectable"/>
        </manufacturedMaterial></manufacturedProduct></consumable>
      </substanceAdministration></entry>
    </section></component>

  </structuredBody></component>
</ClinicalDocument>`;

describe('parseCCDA (#278)', () => {
  const result = parseCCDA(SAMPLE_CCDA);

  it('extracts problems with code, system and onset date', () => {
    expect(result.problems).toEqual([
      expect.objectContaining({
        problem: 'Type 2 diabetes mellitus',
        code: 'E11.9',
        codeSystem: 'ICD-10-CM',
        status: 'completed',
        onsetDate: '20180312',
      }),
    ]);
  });

  it('extracts medications with dose and RxNorm code', () => {
    expect(result.medications).toEqual([
      expect.objectContaining({ name: 'Metformin', dose: '500 mg', code: '860975', status: 'active' }),
    ]);
  });

  it('extracts allergies with substance and reaction', () => {
    expect(result.allergies).toEqual([
      expect.objectContaining({ substance: 'Penicillin G', reaction: 'Hives', code: '7980' }),
    ]);
  });

  it('extracts immunizations with the administration date', () => {
    expect(result.immunizations).toEqual([
      expect.objectContaining({ vaccine: 'Influenza, seasonal, injectable', code: '141', date: '20211015' }),
    ]);
  });
});

describe('parseCCDA — section matching & tolerance (#278)', () => {
  it('matches a section by LOINC code even without an entry-level templateId', () => {
    const xml = `<?xml version="1.0"?>
      <ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
        <component><structuredBody><component><section>
          <code code="11450-4" codeSystem="2.16.840.1.113883.6.1"/>
          <entry><observation>
            <value xsi:type="CD" code="195967001" displayName="Asthma"/>
          </observation></entry>
        </section></component></structuredBody></component>
      </ClinicalDocument>`;
    expect(parseCCDA(xml).problems).toEqual([
      expect.objectContaining({ problem: 'Asthma', code: '195967001' }),
    ]);
  });

  it('returns empty arrays for a document with no target sections', () => {
    const xml = `<ClinicalDocument xmlns="urn:hl7-org:v3"><component><structuredBody>
      <component><section><code code="29762-2"/><title>Social History</title></section></component>
    </structuredBody></component></ClinicalDocument>`;
    expect(parseCCDA(xml)).toEqual({ allergies: [], medications: [], problems: [], immunizations: [] });
  });

  it('rejects a non-ClinicalDocument root', () => {
    expect(() => parseCCDA('<Bundle xmlns="urn:hl7-org:v3"/>')).toThrow('ClinicalDocument');
  });

  it('rejects malformed XML', () => {
    expect(() => parseCCDA('<ClinicalDocument><unclosed></ClinicalDocument>')).toThrow();
  });
});

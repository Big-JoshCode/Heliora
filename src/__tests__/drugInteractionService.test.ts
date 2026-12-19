import { assessPediatricDose } from '@/services/drugInteractionService';

describe('assessPediatricDose', () => {
  const window = { weightKg: 20, minimumMgPerKg: 5, maximumMgPerKg: 10 };

  it.each([
    [100, 'within'],
    [200, 'within'],
    [99.99, 'below'],
    [200.01, 'above'],
  ])('classifies dose boundary at %s mg', (doseMg, status) => {
    expect(assessPediatricDose({ doseMg, ...window })?.status).toBe(status);
  });

  it('calculates the dose per kilogram', () => {
    expect(assessPediatricDose({ doseMg: 150, ...window })?.doseMgPerKg).toBe(7.5);
  });

  it.each([
    { doseMg: 0, ...window },
    { doseMg: 100, weightKg: 0, minimumMgPerKg: 5, maximumMgPerKg: 10 },
    { doseMg: 100, weightKg: 20, minimumMgPerKg: 10, maximumMgPerKg: 5 },
    { doseMg: Number.NaN, ...window },
  ])('rejects invalid measurements and ranges: %p', (params) => {
    expect(assessPediatricDose(params)).toBeNull();
  });
});
import { describe, expect, it } from 'vitest';
import {
  buildCleanNanoDropCsv,
  buildSampleUvVisDataset,
  computeDilutionPlan,
  deconvolveMixture,
  diagnoseSpectrum,
  findLocalPeaks,
  mergeNanoDropDatasets,
  parseNanoDropFile,
  processSpectrum,
  savitzkyGolaySmooth,
  valueAtWavelength,
} from '../src/utils/nanodropParser';

describe('nanodropParser UV-Vis analysis engine', () => {
  it('parses Thermo NanoDrop TSV exports with leading metadata rows', () => {
    const tsv = [
      'Module\tUV-Vis',
      'Date\t2026-12-08',
      'Sample ID\tRxn_Well_A3',
      'Wavelength (nm)\t10mm Absorbance',
      '220\t0.150',
      '280\t0.840',
      '350\t0.210',
      '700\t0.005',
    ].join('\n');

    const ds = parseNanoDropFile('well_a3.tsv', tsv);
    expect(ds.format).toBe('csv');
    expect(ds.wavelengths).toEqual([220, 280, 350, 700]);
    expect(ds.spectra).toHaveLength(1);
    expect(ds.spectra[0].name).toBe('Rxn_Well_A3');
    expect(valueAtWavelength(ds.wavelengths, ds.spectra[0].values, 280)).toBeCloseTo(0.84, 5);
  });

  it('merges two datasets onto a shared wavelength grid with linear interpolation', () => {
    const csvA = ['wavelength,Ref_A', '220,0.1', '240,0.5', '260,0.9', '280,0.2'].join('\n');
    const csvB = ['wavelength,Sample_1', '220,0.2', '250,0.8', '280,0.4'].join('\n');

    const a = parseNanoDropFile('refs.csv', csvA);
    const b = parseNanoDropFile('plate.csv', csvB);
    const merged = mergeNanoDropDatasets(a, b);

    expect(merged.spectra).toHaveLength(2);
    expect(merged.wavelengths).toEqual([220, 240, 260, 280]);
    // At 240 nm, linear interp between (220, 0.2) and (250, 0.8) = 0.6
    expect(valueAtWavelength(merged.wavelengths, merged.spectra[1].values, 240)).toBeCloseTo(0.6, 5);
  });

  it('keeps the first file\'s spectrum ids unchanged when a second file is appended', () => {
    // Two runs off the same instrument, so the sample names repeat. The viewer remembers the
    // blank, the shown curves and the reference slots by id; if appending renumbers the ids
    // already on screen, every one of those choices is silently lost.
    const run1 = ['wavelength,Blank,Sample_1', '220,0.01,0.40', '260,0.01,0.90', '300,0.01,0.20'].join('\n');
    const run2 = ['wavelength,Blank,Sample_1', '220,0.02,0.55', '260,0.02,0.80', '300,0.02,0.15'].join('\n');

    const a = parseNanoDropFile('run1.csv', run1);
    const b = parseNanoDropFile('run2.csv', run2);
    const idsBefore = a.spectra.map((sp) => sp.id);

    const merged = mergeNanoDropDatasets(a, b);

    expect(merged.spectra).toHaveLength(4);
    expect(merged.spectra.slice(0, 2).map((sp) => sp.id)).toEqual(idsBefore);
    expect(new Set(merged.spectra.map((sp) => sp.id)).size).toBe(4);
    // Repeated names are still numbered for the eye, which is a display matter only.
    expect(merged.spectra.map((sp) => sp.name)).toEqual([
      'Blank (#1)',
      'Sample_1 (#1)',
      'Blank (#2)',
      'Sample_1 (#2)',
    ]);
    // The data each id points at is still that file's data.
    expect(valueAtWavelength(merged.wavelengths, merged.spectra[1].values, 260)).toBeCloseTo(0.9, 5);
    expect(valueAtWavelength(merged.wavelengths, merged.spectra[3].values, 260)).toBeCloseTo(0.8, 5);
  });

  it('holds ids steady across a third appended file', () => {
    const mk = (name: string, v: number) =>
      parseNanoDropFile(name, ['wavelength,Sample_1', `220,${v}`, `260,${v}`, `300,${v}`].join('\n'));

    const a = mk('run1.csv', 0.1);
    const firstIds = a.spectra.map((sp) => sp.id);
    const twoFiles = mergeNanoDropDatasets(a, mk('run2.csv', 0.2));
    const threeFiles = mergeNanoDropDatasets(twoFiles, mk('run3.csv', 0.3));

    expect(threeFiles.spectra).toHaveLength(3);
    expect(threeFiles.spectra.slice(0, 1).map((sp) => sp.id)).toEqual(firstIds);
    expect(threeFiles.spectra[1].id).toBe(twoFiles.spectra[1].id);
    expect(new Set(threeFiles.spectra.map((sp) => sp.id)).size).toBe(3);
  });

  it('does not collide ids when the same file is appended twice', () => {
    const csv = ['wavelength,Sample_1', '220,0.1', '260,0.5', '300,0.2'].join('\n');
    const a = parseNanoDropFile('run1.csv', csv);
    const again = parseNanoDropFile('run1.csv', csv);

    const merged = mergeNanoDropDatasets(a, again);

    expect(merged.spectra).toHaveLength(2);
    expect(new Set(merged.spectra.map((sp) => sp.id)).size).toBe(2);
  });

  it('preserves quadratic curves under Savitzky-Golay 5-pt and 9-pt smoothing', () => {
    const vals = Array.from({ length: 21 }, (_, i) => 0.01 * (i - 10) * (i - 10) + 0.5);
    const s5 = savitzkyGolaySmooth(vals, 5);
    const s9 = savitzkyGolaySmooth(vals, 9);
    for (let i = 4; i < 17; i += 1) {
      expect(s5[i]).toBeCloseTo(vals[i], 6);
      expect(s9[i]).toBeCloseTo(vals[i], 6);
    }
  });

  it('applies blank subtraction, reference baseline zeroing, normalization, and derivatives', () => {
    const demo = buildSampleUvVisDataset();
    const blank = demo.spectra[0];
    const turbid = demo.spectra.find((s) => s.name === 'Well_A6_Turbid_QC')!;

    const rawProc = processSpectrum(demo.wavelengths, turbid.values, {
      blankValues: blank.values,
      baselineMode: 'none',
      baselineRefNm: 700,
      smoothWindow: 0,
      transform: 'absorbance',
      minNm: 220,
      maxNm: 750,
    });
    const zeroedProc = processSpectrum(demo.wavelengths, turbid.values, {
      blankValues: blank.values,
      baselineMode: 'ref_wl',
      baselineRefNm: 700,
      smoothWindow: 5,
      transform: 'normalized',
      minNm: 220,
      maxNm: 750,
    });

    // Turbid sample has ~0.14 AU baseline drift before zeroing and ~0 after zeroing at 700 nm
    expect(valueAtWavelength(demo.wavelengths, rawProc.absorbanceValues, 700)!).toBeGreaterThan(0.1);
    expect(Math.abs(valueAtWavelength(demo.wavelengths, zeroedProc.absorbanceValues, 700)!)).toBeLessThan(0.01);
    // Normalized curve max equals 1.0
    const maxNorm = Math.max(...zeroedProc.displayValues);
    expect(maxNorm).toBeCloseTo(1.0, 4);
  });

  it('detects true local absorption peaks and diagnoses saturated/turbid spectra', () => {
    const demo = buildSampleUvVisDataset();
    const blank = demo.spectra[0];
    const sub = demo.spectra[1]; // peaks at 272 nm and 336 nm
    const turbid = demo.spectra.find((s) => s.name === 'Well_A6_Turbid_QC')!;
    const sat = demo.spectra.find((s) => s.name === 'Well_B1_Concentrated_QC')!;

    const subAbs = processSpectrum(demo.wavelengths, sub.values, {
      blankValues: blank.values,
      baselineMode: 'none',
      baselineRefNm: 700,
      smoothWindow: 5,
      transform: 'absorbance',
      minNm: 220,
      maxNm: 750,
    }).absorbanceValues;

    const peaks = findLocalPeaks(demo.wavelengths, subAbs, 220, 750);
    expect(peaks.length).toBeGreaterThanOrEqual(2);
    expect(peaks.some((p) => Math.abs(p.wavelength - 272) <= 4)).toBe(true);
    expect(peaks.some((p) => Math.abs(p.wavelength - 336) <= 4)).toBe(true);

    const turbidQc = diagnoseSpectrum(
      demo.wavelengths,
      processSpectrum(demo.wavelengths, turbid.values, {
        blankValues: blank.values,
        baselineMode: 'none',
        baselineRefNm: 700,
        smoothWindow: 0,
        transform: 'absorbance',
        minNm: 220,
        maxNm: 750,
      }).absorbanceValues,
      220,
      750
    );
    expect(turbidQc.status).toBe('warn');
    expect(turbidQc.flags.some((f) => f.code === 'scatter_drift')).toBe(true);

    const satQc = diagnoseSpectrum(demo.wavelengths, sat.values, 220, 750);
    expect(satQc.status).toBe('bad');
    expect(satQc.flags.some((f) => f.code === 'saturated')).toBe(true);

    const pedestalQc = diagnoseSpectrum(demo.wavelengths, sat.values, 220, 750, { saturationLimitAu: 300 });
    expect(pedestalQc.flags.some((f) => f.code === 'saturated')).toBe(false);

    const disabledQc = diagnoseSpectrum(demo.wavelengths, sat.values, 220, 750, { saturationLimitAu: null });
    expect(disabledQc.flags.some((f) => f.code === 'saturated')).toBe(false);
  });

  it('warns above the linear range even when the instrument could read far higher', () => {
    // A NanoDrop pedestal is specified to 300 AU, but Beer's law gives out long before that. The
    // viewer used to call a 2 AU peak healthy because it was inside the hardware's range, while
    // the forecast tab was sizing dilutions to land under 0.7 - the same sample, judged twice.
    const wls = [220, 260, 300, 340, 700];
    const peakAt = (au: number) => [0.05, au, au * 0.6, 0.1, 0.0];

    const strong = diagnoseSpectrum(wls, peakAt(2.0), 220, 700, { saturationLimitAu: 300 });
    const overRange = strong.flags.find((f) => f.code === 'above_linear_window');
    expect(overRange).toBeDefined();
    expect(overRange!.severity).toBe('warn');
    expect(strong.flags.some((f) => f.code === 'saturated')).toBe(false);

    // Inside the window, nothing to say.
    const fine = diagnoseSpectrum(wls, peakAt(0.5), 220, 700, { saturationLimitAu: 300 });
    expect(fine.flags.some((f) => f.code === 'above_linear_window')).toBe(false);

    // Past the instrument's own ceiling it is saturated, and saying both would be noise.
    const pegged = diagnoseSpectrum(wls, peakAt(350), 220, 700, { saturationLimitAu: 300 });
    expect(pegged.flags.some((f) => f.code === 'saturated')).toBe(true);
    expect(pegged.flags.some((f) => f.code === 'above_linear_window')).toBe(false);
  });

  it('accurately deconvolves 2-component reaction mixtures with baseline offset & returns component curves', () => {
    const demo = buildSampleUvVisDataset();
    const blank = demo.spectra[0];
    const refSub = demo.spectra[1];
    const refProd = demo.spectra[2];
    const mix58 = demo.spectra.find((s) => s.name === 'Well_A3_58pct')!;

    const subVals = processSpectrum(demo.wavelengths, refSub.values, {
      blankValues: blank.values,
      baselineMode: 'none',
      baselineRefNm: 700,
      smoothWindow: 0,
      transform: 'absorbance',
      minNm: 220,
      maxNm: 750,
    }).absorbanceValues;
    const prodVals = processSpectrum(demo.wavelengths, refProd.values, {
      blankValues: blank.values,
      baselineMode: 'none',
      baselineRefNm: 700,
      smoothWindow: 0,
      transform: 'absorbance',
      minNm: 220,
      maxNm: 750,
    }).absorbanceValues;
    const mixVals = processSpectrum(demo.wavelengths, mix58.values, {
      blankValues: blank.values,
      baselineMode: 'none',
      baselineRefNm: 700,
      smoothWindow: 0,
      transform: 'absorbance',
      minNm: 220,
      maxNm: 750,
    }).absorbanceValues;

    const res = deconvolveMixture(
      demo.wavelengths,
      mixVals,
      [
        { id: refSub.id, name: refSub.name, values: subVals, refConcMm: 1.0 },
        { id: refProd.id, name: refProd.name, values: prodVals, refConcMm: 1.0 },
      ],
      { minNm: 240, maxNm: 600, includeBaseline: true, includeLinearDrift: true }
    );

    expect(res).not.toBeNull();
    expect(res!.r2).toBeGreaterThan(0.999);
    expect(res!.weights[0]).toBeCloseTo(0.42, 2);
    expect(res!.weights[1]).toBeCloseTo(0.58, 2);
    expect(res!.concentrationsMm[1]).toBeCloseTo(0.58, 2);
    expect(res!.componentCurves).toHaveLength(2);
    expect(res!.componentCurves[0].length).toBe(res!.wavelengths.length);

    // Clean CSV export respects baseline correction option
    const csv = buildCleanNanoDropCsv(demo, {
      skipRemove: true,
      blankId: blank.id,
      minNm: 250,
      maxNm: 500,
      baselineMode: 'ref_wl',
      baselineRefNm: 700,
      smoothWindow: 5,
    });
    expect(csv.split('\n')[0]).toContain('Well_A3_58pct');
  });

  it('computes per-sample, 2-step serial, and uniform plate dilution factors strictly inside 0.50–1.00 AU', () => {
    const plan = computeDilutionPlan(
      [
        { id: 's1', name: 'A1_Low', currentAu: 0.35, referenceWl: 280 },
        { id: 's2', name: 'A2_OK', currentAu: 0.78, referenceWl: 280 },
        { id: 's3', name: 'A3_High', currentAu: 3.1, referenceWl: 280 },
        { id: 's4', name: 'A4_VeryHigh', currentAu: 45.0, referenceWl: 280 },
      ],
      { targetMinAu: 0.5, targetMaxAu: 1.0, finalVolumeUl: 300, minPipetteUl: 10, snapToNice: true }
    );

    expect(plan.rows[0].status).toBe('too_dilute');
    expect(plan.rows[0].recommendedFactor).toBe(1);

    expect(plan.rows[1].status).toBe('in_range');
    expect(plan.rows[1].recommendedFactor).toBe(1);

    // 3.1 AU -> factor 4x gives 0.775 AU (strictly in 0.50–1.00 AU), 75 uL + 225 uL
    expect(plan.rows[2].status).toBe('dilute');
    expect(plan.rows[2].recommendedFactor).toBe(4);
    expect(plan.rows[2].predictedAu!).toBeGreaterThanOrEqual(0.5);
    expect(plan.rows[2].predictedAu!).toBeLessThanOrEqual(1.0);
    expect(plan.rows[2].sampleUl).toBeCloseTo(75, 1);
    expect(plan.rows[2].solventUl).toBeCloseTo(225, 1);

    // 45 AU -> needs ~60x (300/60 = 5 uL < 10 uL min transfer) -> 2-step serial dilution
    expect(plan.rows[3].status).toBe('serial_dilute');
    expect(plan.rows[3].serialSteps).not.toBeNull();
    expect(plan.rows[3].predictedAu!).toBeGreaterThanOrEqual(0.5);
    expect(plan.rows[3].predictedAu!).toBeLessThanOrEqual(1.0);
    const [s1, s2] = plan.rows[3].serialSteps!;
    expect(s1.sampleUl).toBeGreaterThanOrEqual(10);
    expect(s2.sampleUl).toBeGreaterThanOrEqual(10);

    // Uniform plate test where a single common factor covers 100% of samples strictly inside 0.50–1.00 AU
    const uniformPlan = computeDilutionPlan(
      [
        { id: 'u1', name: 'B1', currentAu: 2.2, referenceWl: 420 },
        { id: 'u2', name: 'B2', currentAu: 3.0, referenceWl: 420 },
        { id: 'u3', name: 'B3', currentAu: 3.8, referenceWl: 420 },
      ],
      { targetMinAu: 0.5, targetMaxAu: 1.0, finalVolumeUl: 300, minPipetteUl: 10, snapToNice: true }
    );
    expect(uniformPlan.uniform).not.toBeNull();
    expect(uniformPlan.uniform!.coversAll).toBe(true);
    expect(uniformPlan.uniform!.factor).toBe(4);
    expect(uniformPlan.uniform!.inRangeCount).toBe(3);
  });
});


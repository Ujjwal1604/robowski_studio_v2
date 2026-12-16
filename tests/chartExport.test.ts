import { describe, expect, it } from 'vitest';
import {
  buildInteractiveChartHtml,
  buildInteractiveChartTableText,
  sanitizeFileStem,
  wrapSvgHeaderLines,
  type InteractiveLineChartSpec,
  type InteractiveScatterChartSpec,
} from '../src/utils/chartExport';

describe('Universal Chart Copy & Export Utilities', () => {
  it('sanitizes filenames cleanly for cross-platform downloads', () => {
    expect(sanitizeFileStem('UV-Vis Spectrum · Well A5 (50%)')).toBe('UV-Vis_Spectrum_Well_A5_50');
    expect(sanitizeFileStem('   ')).toBe('chart');
  });

  it('wraps long chart titles with underscore filenames cleanly within narrow chart widths', () => {
    const longTitle =
      'Rf Parity: C0037_tlc_analysis_plate_1_2026-12-15 (1) (Set 1) vs C0037_tlc_analysis_plate_2_2026-12-15 (1) (Set 1)';
    const lines = wrapSvgHeaderLines(longTitle, 340, 9.5, true, 'Inter, sans-serif', 3);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.length).toBeLessThanOrEqual(3);
    // Ensure all content is preserved when within 3 lines and no line overflows
    expect(lines.join(' ')).toContain('C0037_tlc_analysis_plate_2_2026-12-15');
    for (const line of lines) {
      expect(line.length).toBeLessThan(68);
    }

    // Extremely long unbroken title truncates cleanly with ellipsis at maxLines
    const capped = wrapSvgHeaderLines(`${longTitle} ${longTitle} ${longTitle}`, 260, 9.5, true, 'Inter, sans-serif', 2);
    expect(capped.length).toBe(2);
    expect(capped[1].endsWith('…')).toBe(true);
  });

  it('builds aligned TSV and CSV tables for multi-series line curves and scatter plots', () => {
    const lineSpec: InteractiveLineChartSpec = {
      kind: 'line',
      title: 'UV-Vis Spectrum · Well A5',
      xLabel: 'Wavelength (nm)',
      yLabel: 'Absorbance (AU)',
      xDecimals: 0,
      yDecimals: 3,
      series: [
        {
          name: 'Mixture (50%)',
          color: '#2563eb',
          points: [
            { x: 250, y: 0.42 },
            { x: 300, y: 0.85 },
          ],
        },
        {
          name: 'Experimental',
          color: '#dc2626',
          points: [
            { x: 250, y: 0.41 },
            { x: 300, y: 0.82 },
          ],
        },
      ],
    };

    const tsv = buildInteractiveChartTableText(lineSpec, '\t');
    const lines = tsv.split('\n');
    expect(lines[0]).toBe('Wavelength (nm)\tMixture (50%)\tExperimental');
    expect(lines[1]).toBe('250\t0.420\t0.410');
    expect(lines[2]).toBe('300\t0.850\t0.820');

    const scatterSpec: InteractiveScatterChartSpec = {
      kind: 'scatter',
      title: 'Rf Parity',
      xLabel: 'Plate A Rf',
      yLabel: 'Plate B Rf',
      xDecimals: 3,
      yDecimals: 3,
      diagonal: true,
      tolBand: 0.03,
      points: [
        { x: 0.42, y: 0.43, label: 'C5', detail: 'ΔRf +0.010', color: '#0d9488' },
      ],
    };
    const csv = buildInteractiveChartTableText(scatterSpec, ',');
    expect(csv.split('\n')[0]).toBe('Plate A Rf,Plate B Rf,Label,Detail');
    expect(csv.split('\n')[1]).toContain('0.420,0.430,C5');
  });

  it('generates self-contained interactive HTML for both structured curves and fallback SVG viewers', () => {
    const htmlLine = buildInteractiveChartHtml({
      title: 'UV Spectrum <Test>',
      subtitle: 'Well A5',
      spec: {
        kind: 'line',
        title: 'UV Spectrum <Test>',
        xLabel: 'Wavelength (nm)',
        yLabel: 'Absorbance (AU)',
        series: [{ name: 'Mix', color: '#2563eb', points: [{ x: 250, y: 0.5 }, { x: 350, y: 0.9 }] }],
      },
    });
    expect(htmlLine).toContain('<!DOCTYPE html>');
    expect(htmlLine).toContain('UV Spectrum &lt;Test&gt;');
    expect(htmlLine).toContain('Reset Zoom');
    expect(htmlLine).toContain('Download CSV');
    expect(htmlLine).not.toContain('<Test></script>');

    const htmlFallback = buildInteractiveChartHtml({
      title: 'Virtual TLC Plate',
      fallbackSvgMarkup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg>',
    });
    expect(htmlFallback).toContain('Scroll to zoom');
    expect(htmlFallback).toContain('Download SVG');
  });
});

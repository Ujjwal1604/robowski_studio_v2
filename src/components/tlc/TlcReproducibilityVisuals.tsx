import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  GitCompare,
  SlidersHorizontal,
} from 'lucide-react';
import { ChartExportBar } from '../ui/ChartExportBar';
import type { InteractiveChartSpec } from '../../utils/chartExport';
import type {
  MatchedSpotPair,
  MultiPlateReproMatrixCell,
  PlateReproducibilityReport,
  ReproducibilityVerdict,
  WellReproducibilityCell,
} from '../../engine/tlcAnalysisPipeline';

const ROW_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

export type ReproGridLens = 'similarity' | 'rf-drift' | 'spot-diff' | 'area-diff';

function verdictPalette(verdict: ReproducibilityVerdict): {
  color: string;
  bg: string;
  border: string;
} {
  if (verdict === 'high') {
    return {
      color: 'var(--ok)',
      bg: 'rgba(22, 163, 74, 0.08)',
      border: 'rgba(22, 163, 74, 0.28)',
    };
  }
  if (verdict === 'systematic-drift') {
    return {
      color: '#0284c7',
      bg: 'rgba(2, 132, 199, 0.08)',
      border: 'rgba(2, 132, 199, 0.30)',
    };
  }
  if (verdict === 'moderate') {
    return {
      color: 'var(--warn)',
      bg: 'rgba(217, 119, 6, 0.08)',
      border: 'rgba(217, 119, 6, 0.30)',
    };
  }
  return {
    color: 'var(--bad)',
    bg: 'rgba(220, 38, 38, 0.08)',
    border: 'rgba(220, 38, 38, 0.28)',
  };
}

function fmtSigned(v: number | null, decimals = 3): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}`;
}

// ---------------------------------------------------------------------------
// 1. REPRODUCIBILITY VERDICT & QUANTITATIVE SCORECARD
// ---------------------------------------------------------------------------

interface ReproducibilityScorecardProps {
  report: PlateReproducibilityReport;
  onExportCsv: () => void;
}

export const ReproducibilityScorecard: React.FC<ReproducibilityScorecardProps> = ({
  report,
  onExportCsv,
}) => {
  const pal = verdictPalette(report.verdict);
  const driftGain = Math.round((report.driftCorrectedMeanSimPct - report.meanSimilarityPct) * 10) / 10;

  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Verdict Header */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 12,
          padding: '10px 12px',
          borderRadius: 6,
          background: pal.bg,
          border: `1px solid ${pal.border}`,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flex: '1 1 380px' }}>
          <div style={{ color: pal.color, marginTop: 2, flexShrink: 0 }}>
            {report.verdict === 'high' ? (
              <CheckCircle2 size={18} />
            ) : report.verdict === 'systematic-drift' ? (
              <SlidersHorizontal size={18} />
            ) : (
              <AlertTriangle size={18} />
            )}
          </div>
          <div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 }}>
              <span style={{ fontSize: 15, fontWeight: 700, color: pal.color }}>
                {report.verdictLabel}
              </span>
              <span style={{ fontSize: 12, color: 'var(--fg2)' }}>
                {report.labelA} <span style={{ color: 'var(--mut)' }}>vs.</span> {report.labelB}
              </span>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--fg)', marginTop: 3, lineHeight: 1.48 }}>
              {report.verdictExplanation}
            </div>
            {report.alignmentSummary ? (
              <div
                style={{ fontSize: 11.5, color: 'var(--mut)', marginTop: 3 }}
                title="Before the 'lined up' scores, Plate B's Rf values are shifted (and slightly stretched) per plate half, with a smooth side-to-side correction for an uneven solvent front. Spots on the origin or front are not moved."
              >
                Plate B lined up to Plate A: {report.alignmentSummary}
              </div>
            ) : null}
          </div>
        </div>

        <button
          type="button"
          className="btn sm"
          onClick={onExportCsv}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}
        >
          <Download size={13} />
          Export Repro CSV
        </button>
      </div>

      {/* 5-Column Unboxed Quantitative Metrics Strip */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
          gap: 12,
          paddingTop: 2,
        }}
      >
        {report.traceWellCount > 0 && report.meanTraceAlignedSimPct !== null ? (
          <div style={{ borderRight: '1px solid var(--line2)', paddingRight: 10 }}>
            <div
              style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}
              title="How well each lane's whole densitogram trace matches between the plates (shape correlation, origin/front count less). Needs no spot picking, so it decides the well status when both exports carry traces."
            >
              Lane Trace Match
            </div>
            <div className="mono" style={{ fontSize: 21, fontWeight: 700, color: pal.color, marginTop: 2 }}>
              {report.meanTraceAlignedSimPct.toFixed(1)}%
            </div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--mut)', marginTop: 2 }}>
              lined up · {report.meanTraceSimPct?.toFixed(1) ?? '—'}% as photographed · {report.traceWellCount} wells
            </div>
          </div>
        ) : null}

        <div style={{ borderRight: '1px solid var(--line2)', paddingRight: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
            {report.traceWellCount > 0 ? 'Spot-List Similarity' : 'Mean Well Similarity'}
          </div>
          <div className="mono" style={{ fontSize: 21, fontWeight: 700, color: pal.color, marginTop: 2 }}>
            {report.meanSimilarityPct.toFixed(1)}%
          </div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--mut)', marginTop: 2 }}>
            Median {report.medianSimilarityPct.toFixed(1)}% · Lined up {report.driftCorrectedMeanSimPct.toFixed(1)}%
            {driftGain >= 3 ? (
              <span style={{ color: '#0284c7', fontWeight: 600 }}> (+{driftGain.toFixed(1)}%)</span>
            ) : null}
          </div>
        </div>

        <div style={{ borderRight: '1px solid var(--line2)', paddingRight: 10 }}>
          <div
            style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}
            title="Share of spots that have a partner on the other plate within the Rf tolerance. Faint spots and spots near the origin or solvent front count less."
          >
            Spot Match (±{report.rfTolerance.toFixed(2)} Rf, weighted)
          </div>
          <div className="mono" style={{ fontSize: 21, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            {report.spotF1Pct.toFixed(1)}%
          </div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--mut)', marginTop: 2 }}>
            {report.strictMatchedCount} matched · {report.totalSpotsA}A / {report.totalSpotsB}B · Lined up {report.driftCorrectedSpotF1Pct.toFixed(0)}%
          </div>
        </div>

        <div style={{ borderRight: '1px solid var(--line2)', paddingRight: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
            Rf RMSD &amp; Systematic Bias
          </div>
          <div className="mono" style={{ fontSize: 21, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            {report.rfRmsd !== null ? report.rfRmsd.toFixed(3) : '—'}
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--mut)', marginLeft: 6 }}>
              bias {fmtSigned(report.rfBias, 3)}
            </span>
          </div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--mut)', marginTop: 2 }}>
            r = {report.rfPearsonR !== null ? report.rfPearsonR.toFixed(3) : '—'} · MAD {report.rfMad !== null ? report.rfMad.toFixed(3) : '—'}
          </div>
        </div>

        <div style={{ borderRight: '1px solid var(--line2)', paddingRight: 10 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
            Exact Spot-Count &amp; Area
          </div>
          <div className="mono" style={{ fontSize: 21, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            {report.exactCountAgreementPct.toFixed(0)}%
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--mut)', marginLeft: 6 }}>
              exact count
            </span>
          </div>
          <div className="mono" style={{ fontSize: 11, color: 'var(--mut)', marginTop: 2 }}>
            Area MAE {report.areaMaePct !== null ? `±${report.areaMaePct.toFixed(1)}%` : '—'} · r ={' '}
            {report.areaPearsonR !== null ? report.areaPearsonR.toFixed(2) : '—'}
          </div>
        </div>

        <div>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--mut)' }}>
            Well Agreement ({report.sharedWellCount} shared)
          </div>
          <div className="mono" style={{ fontSize: 21, fontWeight: 700, color: 'var(--fg)', marginTop: 2 }}>
            <span style={{ color: 'var(--ok)' }}>{report.reproducibleWellCount}</span>
            <span style={{ fontSize: 13, color: 'var(--mut)', margin: '0 4px' }}>·</span>
            <span style={{ color: '#0284c7' }}>{report.driftedWellCount}</span>
            <span style={{ fontSize: 13, color: 'var(--mut)', margin: '0 4px' }}>·</span>
            <span style={{ color: report.divergentWellCount > 0 ? 'var(--bad)' : 'var(--mut)' }}>
              {report.divergentWellCount}
            </span>
          </div>
          <div style={{ fontSize: 11, color: 'var(--mut)', marginTop: 2 }}>
            Reproducible · Matches after line-up · Divergent
          </div>
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 2. MULTI-PLATE N×N REPRODUCIBILITY MATRIX
// ---------------------------------------------------------------------------

interface MultiPlateReproMatrixProps {
  matrix: MultiPlateReproMatrixCell[][];
  activeIdA: string;
  activeIdB: string;
  onSelectPair: (datasetIdA: string, datasetIdB: string) => void;
}

export const MultiPlateReproMatrix: React.FC<MultiPlateReproMatrixProps> = ({
  matrix,
  activeIdA,
  activeIdB,
  onSelectPair,
}) => {
  if (matrix.length < 2) return null;

  const cellStyleForSim = (cell: MultiPlateReproMatrixCell): { bg: string; fg: string } => {
    if (cell.rowIndex === cell.colIndex) {
      return { bg: 'var(--soft)', fg: 'var(--mut)' };
    }
    if (cell.verdict === 'high') {
      return { bg: 'rgba(22, 163, 74, 0.13)', fg: 'var(--ok)' };
    }
    if (cell.verdict === 'systematic-drift') {
      return { bg: 'rgba(2, 132, 199, 0.13)', fg: '#0284c7' };
    }
    if (cell.verdict === 'moderate') {
      return { bg: 'rgba(217, 119, 6, 0.14)', fg: 'var(--warn)' };
    }
    return { bg: 'rgba(220, 38, 38, 0.13)', fg: 'var(--bad)' };
  };

  return (
    <div className="card" style={{ padding: 14 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
            Plate-to-Plate Reproducibility Matrix ({matrix.length} × {matrix.length})
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
            Click any off-diagonal cell to inspect that plate pair across the 54-well matrix, Rf parity, and lane comparator
          </div>
        </div>
        <div className="mono" style={{ fontSize: 11, color: 'var(--mut)' }}>
          Match % after lining the plates up (lane traces when the exports have them)
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table
          style={{
            width: '100%',
            borderCollapse: 'separate',
            borderSpacing: 4,
            fontSize: 12,
          }}
        >
          <thead>
            <tr>
              <th
                style={{
                  textAlign: 'left',
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--mut)',
                  padding: '4px 8px',
                  minWidth: 165,
                }}
              >
                Plate A (Row) \ Plate B (Col)
              </th>
              {matrix[0].map((colCell) => (
                <th
                  key={colCell.datasetIdB}
                  style={{
                    textAlign: 'center',
                    fontSize: 11.5,
                    fontWeight: 600,
                    color: 'var(--fg)',
                    padding: '4px 8px',
                    minWidth: 130,
                  }}
                >
                  {colCell.labelB}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.map((row) => (
              <tr key={row[0].datasetIdA}>
                <td
                  style={{
                    fontWeight: 600,
                    color: 'var(--fg)',
                    padding: '6px 8px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {row[0].labelA}
                </td>
                {row.map((cell) => {
                  const isSelf = cell.rowIndex === cell.colIndex;
                  const isSelected =
                    !isSelf &&
                    ((cell.datasetIdA === activeIdA && cell.datasetIdB === activeIdB) ||
                      (cell.datasetIdA === activeIdB && cell.datasetIdB === activeIdA));
                  const st = cellStyleForSim(cell);
                  return (
                    <td key={`${cell.rowIndex}_${cell.colIndex}`} style={{ padding: 0 }}>
                      <button
                        type="button"
                        disabled={isSelf}
                        onClick={() => !isSelf && onSelectPair(cell.datasetIdA, cell.datasetIdB)}
                        style={{
                          width: '100%',
                          padding: '7px 8px',
                          borderRadius: 6,
                          border: isSelected ? '2px solid var(--acc)' : '1px solid var(--line)',
                          background: st.bg,
                          color: st.fg,
                          cursor: isSelf ? 'default' : 'pointer',
                          textAlign: 'center',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 2,
                        }}
                      >
                        {isSelf ? (
                          <>
                            <span className="mono" style={{ fontSize: 12.5, fontWeight: 700 }}>
                              100%
                            </span>
                            <span style={{ fontSize: 10.5, color: 'var(--mut)' }}>Self</span>
                          </>
                        ) : (
                          <>
                            <span className="mono" style={{ fontSize: 14, fontWeight: 700 }}>
                              {cell.matchPct.toFixed(1)}%
                            </span>
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--fg2)' }}>
                              {cell.matchBasis === 'traces' ? 'lane traces' : 'spot lists'}, lined up
                            </span>
                            <span style={{ fontSize: 10, fontWeight: 600, color: st.fg }}>
                              {cell.verdictLabel}
                            </span>
                          </>
                        )}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 3. 54-WELL (6×9) REPRODUCIBILITY & DIFFERENCE MATRIX WITH MARGINALS
// ---------------------------------------------------------------------------

interface WellReproducibilityMatrixGridProps {
  report: PlateReproducibilityReport;
  lens: ReproGridLens;
  onLensChange: (lens: ReproGridLens) => void;
  selectedContainerId: number;
  pinnedKeys: Set<string>;
  onSelectWell: (cid: number) => void;
  onInspectWellPair: (cid: number) => void;
}

export const WellReproducibilityMatrixGrid: React.FC<WellReproducibilityMatrixGridProps> = ({
  report,
  lens,
  onLensChange,
  selectedContainerId,
  pinnedKeys,
  onSelectWell,
  onInspectWellPair,
}) => {
  const [hoveredCid, setHoveredCid] = useState<number | null>(null);

  const cellVisual = (cell: WellReproducibilityCell | undefined): {
    bg: string;
    fg: string;
    primary: string;
    sub: string;
  } => {
    if (!cell || cell.status === 'missing') {
      return { bg: 'var(--soft)', fg: 'var(--mut)', primary: '—', sub: 'miss' };
    }

    if (lens === 'similarity') {
      // Headline match: lined-up lane traces when the exports have them, else lined-up spot lists.
      const s = cell.matchPct;
      let bg = 'rgba(220, 38, 38, 0.22)';
      let fg = '#b91c1c';
      if (s >= 90) {
        bg = 'rgba(22, 163, 74, 0.16)';
        fg = '#15803d';
      } else if (s >= 80) {
        bg = 'rgba(13, 148, 136, 0.16)';
        fg = '#0f766e';
      } else if (s >= 68) {
        bg = 'rgba(217, 119, 6, 0.18)';
        fg = '#b45309';
      }
      const sub =
        cell.status === 'reproducible' ? 'same' : cell.status === 'drifted' ? 'lined up' : 'differs';
      return { bg, fg, primary: `${Math.round(s)}%`, sub };
    }

    if (lens === 'rf-drift') {
      const d = cell.meanSignedDeltaRf;
      if (d === null) {
        return { bg: 'var(--soft)', fg: 'var(--mut)', primary: '—', sub: '0 pr' };
      }
      const mag = Math.min(1, Math.abs(d) / Math.max(0.05, report.rfTolerance * 1.8));
      const bg =
        Math.abs(d) <= 0.008
          ? 'rgba(22, 163, 74, 0.10)'
          : d > 0
            ? `rgba(217, 119, 6, ${(0.1 + mag * 0.34).toFixed(2)})`
            : `rgba(37, 99, 235, ${(0.1 + mag * 0.34).toFixed(2)})`;
      const fg =
        Math.abs(d) <= 0.008 ? '#15803d' : d > 0 ? '#9a3412' : '#1d4ed8';
      return {
        bg,
        fg,
        primary: fmtSigned(d, 2),
        sub: cell.maxAbsDeltaRf !== null ? `max ${cell.maxAbsDeltaRf.toFixed(2)}` : '',
      };
    }

    if (lens === 'spot-diff') {
      const diff = cell.spotCountDiff;
      if (diff === 0 && cell.unmatchedA === 0 && cell.unmatchedB === 0) {
        return {
          bg: 'rgba(22, 163, 74, 0.14)',
          fg: '#15803d',
          primary: '=',
          sub: `${cell.spotCountA} sp`,
        };
      }
      if (diff === 0) {
        return {
          bg: 'rgba(217, 119, 6, 0.18)',
          fg: '#b45309',
          primary: '≠Rf',
          sub: `${cell.spotCountA} sp`,
        };
      }
      return {
        bg: diff > 0 ? 'rgba(2, 132, 199, 0.18)' : 'rgba(220, 38, 38, 0.20)',
        fg: diff > 0 ? '#0369a1' : '#b91c1c',
        primary: diff > 0 ? `+${diff}` : `${diff}`,
        sub: `${cell.spotCountA}→${cell.spotCountB}`,
      };
    }

    // area-diff
    const da = cell.maxAbsDeltaArea;
    if (da === null) {
      return { bg: 'var(--soft)', fg: 'var(--mut)', primary: '—', sub: '0 pr' };
    }
    const mag = Math.min(1, da / 35);
    const bg =
      da <= 8
        ? 'rgba(22, 163, 74, 0.13)'
        : da <= 18
          ? `rgba(217, 119, 6, ${(0.12 + mag * 0.22).toFixed(2)})`
          : `rgba(220, 38, 38, ${(0.14 + mag * 0.26).toFixed(2)})`;
    const fg = da <= 8 ? '#15803d' : da <= 18 ? '#b45309' : '#b91c1c';
    return {
      bg,
      fg,
      primary: `±${Math.round(da)}%`,
      sub: `${cell.spotCountA}→${cell.spotCountB}`,
    };
  };

  const activeHoverCell =
    hoveredCid !== null ? report.byContainerId[hoveredCid] : report.byContainerId[selectedContainerId];

  return (
    <div className="card" style={{ padding: 14 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
            54-Well Reproducibility &amp; Difference Matrix
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
            Click a well to compare A vs. B lanes · Right &amp; bottom edges show Row/Column averages for edge/tilt detection
          </div>
        </div>

        <div className="seg sm">
          {(
            [
              ['similarity', report.matchBasis === 'traces' ? 'Trace Match %' : 'Match %'],
              ['rf-drift', 'Rf Drift (ΔRf)'],
              ['spot-diff', 'Spot Count'],
              ['area-diff', 'Area Diff'],
            ] as Array<[ReproGridLens, string]>
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={lens === m ? 'on' : ''}
              onClick={() => onLensChange(m)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '22px repeat(9, minmax(46px, 1fr)) 54px',
            gap: 4,
            alignItems: 'center',
            minWidth: 510,
          }}
        >
          {/* Column Header Row */}
          <div />
          {Array.from({ length: 9 }, (_, c) => (
            <div
              key={`col_${c}`}
              className="mono"
              style={{ textAlign: 'center', fontSize: 10.5, fontWeight: 600, color: 'var(--mut)' }}
            >
              {c + 1}
            </div>
          ))}
          <div
            className="mono"
            style={{ textAlign: 'center', fontSize: 10, fontWeight: 700, color: 'var(--fg2)' }}
          >
            Row μ
          </div>

          {/* 6 Plate Rows + Right Marginal */}
          {ROW_LETTERS.map((rowLetter, r) => {
            const rowAvg =
              lens === 'rf-drift' ? report.rowMeanDeltaRf[r] : report.rowMeanMatchPct[r];
            return (
              <React.Fragment key={rowLetter}>
                <div
                  className="mono"
                  style={{ fontSize: 11, fontWeight: 700, color: 'var(--mut)', textAlign: 'center' }}
                >
                  {rowLetter}
                </div>

                {Array.from({ length: 9 }, (_, c) => {
                  const cid = r * 9 + c;
                  const cell = report.byContainerId[cid];
                  const vis = cellVisual(cell);
                  const isSel = cid === selectedContainerId;
                  const isPinned =
                    pinnedKeys.has(`${report.datasetIdA}:${cid}`) ||
                    pinnedKeys.has(`${report.datasetIdB}:${cid}`);

                  return (
                    <button
                      key={cid}
                      type="button"
                      onClick={() => onSelectWell(cid)}
                      onDoubleClick={() => onInspectWellPair(cid)}
                      onMouseEnter={() => setHoveredCid(cid)}
                      onMouseLeave={() => setHoveredCid(null)}
                      title={`${rowLetter}${c + 1}: ${cell?.statusLabel || 'Missing'}${
                        cell?.traceAlignedSimPct != null ? ` · Trace ${cell.traceAlignedSimPct}%` : ''
                      } · Sim ${cell?.similarityPct ?? 0}% · Spots ${cell?.spotCountA ?? 0}→${cell?.spotCountB ?? 0}`}
                      style={{
                        height: 44,
                        padding: '2px 3px',
                        borderRadius: 5,
                        border: isSel
                          ? '2px solid var(--acc)'
                          : isPinned
                            ? '1.5px dashed var(--acc)'
                            : '1px solid var(--line)',
                        background: vis.bg,
                        color: vis.fg,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        lineHeight: 1.15,
                      }}
                    >
                      <span className="mono" style={{ fontSize: 11.5, fontWeight: 700 }}>
                        {vis.primary}
                      </span>
                      <span
                        className="mono"
                        style={{
                          fontSize: 9.5,
                          color: 'var(--fg2)',
                          opacity: 0.88,
                        }}
                      >
                        {vis.sub}
                      </span>
                    </button>
                  );
                })}

                {/* Row Marginal Average */}
                <div
                  className="mono"
                  style={{
                    height: 44,
                    borderRadius: 5,
                    border: '1px solid var(--line2)',
                    background: 'var(--soft)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 10.5,
                    fontWeight: 700,
                    color:
                      rowAvg === null
                        ? 'var(--mut)'
                        : lens === 'rf-drift'
                          ? Math.abs(rowAvg) > 0.02
                            ? 'var(--warn)'
                            : 'var(--fg2)'
                          : rowAvg < 68
                            ? 'var(--bad)'
                            : rowAvg < 80
                              ? 'var(--warn)'
                              : 'var(--ok)',
                  }}
                >
                  {rowAvg === null
                    ? '—'
                    : lens === 'rf-drift'
                      ? fmtSigned(rowAvg, 2)
                      : `${Math.round(rowAvg)}%`}
                </div>
              </React.Fragment>
            );
          })}

          {/* Bottom Column Marginal Row */}
          <div
            className="mono"
            style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--fg2)', textAlign: 'center' }}
          >
            Col μ
          </div>
          {Array.from({ length: 9 }, (_, c) => {
            const colAvg =
              lens === 'rf-drift' ? report.columnMeanDeltaRf[c] : report.colMeanMatchPct[c];
            return (
              <div
                key={`cm_${c}`}
                className="mono"
                style={{
                  height: 28,
                  borderRadius: 5,
                  border: '1px solid var(--line2)',
                  background: 'var(--soft)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 10.5,
                  fontWeight: 700,
                  color:
                    colAvg === null
                      ? 'var(--mut)'
                      : lens === 'rf-drift'
                        ? Math.abs(colAvg) > 0.02
                          ? colAvg > 0
                            ? '#b45309'
                            : '#1d4ed8'
                          : 'var(--fg2)'
                        : colAvg < 68
                          ? 'var(--bad)'
                          : colAvg < 80
                            ? 'var(--warn)'
                            : 'var(--ok)',
                }}
              >
                {colAvg === null
                  ? '—'
                  : lens === 'rf-drift'
                    ? fmtSigned(colAvg, 2)
                    : `${Math.round(colAvg)}%`}
              </div>
            );
          })}
          <div
            className="mono"
            style={{
              height: 28,
              borderRadius: 5,
              border: '1px solid var(--line)',
              background: 'var(--panel)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 10.5,
              fontWeight: 700,
              color: 'var(--fg)',
            }}
          >
            {lens === 'rf-drift'
              ? fmtSigned(report.rfBias, 2)
              : `${Math.round(report.matchPct)}%`}
          </div>
        </div>
      </div>

      {/* Live Well Telemetry Footer */}
      {activeHoverCell && (
        <div
          className="mono"
          style={{
            marginTop: 10,
            paddingTop: 8,
            borderTop: '1px solid var(--line2)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            fontSize: 11.5,
            color: 'var(--fg2)',
          }}
        >
          <span>
            <strong style={{ color: 'var(--fg)' }}>{activeHoverCell.well}</strong> ·{' '}
            {activeHoverCell.statusLabel}
            {activeHoverCell.traceAlignedSimPct != null
              ? ` · Trace ${activeHoverCell.traceAlignedSimPct.toFixed(1)}% (as photographed ${(activeHoverCell.traceSimilarityPct ?? 0).toFixed(1)}%)`
              : ''}{' '}
            · Sim {activeHoverCell.similarityPct.toFixed(1)}% (lined up{' '}
            {activeHoverCell.driftCorrectedSimPct.toFixed(1)}%) · Spots {activeHoverCell.spotCountA}→
            {activeHoverCell.spotCountB} · ΔRf {fmtSigned(activeHoverCell.meanSignedDeltaRf, 3)}
          </span>
          {(activeHoverCell.onlyInARfs.length > 0 || activeHoverCell.onlyInBRfs.length > 0) && (
            <span style={{ color: 'var(--warn)' }}>
              {activeHoverCell.onlyInARfs.length > 0
                ? `Only A: ${activeHoverCell.onlyInARfs.map((r) => r.toFixed(2)).join(', ')}`
                : ''}
              {activeHoverCell.onlyInARfs.length > 0 && activeHoverCell.onlyInBRfs.length > 0
                ? ' · '
                : ''}
              {activeHoverCell.onlyInBRfs.length > 0
                ? `Only B: ${activeHoverCell.onlyInBRfs.map((r) => r.toFixed(2)).join(', ')}`
                : ''}
            </span>
          )}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// 4. Rf PARITY PLOT & BLAND-ALTMAN DRIFT / TILT DIAGNOSTIC PLOTS
// ---------------------------------------------------------------------------

interface RfParityAndDriftPlotsProps {
  report: PlateReproducibilityReport;
  selectedContainerId: number;
  onSelectWell: (cid: number) => void;
}

export const RfParityAndDriftPlots: React.FC<RfParityAndDriftPlotsProps> = ({
  report,
  selectedContainerId,
  onSelectWell,
}) => {
  const [driftXAxis, setDriftXAxis] = useState<'column' | 'meanRf'>('column');
  const [hoveredPair, setHoveredPair] = useState<MatchedSpotPair | null>(null);
  const paritySvgRef = useRef<SVGSVGElement | null>(null);
  const driftSvgRef = useRef<SVGSVGElement | null>(null);

  // Plate B "as photographed" or after lining it up with Plate A (default when a line-up was fitted).
  const hasLineUp = report.alignment.some((a) => a.applied);
  const [view, setView] = useState<'linedUp' | 'photo'>(hasLineUp ? 'linedUp' : 'photo');
  const linedUp = view === 'linedUp' && hasLineUp;
  const pairs = useMemo(
    () =>
      linedUp
        ? report.matchedPairs.map((p) => ({
            ...p,
            rfB: p.rfBLinedUp,
            deltaRf: p.deltaRfLinedUp,
            meanRf: (p.rfA + p.rfBLinedUp) / 2,
            withinTol: Math.abs(p.deltaRfLinedUp) <= report.rfTolerance + 1e-9,
          }))
        : report.matchedPairs,
    [linedUp, report]
  );
  const rv = linedUp
    ? {
        rfBias: report.rfBiasLinedUp,
        rfSd: report.rfSdLinedUp,
        rfRmsd: report.rfRmsdLinedUp,
        rfPearsonR: report.rfPearsonRLinedUp,
        rfSlope: report.rfSlopeLinedUp,
        rfIntercept: report.rfInterceptLinedUp,
        columnMeanDeltaRf: report.columnMeanDeltaRfLinedUp,
      }
    : report;
  const viewToggle = hasLineUp ? (
    <div className="seg sm" title="Lined up: Plate B shifted to Plate A as described in the line-up line above. As photographed: raw Rf values.">
      <button type="button" className={linedUp ? 'on' : ''} onClick={() => setView('linedUp')}>
        Lined up
      </button>
      <button type="button" className={!linedUp ? 'on' : ''} onClick={() => setView('photo')}>
        As photographed
      </button>
    </div>
  ) : null;

  // Compute Bland-Altman Y range symmetrically around 0
  const maxAbsDrift = useMemo(() => {
    let m = Math.max(report.rfTolerance * 1.6, 0.06);
    for (const p of pairs) {
      if (Math.abs(p.deltaRf) > m) m = Math.abs(p.deltaRf);
    }
    if (rv.rfBias !== null && rv.rfSd !== null) {
      m = Math.max(m, Math.abs(rv.rfBias) + 2.1 * rv.rfSd);
    }
    return Math.min(0.25, Math.ceil(m * 100) / 100 + 0.01);
  }, [pairs, report.rfTolerance, rv.rfBias, rv.rfSd]);

  // SVG dimensions
  const pw = 420;
  const ph = 270;
  const padL = 44;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const plotW = pw - padL - padR;
  const plotH = ph - padT - padB;

  const pxRf = (rf: number) => padL + Math.max(0, Math.min(1, rf)) * plotW;
  const pyRf = (rf: number) => padT + (1 - Math.max(0, Math.min(1, rf))) * plotH;

  const pyDelta = (d: number) =>
    padT + ((maxAbsDrift - Math.max(-maxAbsDrift, Math.min(maxAbsDrift, d))) / (2 * maxAbsDrift)) * plotH;

  const pxCol = (colIdx: number) => padL + ((Math.max(0, Math.min(8, colIdx)) + 0.5) / 9) * plotW;

  // Tolerance band polygon for Parity Plot (y = x ± tol clipped to [0,1])
  const tol = report.rfTolerance;
  const tolBandPoints = [
    `${pxRf(0)},${pyRf(Math.min(1, tol))}`,
    `${pxRf(Math.max(0, 1 - tol))},${pyRf(1)}`,
    `${pxRf(1)},${pyRf(1)}`,
    `${pxRf(1)},${pyRf(Math.max(0, 1 - tol))}`,
    `${pxRf(Math.min(1, tol))},${pyRf(0)}`,
    `${pxRf(0)},${pyRf(0)}`,
  ].join(' ');

  // Column mean ΔRf polyline points
  const colMeanPoints = rv.columnMeanDeltaRf
    .map((v, c) => (v !== null ? `${pxCol(c).toFixed(1)},${pyDelta(v).toFixed(1)}` : null))
    .filter((s): s is string => s !== null)
    .join(' ');

  const bias = rv.rfBias ?? 0;
  const sd = rv.rfSd ?? 0;
  const loaHi = bias + 1.96 * sd;
  const loaLo = bias - 1.96 * sd;

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
        gap: 14,
      }}
    >
      {/* LEFT: Rf PARITY PLOT */}
      <div className="card" style={{ padding: 14 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: 6,
            marginBottom: 8,
          }}
        >
          <div>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
              Rf Parity Plot (Plate A vs. Plate B{linedUp ? ', lined up' : ''})
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
              Points inside the shaded ±{tol.toFixed(2)} corridor reproduce Rf within tolerance
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {viewToggle}
            <div className="mono" style={{ fontSize: 11, color: 'var(--fg2)' }}>
              r = {rv.rfPearsonR !== null ? rv.rfPearsonR.toFixed(3) : '—'} · n = {pairs.length}
            </div>
            <ChartExportBar
              svgRef={paritySvgRef}
              compact
              filename={`Rf_Parity_${report.labelA}_vs_${report.labelB}`}
              title={`Rf Parity: ${report.labelA} vs ${report.labelB}${linedUp ? " (lined up)" : ""}`}
              subtitle={`r = ${rv.rfPearsonR !== null ? rv.rfPearsonR.toFixed(3) : '—'} · RMSD = ${rv.rfRmsd !== null ? rv.rfRmsd.toFixed(3) : '—'} · ±${tol.toFixed(2)} tol`}
              interactiveSpec={(): InteractiveChartSpec => ({
                kind: 'scatter',
                title: `Rf Parity: ${report.labelA} vs ${report.labelB}`,
                subtitle: `r = ${rv.rfPearsonR !== null ? rv.rfPearsonR.toFixed(3) : '—'} · RMSD = ${rv.rfRmsd !== null ? rv.rfRmsd.toFixed(3) : '—'} · n = ${pairs.length}`,
                xLabel: `Plate A Rf (${report.labelA})`,
                yLabel: `Plate B Rf (${report.labelB})`,
                xMin: 0,
                xMax: 1,
                yMin: 0,
                yMax: 1,
                xDecimals: 3,
                yDecimals: 3,
                diagonal: true,
                tolBand: tol,
                trendLine:
                  rv.rfSlope !== null && rv.rfIntercept !== null
                    ? [
                        { x: 0, y: Math.max(0, Math.min(1, rv.rfIntercept)) },
                        { x: 1, y: Math.max(0, Math.min(1, rv.rfSlope + rv.rfIntercept)) },
                      ]
                    : undefined,
                points: pairs.map((p) => ({
                  x: p.rfA,
                  y: p.rfB,
                  label: p.well,
                  detail: `ΔRf ${fmtSigned(p.deltaRf, 3)} · Area ${p.areaA.toFixed(0)}%→${p.areaB.toFixed(0)}%`,
                  color: p.withinTol ? '#0d9488' : '#dc2626',
                })),
              })}
            />
          </div>
        </div>

        <svg ref={paritySvgRef} viewBox={`0 0 ${pw} ${ph}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
          {/* Grid lines */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <g key={`pg_${t}`}>
              <line
                x1={pxRf(t)}
                y1={padT}
                x2={pxRf(t)}
                y2={padT + plotH}
                stroke="var(--line2)"
                strokeWidth={1}
              />
              <line
                x1={padL}
                y1={pyRf(t)}
                x2={padL + plotW}
                y2={pyRf(t)}
                stroke="var(--line2)"
                strokeWidth={1}
              />
              <text
                x={pxRf(t)}
                y={padT + plotH + 14}
                textAnchor="middle"
                fontSize={10}
                fill="var(--mut)"
                className="mono"
              >
                {t.toFixed(2)}
              </text>
              <text
                x={padL - 7}
                y={pyRf(t) + 3}
                textAnchor="end"
                fontSize={10}
                fill="var(--mut)"
                className="mono"
              >
                {t.toFixed(2)}
              </text>
            </g>
          ))}

          {/* Shaded ±tol corridor */}
          <polygon points={tolBandPoints} fill="rgba(22, 163, 74, 0.08)" />

          {/* Identity y = x */}
          <line
            x1={pxRf(0)}
            y1={pyRf(0)}
            x2={pxRf(1)}
            y2={pyRf(1)}
            stroke="var(--mut)"
            strokeWidth={1.2}
            strokeDasharray="4 3"
          />

          {/* Linear Regression Fit */}
          {rv.rfSlope !== null && rv.rfIntercept !== null && (
            <line
              x1={pxRf(0)}
              y1={pyRf(Math.max(0, Math.min(1, rv.rfIntercept)))}
              x2={pxRf(1)}
              y2={pyRf(Math.max(0, Math.min(1, rv.rfSlope + rv.rfIntercept)))}
              stroke="var(--acc)"
              strokeWidth={1.4}
              opacity={0.75}
            />
          )}

          {/* Matched Spot Dots */}
          {pairs.map((p, idx) => {
            const isSel = p.containerId === selectedContainerId;
            const fill = p.withinTol ? '#0d9488' : '#dc2626';
            return (
              <circle
                key={`par_${p.containerId}_${idx}`}
                cx={pxRf(p.rfA)}
                cy={pyRf(p.rfB)}
                r={isSel ? 5.2 : 3.4}
                fill={fill}
                fillOpacity={isSel ? 1 : 0.78}
                stroke={isSel ? 'var(--fg)' : '#ffffff'}
                strokeWidth={isSel ? 1.6 : 0.7}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectWell(p.containerId)}
                onMouseEnter={() => setHoveredPair(p)}
                onMouseLeave={() => setHoveredPair(null)}
              />
            );
          })}

          {/* Axis Labels */}
          <text
            x={padL + plotW / 2}
            y={ph - 4}
            textAnchor="middle"
            fontSize={10.5}
            fill="var(--fg2)"
          >
            Plate A Rf
          </text>
          <text
            x={12}
            y={padT + plotH / 2}
            textAnchor="middle"
            fontSize={10.5}
            fill="var(--fg2)"
            transform={`rotate(-90 12 ${padT + plotH / 2})`}
          >
            {linedUp ? 'Plate B Rf (lined up)' : 'Plate B Rf'}
          </text>
        </svg>

        <div
          className="mono"
          style={{
            marginTop: 6,
            fontSize: 11,
            color: 'var(--mut)',
            display: 'flex',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          <span>
            {rv.rfSlope !== null && rv.rfIntercept !== null
              ? `Fit: y = ${rv.rfSlope.toFixed(2)}x ${rv.rfIntercept >= 0 ? '+' : '−'} ${Math.abs(
                  rv.rfIntercept
                ).toFixed(3)}`
              : 'Insufficient paired spots for regression'}
          </span>
          {hoveredPair ? (
            <span style={{ color: 'var(--fg)', fontWeight: 600 }}>
              {hoveredPair.well}: {hoveredPair.rfA.toFixed(2)} → {hoveredPair.rfB.toFixed(2)} (
              {fmtSigned(hoveredPair.deltaRf, 3)})
            </span>
          ) : (
            <span>Click any point to inspect well</span>
          )}
        </div>
      </div>

      {/* RIGHT: BLAND-ALTMAN DRIFT & PLATE TILT PLOT */}
      <div className="card" style={{ padding: 14 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            marginBottom: 8,
          }}
        >
          <div>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
              Bland–Altman Rf Drift &amp; Front Tilt
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
              {driftXAxis === 'column'
                ? 'Column curve reveals left-to-right chamber tilt or edge smiling'
                : 'Checks whether polar (low Rf) or non-polar (high Rf) spots drift more'}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <div className="seg sm">
              <button
                type="button"
                className={driftXAxis === 'column' ? 'on' : ''}
                onClick={() => setDriftXAxis('column')}
              >
                By Col (1–9)
              </button>
              <button
                type="button"
                className={driftXAxis === 'meanRf' ? 'on' : ''}
                onClick={() => setDriftXAxis('meanRf')}
              >
                By Mean Rf
              </button>
            </div>
            <ChartExportBar
              svgRef={driftSvgRef}
              compact
              filename={`Bland_Altman_Drift_${report.labelA}_vs_${report.labelB}`}
              title={`Bland–Altman Rf Drift (${driftXAxis === "column" ? "By Column" : "By Mean Rf"}${linedUp ? ", lined up" : ""})`}
              subtitle={`${report.labelA} vs ${report.labelB} · Bias ${fmtSigned(rv.rfBias, 3)} · 95% LoA [${fmtSigned(loaLo, 3)}, ${fmtSigned(loaHi, 3)}]`}
              interactiveSpec={(): InteractiveChartSpec => ({
                kind: 'scatter',
                title: `Bland–Altman Rf Drift: ${report.labelA} vs ${report.labelB}`,
                subtitle: `Bias ${fmtSigned(rv.rfBias, 3)} · ±1.96 SD [${fmtSigned(loaLo, 3)}, ${fmtSigned(loaHi, 3)}]`,
                xLabel: driftXAxis === 'column' ? 'Plate Column (1–9)' : 'Mean Rf = (Rf A + Rf B) / 2',
                yLabel: 'ΔRf (Plate B − Plate A)',
                xMin: driftXAxis === 'column' ? 0.5 : 0,
                xMax: driftXAxis === 'column' ? 9.5 : 1,
                yMin: -maxAbsDrift,
                yMax: maxAbsDrift,
                xDecimals: driftXAxis === 'column' ? 0 : 3,
                yDecimals: 3,
                hLines: [
                  { value: 0, label: '0.000', color: '#475569' },
                  { value: bias, label: `Bias ${fmtSigned(bias, 3)}`, color: '#2563eb', dashed: true },
                  ...(sd > 0
                    ? [
                        { value: loaHi, label: `+1.96 SD (${fmtSigned(loaHi, 3)})`, color: '#d97706', dashed: true },
                        { value: loaLo, label: `−1.96 SD (${fmtSigned(loaLo, 3)})`, color: '#d97706', dashed: true },
                      ]
                    : []),
                ],
                trendLine:
                  driftXAxis === 'column'
                    ? rv.columnMeanDeltaRf
                        .map((v, c) => (v !== null ? { x: c + 1, y: v } : null))
                        .filter((pt): pt is { x: number; y: number } => pt !== null)
                    : undefined,
                points: pairs.map((p) => ({
                  x: driftXAxis === 'column' ? (p.colIdx >= 0 ? p.colIdx + 1 : 1) : p.meanRf,
                  y: p.deltaRf,
                  label: p.well,
                  detail: `Rf A ${p.rfA.toFixed(2)} → B ${p.rfB.toFixed(2)}`,
                  color: p.withinTol ? '#0d9488' : '#dc2626',
                })),
              })}
            />
          </div>
        </div>

        <svg ref={driftSvgRef} viewBox={`0 0 ${pw} ${ph}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
          {/* ±tol tolerance corridor */}
          <rect
            x={padL}
            y={pyDelta(tol)}
            width={plotW}
            height={Math.max(1, pyDelta(-tol) - pyDelta(tol))}
            fill="rgba(22, 163, 74, 0.08)"
          />

          {/* Y grid & zero line */}
          {[-maxAbsDrift, -maxAbsDrift / 2, 0, maxAbsDrift / 2, maxAbsDrift].map((v, i) => (
            <g key={`bay_${i}`}>
              <line
                x1={padL}
                y1={pyDelta(v)}
                x2={padL + plotW}
                y2={pyDelta(v)}
                stroke={Math.abs(v) < 1e-6 ? 'var(--fg2)' : 'var(--line2)'}
                strokeWidth={Math.abs(v) < 1e-6 ? 1.1 : 1}
              />
              <text
                x={padL - 6}
                y={pyDelta(v) + 3}
                textAnchor="end"
                fontSize={9.5}
                fill="var(--mut)"
                className="mono"
              >
                {v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2)}
              </text>
            </g>
          ))}

          {/* X grid & ticks */}
          {driftXAxis === 'column'
            ? Array.from({ length: 9 }, (_, c) => (
                <g key={`bax_c_${c}`}>
                  <line
                    x1={pxCol(c)}
                    y1={padT}
                    x2={pxCol(c)}
                    y2={padT + plotH}
                    stroke="var(--line2)"
                    strokeWidth={1}
                  />
                  <text
                    x={pxCol(c)}
                    y={padT + plotH + 14}
                    textAnchor="middle"
                    fontSize={10}
                    fill="var(--mut)"
                    className="mono"
                  >
                    C{c + 1}
                  </text>
                </g>
              ))
            : [0, 0.25, 0.5, 0.75, 1].map((t) => (
                <g key={`bax_r_${t}`}>
                  <line
                    x1={pxRf(t)}
                    y1={padT}
                    x2={pxRf(t)}
                    y2={padT + plotH}
                    stroke="var(--line2)"
                    strokeWidth={1}
                  />
                  <text
                    x={pxRf(t)}
                    y={padT + plotH + 14}
                    textAnchor="middle"
                    fontSize={10}
                    fill="var(--mut)"
                    className="mono"
                  >
                    {t.toFixed(2)}
                  </text>
                </g>
              ))}

          {/* Mean bias & ±1.96 SD limits of agreement */}
          {pairs.length > 0 && (
            <>
              <line
                x1={padL}
                y1={pyDelta(bias)}
                x2={padL + plotW}
                y2={pyDelta(bias)}
                stroke="var(--acc)"
                strokeWidth={1.3}
                strokeDasharray="5 3"
              />
              {sd > 0 && (
                <>
                  <line
                    x1={padL}
                    y1={pyDelta(loaHi)}
                    x2={padL + plotW}
                    y2={pyDelta(loaHi)}
                    stroke="var(--warn)"
                    strokeWidth={1}
                    strokeDasharray="2 3"
                  />
                  <line
                    x1={padL}
                    y1={pyDelta(loaLo)}
                    x2={padL + plotW}
                    y2={pyDelta(loaLo)}
                    stroke="var(--warn)"
                    strokeWidth={1}
                    strokeDasharray="2 3"
                  />
                </>
              )}
            </>
          )}

          {/* Column Mean Tilt Curve */}
          {driftXAxis === 'column' && colMeanPoints && (
            <polyline
              points={colMeanPoints}
              fill="none"
              stroke="var(--acc)"
              strokeWidth={2.2}
              strokeLinejoin="round"
            />
          )}

          {/* Individual Spot Residuals */}
          {pairs.map((p, idx) => {
            const isSel = p.containerId === selectedContainerId;
            const cx =
              driftXAxis === 'column'
                ? pxCol(p.colIdx >= 0 ? p.colIdx : 0) + ((p.rowIdx - 2.5) * 3.2)
                : pxRf(p.meanRf);
            const cy = pyDelta(p.deltaRf);
            const fill = p.withinTol ? '#0d9488' : '#dc2626';
            return (
              <circle
                key={`ba_${p.containerId}_${idx}`}
                cx={cx}
                cy={cy}
                r={isSel ? 5 : 3.2}
                fill={fill}
                fillOpacity={isSel ? 1 : 0.72}
                stroke={isSel ? 'var(--fg)' : '#ffffff'}
                strokeWidth={isSel ? 1.5 : 0.6}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectWell(p.containerId)}
                onMouseEnter={() => setHoveredPair(p)}
                onMouseLeave={() => setHoveredPair(null)}
              />
            );
          })}

          {/* Axis Labels */}
          <text
            x={padL + plotW / 2}
            y={ph - 4}
            textAnchor="middle"
            fontSize={10.5}
            fill="var(--fg2)"
          >
            {driftXAxis === 'column' ? 'Plate Column (Left → Right)' : 'Mean Rf = (Rf A + Rf B) / 2'}
          </text>
          <text
            x={12}
            y={padT + plotH / 2}
            textAnchor="middle"
            fontSize={10.5}
            fill="var(--fg2)"
            transform={`rotate(-90 12 ${padT + plotH / 2})`}
          >
            ΔRf (B − A)
          </text>
        </svg>

        <div
          className="mono"
          style={{
            marginTop: 6,
            fontSize: 11,
            color: 'var(--mut)',
            display: 'flex',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          <span>
            Bias {fmtSigned(rv.rfBias, 3)} · 95% LoA [{fmtSigned(loaLo, 3)}, {fmtSigned(loaHi, 3)}]
          </span>
          <span>Dashed blue: mean bias · Dotted amber: ±1.96 SD</span>
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 5. RANKED DISCREPANT WELLS TABLE (WORST REPRODUCIBILITY FIRST)
// ---------------------------------------------------------------------------

interface DiscrepantWellsTableProps {
  report: PlateReproducibilityReport;
  selectedContainerId: number;
  onInspectWellPair: (cid: number) => void;
}

export const DiscrepantWellsTable: React.FC<DiscrepantWellsTableProps> = ({
  report,
  selectedContainerId,
  onInspectWellPair,
}) => {
  const [showAll, setShowAll] = useState<boolean>(false);

  const flagged = useMemo(
    () =>
      // Wells worth a look: the ones that don't match even after lining the plates up.
      report.discrepantWells.filter((w) => w.status === 'divergent'),
    [report.discrepantWells]
  );

  const rows = showAll ? report.discrepantWells : flagged.slice(0, 15);

  return (
    <div className="card" style={{ padding: 14 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
            Wells to Review
            <span className="mono" style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--mut)', marginLeft: 8 }}>
              {flagged.length} of {report.sharedWellCount} wells differ after line-up
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
            Wells that differ even after line-up, worst first ({report.matchBasis === 'traces' ? 'by lane-trace match' : 'by spot-list match'})
          </div>
        </div>

        <div className="seg sm">
          <button type="button" className={!showAll ? 'on' : ''} onClick={() => setShowAll(false)}>
            Flagged ({flagged.length})
          </button>
          <button type="button" className={showAll ? 'on' : ''} onClick={() => setShowAll(true)}>
            All ({report.discrepantWells.length})
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div
          style={{
            padding: '18px 12px',
            textAlign: 'center',
            fontSize: 12.5,
            color: 'var(--ok)',
            background: 'rgba(22, 163, 74, 0.06)',
            borderRadius: 6,
            border: '1px solid rgba(22, 163, 74, 0.22)',
          }}
        >
          No discrepant or drifted wells detected — all {report.sharedWellCount} shared wells reproduce cleanly within ±{report.rfTolerance.toFixed(2)} Rf.
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl" style={{ width: '100%', fontSize: 12 }}>
            <thead>
              <tr>
                <th>Well</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>{report.matchBasis === 'traces' ? 'Trace Match %' : 'Match %'}</th>
                <th style={{ textAlign: 'right' }}>Spot-List Sim %</th>
                <th style={{ textAlign: 'center' }}>Spots (A → B)</th>
                <th style={{ textAlign: 'right' }}>Mean ΔRf</th>
                <th style={{ textAlign: 'right' }}>Max |ΔArea|</th>
                <th>Unmatched Rfs</th>
                <th style={{ textAlign: 'right' }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((w) => {
                const isSel = w.containerId === selectedContainerId;
                const statusColor =
                  w.status === 'reproducible'
                    ? 'var(--ok)'
                    : w.status === 'drifted'
                      ? '#0284c7'
                      : 'var(--bad)';

                return (
                  <tr
                    key={w.containerId}
                    onClick={() => onInspectWellPair(w.containerId)}
                    style={{
                      cursor: 'pointer',
                      background: isSel ? 'var(--accbg)' : undefined,
                    }}
                  >
                    <td className="mono" style={{ fontWeight: 700, color: 'var(--fg)' }}>
                      {w.well}
                    </td>
                    <td style={{ fontWeight: 600, color: statusColor }}>{w.statusLabel}</td>
                    <td
                      className="mono"
                      style={{
                        textAlign: 'right',
                        fontWeight: 700,
                        color:
                          w.matchPct >= 90
                            ? 'var(--ok)'
                            : w.matchPct >= 80
                              ? 'var(--warn)'
                              : 'var(--bad)',
                      }}
                    >
                      {w.matchPct.toFixed(1)}%
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--fg2)' }}>
                      {Math.max(w.similarityPct, w.driftCorrectedSimPct).toFixed(1)}%
                    </td>
                    <td className="mono" style={{ textAlign: 'center' }}>
                      {w.spotCountA} <ArrowRight size={11} style={{ verticalAlign: 'middle' }} />{' '}
                      {w.spotCountB}
                      {w.spotCountDiff !== 0 && (
                        <span
                          style={{
                            marginLeft: 5,
                            fontWeight: 700,
                            color: w.spotCountDiff > 0 ? '#0284c7' : 'var(--bad)',
                          }}
                        >
                          ({w.spotCountDiff > 0 ? `+${w.spotCountDiff}` : w.spotCountDiff})
                        </span>
                      )}
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--fg2)' }}>
                      {fmtSigned(w.meanSignedDeltaRf, 3)}
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--fg2)' }}>
                      {w.maxAbsDeltaArea !== null ? `±${w.maxAbsDeltaArea.toFixed(0)}%` : '—'}
                    </td>
                    <td className="mono" style={{ fontSize: 11, color: 'var(--mut)' }}>
                      {w.onlyInARfs.length === 0 && w.onlyInBRfs.length === 0 ? (
                        'All matched'
                      ) : (
                        <>
                          {w.onlyInARfs.length > 0 && (
                            <span style={{ color: 'var(--bad)' }}>
                              −A[{w.onlyInARfs.map((r) => r.toFixed(2)).join(',')}]
                            </span>
                          )}
                          {w.onlyInARfs.length > 0 && w.onlyInBRfs.length > 0 ? ' ' : ''}
                          {w.onlyInBRfs.length > 0 && (
                            <span style={{ color: '#0284c7' }}>
                              +B[{w.onlyInBRfs.map((r) => r.toFixed(2)).join(',')}]
                            </span>
                          )}
                        </>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          onInspectWellPair(w.containerId);
                        }}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                      >
                        <GitCompare size={11} />
                        Compare
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

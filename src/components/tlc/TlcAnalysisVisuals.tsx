import React, { useMemo, useRef, useState } from 'react';
import { Pin, Plus, Trash2 } from 'lucide-react';
import { ChartExportBar } from '../ui/ChartExportBar';
import type { InteractiveChartSpec } from '../../utils/chartExport';
import {
  compareTwoLanes,
  synthesizeDensitogram,
  measuredLaneTrace,
  type AnalyzedLane,
  type ClassifiedSpot,
  type PlateAnalysisResult,
  type ReferenceBand,
  type RfCluster,
  type SpotRole,
  type TlcChannelNorm,
  type TlcChannelViewMode,
  type WellPlateDiff,
} from '../../engine/tlcAnalysisPipeline';

export type SpotColorMode = 'role' | 'channel';
export type TlcHeatmapMetric = 'outcome' | 'newPct' | 'primaryRf' | 'deltaRf' | 'diff';

export interface PinnedLaneSlot {
  key: string; // `${datasetId}:${containerId}`
  datasetId: string;
  datasetLabel: string;
  containerId: number;
  well: string;
  analyzed: AnalyzedLane;
}

const ROW_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

const LANE_PALETTE = ['#2563eb', '#059669', '#d97706', '#7c3aed', '#dc2626', '#0891b2'];

export function roleColor(role: SpotRole): string {
  switch (role) {
    case 'sm':
      return '#d97706'; // Amber — Starting Material
    case 'target':
      return '#0d9488'; // Calibrated Teal — Pinned Target Product
    case 'new':
      return '#059669'; // Emerald — New Product
    case 'baseline':
    case 'front':
    default:
      return '#64748b'; // Neutral Slate — Baseline / Front
  }
}

export function roleLabel(role: SpotRole): string {
  switch (role) {
    case 'sm':
      return 'Starting Material';
    case 'target':
      return 'Target Product';
    case 'new':
      return 'New Spot';
    case 'baseline':
      return 'Baseline';
    case 'front':
      return 'Solvent Front';
  }
}

export function channelColor(ch: TlcChannelNorm): string {
  if (ch === 'UV366') return '#0891b2';
  if (ch === 'White') return '#b45309';
  return '#4f46e5';
}

// ============================================================================
// 1. VIRTUAL RECONSTRUCTED TLC PLATE (Single Plate or Paired Plate A vs Plate B)
// ============================================================================

interface VirtualTlcPlateProps {
  lanes: AnalyzedLane[];
  compareAnalysis: PlateAnalysisResult | null;
  pairedCompare: boolean;
  referenceBands: ReferenceBand[];
  rfTolerance: number;
  colorMode: SpotColorMode;
  selectedContainerId: number;
  pinnedKeys: Set<string>;
  primaryDatasetId: string;
  primaryLabel: string;
  compareLabel: string;
  onSelectWell: (containerId: number) => void;
  onTogglePin: (datasetId: string, containerId: number) => void;
  onQuickAddBand: (rf: number, role: 'sm' | 'target') => void;
}

export const VirtualTlcPlateSvg: React.FC<VirtualTlcPlateProps> = ({
  lanes,
  compareAnalysis,
  pairedCompare,
  referenceBands,
  rfTolerance,
  colorMode,
  selectedContainerId,
  pinnedKeys,
  primaryDatasetId,
  primaryLabel,
  compareLabel,
  onSelectWell,
  onTogglePin,
  onQuickAddBand,
}) => {
  const [hovered, setHovered] = useState<{
    well: string;
    plateTag: string;
    spot: ClassifiedSpot;
    reagents: Record<string, number>;
  } | null>(null);
  const plateSvgRef = useRef<SVGSVGElement | null>(null);

  const isPaired = Boolean(compareAnalysis && pairedCompare);
  const laneSlotW = isPaired ? 36 : 22;
  const padL = 46;
  const padR = 18;
  const padT = 26;
  const padB = 34;
  const plotH = 228;
  const svgH = padT + plotH + padB;
  const svgW = Math.max(760, padL + Math.max(1, lanes.length) * laneSlotW + padR);

  const yOfRf = (rf: number) => padT + plotH * (1 - Math.max(0, Math.min(1, rf)));
  const rfTicks = [0, 0.2, 0.4, 0.6, 0.8, 1.0];

  const renderSpotGlyph = (
    sp: ClassifiedSpot,
    cx: number,
    plateTag: string,
    well: string,
    reagents: Record<string, number>,
    key: string,
    compact: boolean
  ) => {
    const cy = yOfRf(sp.rf);
    const areaFactor = sp.areaPct != null ? Math.sqrt(Math.max(8, sp.areaPct) / 100) : Math.sqrt(Math.max(0.15, sp.strength));
    const rx = Math.max(3.2, Math.min(compact ? 6.5 : 8.2, (compact ? 4.4 : 5.8) * (0.65 + 0.55 * areaFactor)));
    const ry = Math.max(2.6, Math.min(7.0, rx * 0.72));
    const fill = colorMode === 'role' ? roleColor(sp.role) : channelColor(sp.channel);
    const fillOpacity = Math.max(0.32, Math.min(0.95, 0.35 + sp.strength * 0.62));
    const hasFluor = sp.channels.includes('UV366') && colorMode === 'role';

    return (
      <g
        key={key}
        style={{ cursor: 'pointer' }}
        onMouseEnter={() => setHovered({ well, plateTag, spot: sp, reagents })}
        onMouseLeave={() => setHovered(null)}
        onClick={(e) => {
          e.stopPropagation();
          if (e.shiftKey) {
            onQuickAddBand(sp.rf, 'sm');
          } else if (e.altKey) {
            onQuickAddBand(sp.rf, 'target');
          }
        }}
      >
        {hasFluor && (
          <ellipse
            cx={cx}
            cy={cy}
            rx={rx + 2.2}
            ry={ry + 2.2}
            fill="none"
            stroke="#06b6d4"
            strokeWidth="1.2"
            opacity="0.85"
          />
        )}
        <ellipse
          cx={cx}
          cy={cy}
          rx={rx}
          ry={ry}
          fill={fill}
          fillOpacity={fillOpacity}
          stroke={sp.role === 'target' && colorMode === 'role' ? '#0f766e' : fill}
          strokeWidth={sp.role === 'target' ? '1.3' : '0.8'}
        />
      </g>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* Live Monospace Hover HUD + Quick Tip */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          minHeight: 24,
          fontSize: 11.5,
          color: 'var(--fg2)',
        }}
      >
        {hovered ? (
          <div className="mono" style={{ color: 'var(--fg)', display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <strong>
              {hovered.well}
              {isPaired ? ` (${hovered.plateTag})` : ''}
            </strong>
            <span>Rf {hovered.spot.rf.toFixed(3)}</span>
            <span>Str {hovered.spot.strength.toFixed(2)}</span>
            {hovered.spot.areaPct != null && <span>Area {hovered.spot.areaPct}%</span>}
            <span>{hovered.spot.channels.join('+')}</span>
            <span style={{ color: roleColor(hovered.spot.role), fontWeight: 600 }}>
              {roleLabel(hovered.spot.role)}
            </span>
            {Object.keys(hovered.reagents).length > 0 && (
              <span style={{ color: 'var(--mut)' }}>
                {Object.entries(hovered.reagents)
                  .filter(([, v]) => v > 0)
                  .map(([k, v]) => `${k}:${v}mM`)
                  .join(' ')}
              </span>
            )}
          </div>
        ) : (
          <span style={{ color: 'var(--mut)' }}>
            Click a lane to inspect · Double-click a lane to pin to comparator · Shift+click a spot to add SM Rf · Alt+click to add Target Rf
          </span>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 11, color: 'var(--mut)' }}>
          {colorMode === 'role' ? (
            <>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 9, height: 6, borderRadius: 4, background: '#059669', display: 'inline-block' }} />
                New Product
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 9, height: 6, borderRadius: 4, background: '#d97706', display: 'inline-block' }} />
                SM Ref
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 9, height: 6, borderRadius: 4, border: '1.5px solid #06b6d4', display: 'inline-block' }} />
                UV366 Fluor
              </span>
            </>
          ) : (
            <>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 9, height: 6, borderRadius: 4, background: '#4f46e5', display: 'inline-block' }} />
                UV254
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 9, height: 6, borderRadius: 4, background: '#0891b2', display: 'inline-block' }} />
                UV366
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <i style={{ width: 9, height: 6, borderRadius: 4, background: '#b45309', display: 'inline-block' }} />
                White
              </span>
            </>
          )}
          <ChartExportBar
            svgRef={plateSvgRef}
            compact
            filename={`Virtual_TLC_Plate_${primaryLabel}${pairedCompare && compareLabel ? `_vs_${compareLabel}` : ''}`}
            title={`Virtual Reconstructed TLC Plate · ${primaryLabel}`}
            subtitle={pairedCompare && compareLabel ? `Paired A|B vs. ${compareLabel}` : `${lanes.length} lanes`}
          />
        </div>
      </div>

      {/* Scrollable Virtual TLC Plate Canvas */}
      <div
        style={{
          overflowX: 'auto',
          border: '1px solid var(--line)',
          borderRadius: 6,
          background: 'var(--panel)',
        }}
      >
        <svg
          ref={plateSvgRef}
          width={svgW}
          height={svgH}
          viewBox={`0 0 ${svgW} ${svgH}`}
          style={{ display: 'block', minWidth: '100%' }}
        >
          {/* Silica Plate Field */}
          <rect
            x={padL}
            y={padT}
            width={svgW - padL - padR}
            height={plotH}
            fill="var(--soft)"
            fillOpacity="0.45"
            stroke="var(--line)"
            strokeWidth="1"
          />

          {/* Reference Band Corridors (SM amber, Target emerald) */}
          {referenceBands.map((band) => {
            const yTop = yOfRf(Math.min(1, band.rf + rfTolerance));
            const yBot = yOfRf(Math.max(0, band.rf - rfTolerance));
            const yMid = yOfRf(band.rf);
            const col = band.role === 'sm' ? '#d97706' : '#0d9488';
            return (
              <g key={band.id}>
                <rect
                  x={padL}
                  y={yTop}
                  width={svgW - padL - padR}
                  height={Math.max(2, yBot - yTop)}
                  fill={col}
                  fillOpacity="0.11"
                />
                <line
                  x1={padL}
                  y1={yMid}
                  x2={svgW - padR}
                  y2={yMid}
                  stroke={col}
                  strokeWidth="1"
                  strokeDasharray="4 3"
                  opacity="0.7"
                />
                <text
                  x={svgW - padR - 4}
                  y={yMid - 3}
                  textAnchor="end"
                  fontSize="9.5"
                  fontWeight="600"
                  fill={col}
                  fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                >
                  {band.label}
                </text>
              </g>
            );
          })}

          {/* Horizontal Rf Gridlines & Solvent Front / Origin Lines */}
          {rfTicks.map((t) => {
            const y = yOfRf(t);
            const isEdge = t === 0 || t === 1;
            return (
              <g key={t}>
                <line
                  x1={padL}
                  y1={y}
                  x2={svgW - padR}
                  y2={y}
                  stroke={isEdge ? 'var(--fg2)' : 'var(--line)'}
                  strokeWidth={isEdge ? '1.1' : '0.8'}
                  strokeDasharray={t === 1 ? '6 3' : t === 0 ? undefined : '2 4'}
                  opacity={isEdge ? 0.55 : 0.7}
                />
                <text
                  x={padL - 7}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize="10"
                  fill="var(--mut)"
                  fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                >
                  {t.toFixed(1)}
                </text>
              </g>
            );
          })}

          {/* Origin / Front Labels */}
          <text
            x={padL + 4}
            y={padT - 8}
            fontSize="10"
            fontWeight="600"
            fill="var(--mut)"
          >
            Solvent Front (Rf 1.00)
            {isPaired ? ` · Paired: Left = ${primaryLabel} | Right = ${compareLabel}` : ''}
          </text>

          {/* Individual Lanes */}
          {lanes.map((item, idx) => {
            const cid = item.lane.containerId;
            const slotX = padL + idx * laneSlotW;
            const centerX = slotX + laneSlotW / 2;
            const isSel = cid === selectedContainerId;
            const isPinned = pinnedKeys.has(`${primaryDatasetId}:${cid}`);
            const laneB = isPaired && compareAnalysis ? compareAnalysis.byContainerId[cid] : null;

            return (
              <g
                key={cid}
                style={{ cursor: 'pointer' }}
                onClick={() => onSelectWell(cid)}
                onDoubleClick={() => onTogglePin(primaryDatasetId, cid)}
              >
                {/* Selected / Alternating Lane Track */}
                <rect
                  x={slotX + 1}
                  y={padT}
                  width={laneSlotW - 2}
                  height={plotH}
                  fill={isSel ? 'var(--acc)' : idx % 2 === 1 ? 'var(--panel)' : 'transparent'}
                  fillOpacity={isSel ? 0.12 : idx % 2 === 1 ? 0.35 : 0}
                  stroke={isSel ? 'var(--acc)' : 'none'}
                  strokeWidth={isSel ? '1.2' : '0'}
                />

                {/* Vertical Center Guide */}
                {isPaired ? (
                  <>
                    <line
                      x1={slotX + laneSlotW * 0.28}
                      y1={padT + 2}
                      x2={slotX + laneSlotW * 0.28}
                      y2={padT + plotH - 2}
                      stroke="var(--line)"
                      strokeWidth="0.6"
                      opacity="0.55"
                    />
                    <line
                      x1={slotX + laneSlotW * 0.72}
                      y1={padT + 2}
                      x2={slotX + laneSlotW * 0.72}
                      y2={padT + plotH - 2}
                      stroke="var(--acc)"
                      strokeWidth="0.6"
                      strokeDasharray="2 2"
                      opacity="0.5"
                    />
                  </>
                ) : (
                  <line
                    x1={centerX}
                    y1={padT + 2}
                    x2={centerX}
                    y2={padT + plotH - 2}
                    stroke="var(--line)"
                    strokeWidth="0.6"
                    opacity="0.45"
                  />
                )}

                {/* Origin Spotting Cross Tick */}
                <line
                  x1={centerX - 3}
                  y1={yOfRf(0)}
                  x2={centerX + 3}
                  y2={yOfRf(0)}
                  stroke="var(--mut)"
                  strokeWidth="1"
                />

                {/* Spots for Plate A */}
                {item.spots.map((sp, sIdx) =>
                  renderSpotGlyph(
                    sp,
                    isPaired ? slotX + laneSlotW * 0.28 : centerX,
                    'A',
                    item.lane.well,
                    item.lane.reagents,
                    `a_${cid}_${sIdx}`,
                    isPaired
                  )
                )}

                {/* Paired Spots for Plate B + Connecting Match Lines */}
                {isPaired && laneB && (
                  <>
                    {laneB.spots.map((spB, sIdx) => {
                      const matchA = item.spots.find((spA) => Math.abs(spA.rf - spB.rf) <= rfTolerance);
                      return (
                        <React.Fragment key={`b_${cid}_${sIdx}`}>
                          {matchA && (
                            <line
                              x1={slotX + laneSlotW * 0.28}
                              y1={yOfRf(matchA.rf)}
                              x2={slotX + laneSlotW * 0.72}
                              y2={yOfRf(spB.rf)}
                              stroke="var(--mut)"
                              strokeWidth="0.8"
                              strokeDasharray="2 2"
                              opacity="0.5"
                            />
                          )}
                          {renderSpotGlyph(
                            spB,
                            slotX + laneSlotW * 0.72,
                            'B',
                            laneB.lane.well,
                            laneB.lane.reagents,
                            `bg_${cid}_${sIdx}`,
                            true
                          )}
                        </React.Fragment>
                      );
                    })}
                  </>
                )}

                {/* Pin marker above lane */}
                {isPinned && (
                  <polygon
                    points={`${centerX},${padT - 2} ${centerX - 3.5},${padT - 7} ${centerX + 3.5},${padT - 7}`}
                    fill="var(--acc)"
                  />
                )}

                {/* Bottom Well Coordinate Label */}
                <text
                  x={centerX}
                  y={padT + plotH + 14}
                  textAnchor="middle"
                  fontSize={isSel ? '10' : '9'}
                  fontWeight={isSel ? '700' : '500'}
                  fill={isSel ? 'var(--accfg)' : 'var(--fg2)'}
                  fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                >
                  {item.lane.well}
                </text>

                {/* Subtle outcome marker bar underneath label */}
                <rect
                  x={slotX + 4}
                  y={padT + plotH + 19}
                  width={laneSlotW - 8}
                  height={3}
                  rx={1.5}
                  fill={
                    item.outcome === 'clean-hit'
                      ? '#059669'
                      : item.outcome === 'partial'
                      ? '#0284c7'
                      : item.outcome === 'sm-only'
                      ? '#d97706'
                      : item.outcome === 'multi-spot'
                      ? '#dc2626'
                      : 'var(--line)'
                  }
                  opacity={item.outcome === 'empty' ? 0.35 : 0.85}
                />
              </g>
            );
          })}

          {/* Y-axis Title */}
          <text
            x={13}
            y={padT + plotH / 2}
            textAnchor="middle"
            fontSize="10.5"
            fontWeight="600"
            fill="var(--mut)"
            transform={`rotate(-90 13 ${padT + plotH / 2})`}
          >
            Retention Factor (Rf)
          </text>
        </svg>
      </div>
    </div>
  );
};

// ============================================================================
// 2. 54-WELL PLATE SPATIAL HEATMAP (Synced with Virtual Plate & Comparator)
// ============================================================================

interface TlcPlateHeatmapProps {
  analysis: PlateAnalysisResult;
  diffMap: Record<number, WellPlateDiff> | null;
  metric: TlcHeatmapMetric;
  onMetricChange: (m: TlcHeatmapMetric) => void;
  selectedContainerId: number;
  pinnedKeys: Set<string>;
  onSelectWell: (containerId: number) => void;
  onTogglePin: (datasetId: string, containerId: number) => void;
}

export const TlcPlateHeatmapGrid: React.FC<TlcPlateHeatmapProps> = ({
  analysis,
  diffMap,
  metric,
  onMetricChange,
  selectedContainerId,
  pinnedKeys,
  onSelectWell,
  onTogglePin,
}) => {
  const getCell = (
    item: AnalyzedLane | undefined,
    cid: number
  ): { bg: string; fg: string; primary: string; sub: string; title: string } => {
    if (!item) {
      return {
        bg: 'transparent',
        fg: 'var(--mut)',
        primary: '—',
        sub: '',
        title: 'No exported lane data',
      };
    }

    if (metric === 'diff' && diffMap) {
      const d = diffMap[cid];
      if (!d || d.status === 'missing') {
        return { bg: 'var(--off)', fg: 'var(--mut)', primary: '—', sub: '1 pl', title: 'Only present in one plate' };
      }
      if (d.status === 'shifted') {
        return {
          bg: 'rgba(13, 148, 136, 0.28)',
          fg: 'var(--fg)',
          primary: 'Conv',
          sub: `${d.deltaNewProductPct >= 0 ? '+' : ''}${d.deltaNewProductPct}%`,
          title: `${d.well}: Converted/shifted (${d.gainedRfs.length} new, ${d.lostRfs.length} lost, sim ${d.fingerprintSimilarityPct}%)`,
        };
      }
      if (d.status === 'new-product') {
        return {
          bg: 'rgba(5, 150, 105, 0.28)',
          fg: 'var(--fg)',
          primary: `+${d.gainedRfs.length || 1}`,
          sub: `${d.deltaNewProductPct >= 0 ? '+' : ''}${d.deltaNewProductPct}%`,
          title: `${d.well}: New spot(s) appeared in Plate B (${d.gainedRfs.map((r) => r.toFixed(2)).join(', ')})`,
        };
      }
      if (d.status === 'sm-consumed') {
        return {
          bg: 'rgba(217, 119, 6, 0.24)',
          fg: 'var(--fg)',
          primary: `-${d.lostRfs.length || 1}`,
          sub: `${d.fingerprintSimilarityPct.toFixed(0)}%`,
          title: `${d.well}: Spot(s) consumed in Plate B (${d.lostRfs.map((r) => r.toFixed(2)).join(', ')})`,
        };
      }
      return {
        bg: 'var(--soft)',
        fg: 'var(--mut)',
        primary: 'Same',
        sub: `${d.fingerprintSimilarityPct.toFixed(0)}%`,
        title: `${d.well}: Unchanged between plates (similarity ${d.fingerprintSimilarityPct}%)`,
      };
    }

    if (item.outcome === 'empty') {
      return {
        bg: 'var(--off)',
        fg: 'var(--mut)',
        primary: '—',
        sub: '0',
        title: `${item.lane.well}: No spots above strength threshold`,
      };
    }

    if (metric === 'outcome') {
      if (item.outcome === 'clean-hit') {
        return {
          bg: 'rgba(5, 150, 105, 0.28)',
          fg: 'var(--fg)',
          primary: item.targetHit ? 'Target' : 'Hit',
          sub: `${item.newProductSharePct}%`,
          title: `${item.lane.well}: Clean Hit · New prod ${item.newProductSharePct}% · ${item.spots.length} spots`,
        };
      }
      if (item.outcome === 'partial') {
        return {
          bg: 'rgba(2, 132, 199, 0.22)',
          fg: 'var(--fg)',
          primary: 'Part',
          sub: `${item.newProductSharePct}%`,
          title: `${item.lane.well}: Partial conversion · New prod ${item.newProductSharePct}% · SM ${item.smSharePct}%`,
        };
      }
      if (item.outcome === 'sm-only') {
        return {
          bg: 'rgba(217, 119, 6, 0.22)',
          fg: 'var(--fg)',
          primary: 'SM',
          sub: `${item.smSpotCount} sp`,
          title: `${item.lane.well}: Starting material only`,
        };
      }
      return {
        bg: 'rgba(220, 38, 38, 0.20)',
        fg: 'var(--fg)',
        primary: 'Multi',
        sub: `${item.spots.length} sp`,
        title: `${item.lane.well}: ${item.spots.length} spots (complex mixture)`,
      };
    }

    if (metric === 'newPct') {
      const t = item.newProductSharePct / 100;
      return {
        bg: t > 0.05 ? `rgba(5, 150, 105, ${(0.08 + t * 0.36).toFixed(2)})` : 'var(--soft)',
        fg: 'var(--fg)',
        primary: `${item.newProductSharePct}%`,
        sub: `${item.newSpotCount} new`,
        title: `${item.lane.well}: ${item.newProductSharePct}% new-spot area share`,
      };
    }

    if (metric === 'primaryRf') {
      const rf = item.primaryRf;
      if (rf == null) {
        return { bg: 'var(--soft)', fg: 'var(--mut)', primary: '—', sub: '', title: `${item.lane.well}: No spots` };
      }
      const hue = Math.round(220 - rf * 160); // Polar low Rf = cool blue, non-polar high Rf = warm amber
      return {
        bg: `hsla(${hue}, 62%, 52%, 0.22)`,
        fg: 'var(--fg)',
        primary: rf.toFixed(2),
        sub: `${item.spots.length} sp`,
        title: `${item.lane.well}: Primary spot Rf ${rf.toFixed(3)}`,
      };
    }

    // Purification ΔRf (separation from SM)
    const drf = item.separationDeltaRf;
    if (drf == null) {
      return { bg: 'var(--soft)', fg: 'var(--mut)', primary: '—', sub: 'no SM', title: `${item.lane.well}: Set an SM reference band to score separation ΔRf` };
    }
    const bg =
      drf >= 0.15
        ? 'rgba(5, 150, 105, 0.28)'
        : drf >= 0.08
        ? 'rgba(217, 119, 6, 0.24)'
        : 'rgba(220, 38, 38, 0.22)';
    return {
      bg,
      fg: 'var(--fg)',
      primary: drf.toFixed(2),
      sub: drf >= 0.15 ? 'easy' : drf >= 0.08 ? 'mod' : 'tight',
      title: `${item.lane.well}: Separation ΔRf = ${drf.toFixed(3)} from nearest SM band`,
    };
  };

  const metrics: Array<[TlcHeatmapMetric, string]> = [
    ['outcome', 'Outcome'],
    ['newPct', 'New %'],
    ['primaryRf', 'Primary Rf'],
    ['deltaRf', 'Purif. ΔRf'],
    ...(diffMap ? ([['diff', 'Plate Diff']] as Array<[TlcHeatmapMetric, string]>) : []),
  ];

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
            54-Well Spatial Plate Map
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
            Click to inspect · Double-click to pin lane into comparator
          </div>
        </div>

        <div className="seg sm">
          {metrics.map(([m, label]) => (
            <button
              key={m}
              type="button"
              className={metric === m ? 'on' : ''}
              onClick={() => onMetricChange(m)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Column Numbers */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '20px repeat(9, minmax(0, 1fr))',
          gap: 4,
          marginBottom: 4,
        }}
      >
        <div />
        {COLS.map((c) => (
          <div
            key={c}
            className="mono"
            style={{ textAlign: 'center', fontSize: 10, fontWeight: 600, color: 'var(--mut)' }}
          >
            {c}
          </div>
        ))}
      </div>

      {/* 6 x 9 Grid */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {ROW_LETTERS.map((letter, rIdx) => (
          <div
            key={letter}
            style={{
              display: 'grid',
              gridTemplateColumns: '20px repeat(9, minmax(0, 1fr))',
              gap: 4,
              alignItems: 'center',
            }}
          >
            <div
              className="mono"
              style={{ fontSize: 10, fontWeight: 700, color: 'var(--mut)', textAlign: 'center' }}
            >
              {letter}
            </div>
            {COLS.map((col, cIdx) => {
              const cid = rIdx * 9 + cIdx;
              const item = analysis.byContainerId[cid];
              const cell = getCell(item, cid);
              const isSel = cid === selectedContainerId;
              const isPinned = pinnedKeys.has(`${analysis.dataset.id}:${cid}`);
              return (
                <button
                  key={col}
                  type="button"
                  onClick={() => item && onSelectWell(cid)}
                  onDoubleClick={() => item && onTogglePin(analysis.dataset.id, cid)}
                  disabled={!item}
                  title={cell.title}
                  style={{
                    position: 'relative',
                    height: 44,
                    padding: '2px',
                    borderRadius: 5,
                    border: isSel ? '2px solid var(--acc)' : '1px solid var(--line)',
                    background: cell.bg,
                    color: cell.fg,
                    cursor: item ? 'pointer' : 'default',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    lineHeight: 1.12,
                    boxShadow: isSel ? 'var(--ring)' : 'none',
                  }}
                >
                  {isPinned && (
                    <span
                      aria-label="Pinned"
                      style={{
                        position: 'absolute',
                        top: 2,
                        right: 3,
                        width: 5,
                        height: 5,
                        borderRadius: '50%',
                        background: 'var(--acc)',
                      }}
                    />
                  )}
                  <span className="mono" style={{ fontSize: 10.5, fontWeight: 700 }}>
                    {cell.primary}
                  </span>
                  {cell.sub && (
                    <span className="mono" style={{ fontSize: 9.5, opacity: 0.82 }}>
                      {cell.sub}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* Footer Legend */}
      <div
        style={{
          marginTop: 10,
          paddingTop: 8,
          borderTop: '1px solid var(--line2)',
          fontSize: 11,
          color: 'var(--mut)',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        {metric === 'outcome' ? (
          <span>
            Hit = clean new spot(s) · Part = product + SM · SM = unreacted · Multi = 3+ new spots
          </span>
        ) : metric === 'deltaRf' ? (
          <span>Column separation ΔRf from SM: ≥0.15 easy · 0.08–0.15 moderate · &lt;0.08 tight</span>
        ) : metric === 'diff' ? (
          <span>Plate A → Plate B change: +N new spot · -N consumed · Conv = SM depleted + product gained</span>
        ) : (
          <span>Click any cell to highlight on the virtual plate; double-click to pin for densitogram overlay.</span>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// 3. SIDE-BY-SIDE LANE COMPARATOR & OVERLAID SYNTHETIC DENSITOGRAM
// ============================================================================

interface LaneComparatorProps {
  selectedSlot: PinnedLaneSlot | null;
  compareSameWellSlot: PinnedLaneSlot | null;
  pinnedSlots: PinnedLaneSlot[];
  referenceBands: ReferenceBand[];
  rfTolerance: number;
  colorMode: SpotColorMode;
  onPinSlot: (datasetId: string, containerId: number) => void;
  onUnpinKey: (key: string) => void;
  onClearPins: () => void;
  onQuickAddBand: (rf: number, role: 'sm' | 'target') => void;
  /** Channel(s) the measured traces are drawn from. */
  channelMode?: TlcChannelViewMode;
  /** Optional line-up of one plate (Plate B) onto the other's Rf scale. */
  lineUp?: { datasetId: string; map: (rf: number, laneId: number) => number } | null;
}

export const LaneComparatorStage: React.FC<LaneComparatorProps> = ({
  selectedSlot,
  compareSameWellSlot,
  pinnedSlots,
  referenceBands,
  rfTolerance,
  colorMode,
  onPinSlot,
  onUnpinKey,
  onClearPins,
  onQuickAddBand,
  channelMode = 'merged',
  lineUp = null,
}) => {
  const [hoverRf, setHoverRf] = useState<number | null>(null);
  const [traceSource, setTraceSource] = useState<'measured' | 'spots'>('measured');
  const [lineUpOn, setLineUpOn] = useState(true);
  const stripSvgRef = useRef<SVGSVGElement | null>(null);
  const densiSvgRef = useRef<SVGSVGElement | null>(null);

  // Build active list to compare: pinned slots, or automatically selected well (+ its Plate B twin if present)
  const displaySlots = useMemo<PinnedLaneSlot[]>(() => {
    if (pinnedSlots.length > 0) return pinnedSlots;
    const auto: PinnedLaneSlot[] = [];
    if (selectedSlot) auto.push(selectedSlot);
    if (compareSameWellSlot && compareSameWellSlot.key !== selectedSlot?.key) {
      auto.push(compareSameWellSlot);
    }
    return auto;
  }, [pinnedSlots, selectedSlot, compareSameWellSlot]);

  const allMeasured = displaySlots.length > 0 && displaySlots.every((s) => !!s.analyzed.lane.traceByChannel);
  const showMeasured = traceSource === 'measured' && allMeasured;
  const canLineUp = !!lineUp && displaySlots.some((s) => s.datasetId === lineUp.datasetId);
  const densitograms = useMemo(() => {
    return displaySlots.map((slot) => {
      const shift = (rf: number) =>
        canLineUp && lineUpOn && lineUp && slot.datasetId === lineUp.datasetId
          ? lineUp.map(rf, slot.analyzed.lane.laneId)
          : rf;
      const m = showMeasured ? measuredLaneTrace(slot.analyzed.lane, channelMode) : null;
      if (m) return { slot, trace: { rfGrid: m.rfGrid.map(shift), total: m.values } };
      const syn = synthesizeDensitogram(slot.analyzed.spots, 201);
      return { slot, trace: { rfGrid: syn.rfGrid.map(shift), total: syn.total } };
    });
  }, [displaySlots, showMeasured, channelMode, canLineUp, lineUpOn, lineUp]);

  const pairwise = useMemo(() => {
    if (displaySlots.length < 2) return [];
    const anchor = displaySlots[0];
    return displaySlots.slice(1).map((other) =>
      compareTwoLanes(
        anchor.analyzed,
        `${anchor.well} (${anchor.datasetLabel})`,
        other.analyzed,
        `${other.well} (${other.datasetLabel})`,
        rfTolerance
      )
    );
  }, [displaySlots, rfTolerance]);

  // Densitogram SVG geometry
  const dW = 540;
  const dH = 220;
  const dPadL = 42;
  const dPadR = 14;
  const dPadT = 18;
  const dPadB = 34;
  const dPlotW = dW - dPadL - dPadR;
  const dPlotH = dH - dPadT - dPadB;

  const maxAmp = useMemo(() => {
    let m = 0.5;
    for (const d of densitograms) {
      for (const v of d.trace.total) if (v > m) m = v;
    }
    return m * 1.15;
  }, [densitograms]);

  const xOfRf = (rf: number) => dPadL + Math.max(0, Math.min(1, rf)) * dPlotW;
  const yOfAmp = (v: number) => dPadT + dPlotH - (Math.max(0, v) / maxAmp) * dPlotH;

  const buildTracePath = (rfGrid: number[], vals: number[]) => {
    return rfGrid.map((rf, i) => `${i === 0 ? 'M' : 'L'}${xOfRf(rf).toFixed(1)},${yOfAmp(vals[i]).toFixed(1)}`).join(' ');
  };

  // Side-by-side aligned strip SVG geometry
  const stripSlotW = 64;
  const sPadL = 36;
  const sPadR = 12;
  const sPadT = 20;
  const sPadB = 34;
  const sPlotH = 186;
  const sW = Math.max(220, sPadL + Math.max(1, displaySlots.length) * stripSlotW + sPadR);
  const sH = sPadT + sPlotH + sPadB;
  const yOfStripRf = (rf: number) => sPadT + sPlotH * (1 - Math.max(0, Math.min(1, rf)));

  const isSelectedPinned = Boolean(
    selectedSlot && pinnedSlots.some((p) => p.key === selectedSlot.key)
  );

  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
            Lane-to-Lane Comparator &amp; {showMeasured ? 'Measured' : 'Reconstructed'} Densitogram
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
            {pinnedSlots.length > 0
              ? `Comparing ${pinnedSlots.length} pinned lane${pinnedSlots.length === 1 ? '' : 's'} with aligned Rf tie-lines and Gaussian peak overlays`
              : 'Showing active well (pin up to 6 lanes from one or multiple plates to compare directly)'}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {allMeasured && (
            <div
              className="seg sm"
              title="Measured: the lane's real densitogram from the photo (in the export). From spots: a smooth curve drawn from the picked spot list."
            >
              <button type="button" className={showMeasured ? 'on' : ''} onClick={() => setTraceSource('measured')}>
                Measured
              </button>
              <button type="button" className={!showMeasured ? 'on' : ''} onClick={() => setTraceSource('spots')}>
                From spots
              </button>
            </div>
          )}
          {canLineUp && (
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--fg2)' }}
              title="Shift Plate B's lanes onto Plate A's Rf scale using the plate line-up"
            >
              <input type="checkbox" checked={lineUpOn} onChange={(e) => setLineUpOn(e.target.checked)} />
              Line up Plate B
            </label>
          )}
          {selectedSlot && !isSelectedPinned && pinnedSlots.length < 6 && (
            <button
              type="button"
              className="btn sm pri"
              onClick={() => onPinSlot(selectedSlot.datasetId, selectedSlot.containerId)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
            >
              <Pin size={12} />
              Pin {selectedSlot.well}
            </button>
          )}
          {compareSameWellSlot &&
            !pinnedSlots.some((p) => p.key === compareSameWellSlot.key) &&
            pinnedSlots.length < 6 && (
              <button
                type="button"
                className="btn sm"
                onClick={() => onPinSlot(compareSameWellSlot.datasetId, compareSameWellSlot.containerId)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
              >
                <Plus size={12} />
                Pin {compareSameWellSlot.well} (Plate B)
              </button>
            )}
          {pinnedSlots.length > 0 && (
            <button
              type="button"
              className="btn sm"
              onClick={onClearPins}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              <Trash2 size={12} />
              Clear Pins
            </button>
          )}
          {displaySlots.length > 0 && (
            <ChartExportBar
              svgRef={densiSvgRef}
              compact
              filename={`TLC_Densitogram_${displaySlots.map((s) => s.well).join('_')}`}
              title={`TLC Densitogram Overlay (${displaySlots.map((s) => s.well).join(' vs ')})`}
              subtitle={displaySlots.map((s) => `${s.well} · ${s.datasetLabel}`).join(' | ')}
              interactiveSpec={(): InteractiveChartSpec => ({
                kind: 'line',
                title: `TLC Densitogram Overlay (${displaySlots.map((s) => s.well).join(' vs ')})`,
                subtitle: displaySlots.map((s) => `${s.well} (${s.datasetLabel})`).join(' · '),
                xLabel: 'Retention Factor (Rf)',
                yLabel: 'Relative Spot Intensity',
                xMin: 0,
                xMax: 1,
                yMin: 0,
                yMax: maxAmp,
                xDecimals: 3,
                yDecimals: 3,
                vLines: referenceBands.map((b) => ({
                  value: b.rf,
                  label: b.label,
                  color: b.role === 'sm' ? '#d97706' : '#0d9488',
                  dashed: true,
                })),
                series: densitograms.map((d, idx) => ({
                  name: `${d.slot.well} (${d.slot.datasetLabel})`,
                  color: LANE_PALETTE[idx % LANE_PALETTE.length],
                  fillOpacity: 0.08,
                  points: d.trace.rfGrid.map((rf, i) => ({ x: rf, y: d.trace.total[i] })),
                })),
              })}
            />
          )}
        </div>
      </div>

      {displaySlots.length === 0 ? (
        <div style={{ padding: '24px 12px', textAlign: 'center', fontSize: 12.5, color: 'var(--mut)' }}>
          Select a well on the plate map or virtual TLC strip to inspect its spots and densitogram.
        </div>
      ) : (
        <>
          {/* Active Lane Legend Row (Unboxed typography with color swatch + remove button) */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 14,
              fontSize: 12,
              paddingBottom: 8,
              borderBottom: '1px solid var(--line2)',
            }}
          >
            {displaySlots.map((slot, idx) => {
              const col = LANE_PALETTE[idx % LANE_PALETTE.length];
              const isPinned = pinnedSlots.some((p) => p.key === slot.key);
              return (
                <div
                  key={slot.key}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--fg)' }}
                >
                  <i style={{ width: 12, height: 3, borderRadius: 2, background: col, display: 'inline-block' }} />
                  <strong className="mono">{slot.well}</strong>
                  <span style={{ color: 'var(--mut)', fontSize: 11 }}>{slot.datasetLabel}</span>
                  <span className="mono" style={{ color: 'var(--fg2)', fontSize: 11 }}>
                    · {slot.analyzed.outcomeLabel} ({slot.analyzed.newProductSharePct}% new)
                  </span>
                  {isPinned && (
                    <button
                      type="button"
                      onClick={() => onUnpinKey(slot.key)}
                      title={`Unpin ${slot.well}`}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--mut)',
                        padding: '0 3px',
                        fontSize: 12,
                        lineHeight: 1,
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* Two-Column Visual Comparison: Left Enlarged Aligned Strips | Right Overlaid Densitogram */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(220px, 0.9fr) minmax(300px, 1.4fr)',
              gap: 14,
              alignItems: 'stretch',
            }}
          >
            {/* Left: Side-by-Side Enlarged Lanes with Rf Alignment Tie-Lines */}
            <div style={{ overflowX: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                <span style={{ fontSize: 10.5, fontWeight: 600, color: 'var(--mut)' }}>Aligned Lane Strips</span>
                <ChartExportBar
                  svgRef={stripSvgRef}
                  compact
                  filename={`TLC_Lane_Strips_${displaySlots.map((s) => s.well).join('_')}`}
                  title={`Aligned TLC Lane Strips (${displaySlots.map((s) => s.well).join(' vs ')})`}
                />
              </div>
              <svg
                ref={stripSvgRef}
                width={sW}
                height={sH}
                viewBox={`0 0 ${sW} ${sH}`}
                style={{ width: '100%', height: 'auto', display: 'block' }}
              >
                <rect
                  x={sPadL}
                  y={sPadT}
                  width={sW - sPadL - sPadR}
                  height={sPlotH}
                  fill="var(--soft)"
                  fillOpacity="0.45"
                  stroke="var(--line)"
                />

                {/* Reference Corridors */}
                {referenceBands.map((b) => {
                  const col = b.role === 'sm' ? '#d97706' : '#0d9488';
                  const yT = yOfStripRf(Math.min(1, b.rf + rfTolerance));
                  const yB = yOfStripRf(Math.max(0, b.rf - rfTolerance));
                  return (
                    <rect
                      key={b.id}
                      x={sPadL}
                      y={yT}
                      width={sW - sPadL - sPadR}
                      height={Math.max(2, yB - yT)}
                      fill={col}
                      fillOpacity="0.12"
                    />
                  );
                })}

                {[0, 0.25, 0.5, 0.75, 1].map((t) => (
                  <g key={t}>
                    <line
                      x1={sPadL}
                      y1={yOfStripRf(t)}
                      x2={sW - sPadR}
                      y2={yOfStripRf(t)}
                      stroke="var(--line)"
                      strokeDasharray={t === 0 || t === 1 ? undefined : '2 3'}
                    />
                    <text
                      x={sPadL - 5}
                      y={yOfStripRf(t) + 3}
                      textAnchor="end"
                      fontSize="9.5"
                      fill="var(--mut)"
                      fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                    >
                      {t.toFixed(2)}
                    </text>
                  </g>
                ))}

                {/* Tie-lines connecting matching Rf spots between adjacent lanes */}
                {displaySlots.slice(0, -1).map((leftSlot, idx) => {
                  const rightSlot = displaySlots[idx + 1];
                  const x1 = sPadL + idx * stripSlotW + stripSlotW / 2;
                  const x2 = sPadL + (idx + 1) * stripSlotW + stripSlotW / 2;
                  return leftSlot.analyzed.spots.map((spL, li) => {
                    const matchR = rightSlot.analyzed.spots.find(
                      (spR) => Math.abs(spR.rf - spL.rf) <= rfTolerance
                    );
                    if (!matchR) return null;
                    return (
                      <line
                        key={`tie_${idx}_${li}`}
                        x1={x1}
                        y1={yOfStripRf(spL.rf)}
                        x2={x2}
                        y2={yOfStripRf(matchR.rf)}
                        stroke={roleColor(spL.role)}
                        strokeWidth="1.1"
                        strokeDasharray="3 2"
                        opacity="0.55"
                      />
                    );
                  });
                })}

                {/* Individual Enlarged Lanes */}
                {displaySlots.map((slot, idx) => {
                  const cx = sPadL + idx * stripSlotW + stripSlotW / 2;
                  const traceColor = LANE_PALETTE[idx % LANE_PALETTE.length];
                  return (
                    <g key={slot.key}>
                      <line
                        x1={cx}
                        y1={sPadT}
                        x2={cx}
                        y2={sPadT + sPlotH}
                        stroke="var(--line)"
                        strokeWidth="0.8"
                      />
                      {slot.analyzed.spots.map((sp, sIdx) => {
                        const cy = yOfStripRf(sp.rf);
                        const rx = Math.max(5.5, Math.min(13, 6.5 + sp.strength * 6.5));
                        const ry = rx * 0.68;
                        const fill = colorMode === 'role' ? roleColor(sp.role) : channelColor(sp.channel);
                        return (
                          <g key={`${slot.key}_sp_${sIdx}`}>
                            <ellipse
                              cx={cx}
                              cy={cy}
                              rx={rx}
                              ry={ry}
                              fill={fill}
                              fillOpacity={Math.max(0.35, Math.min(0.92, 0.35 + sp.strength * 0.58))}
                              stroke={fill}
                              strokeWidth="1"
                            />
                            <text
                              x={cx + rx + 3}
                              y={cy + 3}
                              fontSize="8.5"
                              fill="var(--fg2)"
                              fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                            >
                              {sp.rf.toFixed(2)}
                            </text>
                          </g>
                        );
                      })}
                      {/* Color indicator bar + Well label */}
                      <rect x={cx - 14} y={sPadT + sPlotH + 4} width={28} height={3} rx={1.5} fill={traceColor} />
                      <text
                        x={cx}
                        y={sPadT + sPlotH + 18}
                        textAnchor="middle"
                        fontSize="10.5"
                        fontWeight="700"
                        fill="var(--fg)"
                        fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                      >
                        {slot.well}
                      </text>
                      <text
                        x={cx}
                        y={sPadT + sPlotH + 29}
                        textAnchor="middle"
                        fontSize="8.5"
                        fill="var(--mut)"
                      >
                        P{slot.analyzed.lane.laneId >= 0 ? slot.datasetLabel.slice(0, 8) : ''}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>

            {/* Right: Overlaid Gaussian Synthetic Densitogram */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <svg
                ref={densiSvgRef}
                viewBox={`0 0 ${dW} ${dH}`}
                style={{ width: '100%', height: 'auto', display: 'block', cursor: 'crosshair' }}
                onMouseMove={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const relX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * dW;
                  if (relX < dPadL || relX > dW - dPadR) {
                    setHoverRf(null);
                    return;
                  }
                  setHoverRf(Math.max(0, Math.min(1, (relX - dPadL) / dPlotW)));
                }}
                onMouseLeave={() => setHoverRf(null)}
              >
                <rect
                  x={dPadL}
                  y={dPadT}
                  width={dPlotW}
                  height={dPlotH}
                  fill="var(--panel)"
                  stroke="var(--line)"
                />

                {/* Reference Band Corridors */}
                {referenceBands.map((b) => {
                  const col = b.role === 'sm' ? '#d97706' : '#0d9488';
                  const x1 = xOfRf(Math.max(0, b.rf - rfTolerance));
                  const x2 = xOfRf(Math.min(1, b.rf + rfTolerance));
                  return (
                    <g key={b.id}>
                      <rect x={x1} y={dPadT} width={Math.max(2, x2 - x1)} height={dPlotH} fill={col} fillOpacity="0.11" />
                      <line
                        x1={xOfRf(b.rf)}
                        y1={dPadT}
                        x2={xOfRf(b.rf)}
                        y2={dPadT + dPlotH}
                        stroke={col}
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                    </g>
                  );
                })}

                {/* Gridlines */}
                {[0, 0.2, 0.4, 0.6, 0.8, 1.0].map((t) => (
                  <g key={t}>
                    <line
                      x1={xOfRf(t)}
                      y1={dPadT}
                      x2={xOfRf(t)}
                      y2={dPadT + dPlotH}
                      stroke="var(--line2)"
                    />
                    <text
                      x={xOfRf(t)}
                      y={dPadT + dPlotH + 15}
                      textAnchor="middle"
                      fontSize="9.5"
                      fill="var(--mut)"
                      fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                    >
                      {t.toFixed(1)}
                    </text>
                  </g>
                ))}

                {/* Smooth Reconstructed Traces */}
                {densitograms.map((d, idx) => {
                  const col = LANE_PALETTE[idx % LANE_PALETTE.length];
                  const pathD = buildTracePath(d.trace.rfGrid, d.trace.total);
                  return (
                    <g key={d.slot.key}>
                      {idx === 0 && (
                        <path
                          d={`${pathD} L${xOfRf(1).toFixed(1)},${yOfAmp(0).toFixed(1)} L${xOfRf(0).toFixed(1)},${yOfAmp(0).toFixed(1)} Z`}
                          fill={col}
                          fillOpacity="0.08"
                        />
                      )}
                      <path
                        d={pathD}
                        fill="none"
                        stroke={col}
                        strokeWidth={idx === 0 ? '2.1' : '1.8'}
                        strokeDasharray={idx >= 2 ? '5 3' : undefined}
                      />
                    </g>
                  );
                })}

                {/* Interactive Crosshair */}
                {hoverRf != null && (
                  <g>
                    <line
                      x1={xOfRf(hoverRf)}
                      y1={dPadT}
                      x2={xOfRf(hoverRf)}
                      y2={dPadT + dPlotH}
                      stroke="var(--fg)"
                      strokeWidth="1"
                      opacity="0.35"
                    />
                    <text
                      x={Math.min(dW - dPadR - 48, xOfRf(hoverRf) + 5)}
                      y={dPadT + 12}
                      fontSize="9.5"
                      fontWeight="700"
                      fill="var(--fg)"
                      fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                    >
                      Rf {hoverRf.toFixed(2)}
                    </text>
                  </g>
                )}

                <text
                  x={dPadL + dPlotW / 2}
                  y={dH - 4}
                  textAnchor="middle"
                  fontSize="10"
                  fill="var(--mut)"
                >
                  Retention Factor (Rf · Origin 0.0 → Front 1.0)
                </text>
                <text
                  x={12}
                  y={dPadT + dPlotH / 2}
                  textAnchor="middle"
                  fontSize="10"
                  fill="var(--mut)"
                  transform={`rotate(-90 12 ${dPadT + dPlotH / 2})`}
                >
                  Signal
                </text>
              </svg>

              {/* Selected Well Spot Breakdown Table */}
              {displaySlots[0] && displaySlots[0].analyzed.spots.length > 0 && (
                <div style={{ overflowX: 'auto', marginTop: 2 }}>
                  <table className="tbl" style={{ fontSize: 11, margin: 0 }}>
                    <thead>
                      <tr>
                        <th>Spot Rf</th>
                        <th>Role</th>
                        <th>Area</th>
                        <th>Str</th>
                        <th>Channel</th>
                        <th>Calibrate</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displaySlots[0].analyzed.spots.map((sp, i) => (
                        <tr key={i}>
                          <td className="mono" style={{ fontWeight: 700 }}>{sp.rf.toFixed(3)}</td>
                          <td style={{ color: roleColor(sp.role), fontWeight: 600 }}>{roleLabel(sp.role)}</td>
                          <td className="mono">{sp.areaPct != null ? `${sp.areaPct}%` : `${Math.round(sp.weight * 100)}%`}</td>
                          <td className="mono">{sp.strength.toFixed(2)}</td>
                          <td className="mono">{sp.channels.join('+')}</td>
                          <td>
                            <div style={{ display: 'inline-flex', gap: 4 }}>
                              <button
                                type="button"
                                className="btn sm"
                                style={{ height: 21, padding: '0 6px', fontSize: 10 }}
                                onClick={() => onQuickAddBand(sp.rf, 'sm')}
                              >
                                + SM
                              </button>
                              <button
                                type="button"
                                className="btn sm"
                                style={{ height: 21, padding: '0 6px', fontSize: 10 }}
                                onClick={() => onQuickAddBand(sp.rf, 'target')}
                              >
                                + Target
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          {/* Quantitative Pairwise Comparison Summary (when ≥2 lanes compared) */}
          {pairwise.length > 0 && (
            <div style={{ borderTop: '1px solid var(--line2)', paddingTop: 10 }}>
              <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--fg)', marginBottom: 6 }}>
                Pairwise Similarity vs. Anchor ({displaySlots[0].well} · {displaySlots[0].datasetLabel})
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="tbl" style={{ fontSize: 11.5, margin: 0 }}>
                  <thead>
                    <tr>
                      <th>Compared Lane</th>
                      <th>Chromatogram Similarity</th>
                      <th>Shared Spots (ΔRf)</th>
                      <th>New Only in Target</th>
                      <th>Lost vs. Anchor</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pairwise.map((pw, idx) => (
                      <tr key={idx}>
                        <td className="mono" style={{ fontWeight: 600 }}>{pw.labelB}</td>
                        <td className="mono" style={{ fontWeight: 700, color: pw.similarityPct >= 80 ? 'var(--ok)' : 'var(--fg)' }}>
                          {pw.similarityPct.toFixed(1)}%
                        </td>
                        <td className="mono">
                          {pw.sharedPairs.length > 0
                            ? pw.sharedPairs
                                .map((p) => `${p.spotB.rf.toFixed(2)} (${p.deltaRf >= 0 ? '+' : ''}${p.deltaRf.toFixed(2)})`)
                                .join(', ')
                            : 'None'}
                        </td>
                        <td className="mono" style={{ color: '#059669' }}>
                          {pw.onlyInB.length > 0 ? pw.onlyInB.map((s) => s.rf.toFixed(2)).join(', ') : '—'}
                        </td>
                        <td className="mono" style={{ color: '#d97706' }}>
                          {pw.onlyInA.length > 0 ? pw.onlyInA.map((s) => s.rf.toFixed(2)).join(', ') : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

// ============================================================================
// 4. PLATE-WIDE Rf BAND CLUSTERS & CONDITION DOSE-RESPONSE TREND PLOT
// ============================================================================

interface RfClusterAndTrendProps {
  analysisA: PlateAnalysisResult;
  analysisB: PlateAnalysisResult | null;
  onQuickAddBand: (rf: number, role: 'sm' | 'target') => void;
  onSelectWell: (containerId: number) => void;
}

export const RfClusterAndTrendStage: React.FC<RfClusterAndTrendProps> = ({
  analysisA,
  analysisB,
  onQuickAddBand,
  onSelectWell,
}) => {
  const reagentCodes = analysisA.dataset.reagentCodes;
  const [selectedReagent, setSelectedReagent] = useState<string>(() => reagentCodes[0] || '');
  const [yMetric, setYMetric] = useState<'newPct' | 'primaryRf' | 'spotCount'>('newPct');
  const [hoveredPt, setHoveredPt] = useState<{
    well: string;
    plate: string;
    xVal: number;
    yVal: number;
    outcome: string;
  } | null>(null);
  const trendSvgRef = useRef<SVGSVGElement | null>(null);

  const activeReagent = reagentCodes.includes(selectedReagent) ? selectedReagent : reagentCodes[0] || '';
  const reagentDisplayName =
    activeReagent && analysisA.dataset.reagentNames[activeReagent]
      ? `${activeReagent} · ${analysisA.dataset.reagentNames[activeReagent]}`
      : activeReagent;

  // Build scatter points for Plate A (and Plate B if present)
  const scatterData = useMemo(() => {
    if (!activeReagent) return { ptsA: [], ptsB: [], minX: 0, maxX: 1, maxY: 100 };
    const extract = (an: PlateAnalysisResult) =>
      an.lanes
        .filter((l) => l.outcome !== 'empty' && l.lane.reagents[activeReagent] != null)
        .map((l) => ({
          containerId: l.lane.containerId,
          well: l.lane.well,
          x: l.lane.reagents[activeReagent],
          y:
            yMetric === 'newPct'
              ? l.newProductSharePct
              : yMetric === 'primaryRf'
              ? l.primaryRf ?? 0
              : l.spots.length,
          outcome: l.outcomeLabel,
        }));

    const ptsA = extract(analysisA);
    const ptsB = analysisB ? extract(analysisB) : [];
    const allX = [...ptsA, ...ptsB].map((p) => p.x);
    const minX = allX.length ? Math.min(...allX) : 0;
    const maxX = allX.length ? Math.max(...allX) : 1;
    const maxY =
      yMetric === 'newPct'
        ? 100
        : yMetric === 'primaryRf'
        ? 1.0
        : Math.max(4, ...[...ptsA, ...ptsB].map((p) => p.y));

    return { ptsA, ptsB, minX, maxX: maxX === minX ? minX + 1 : maxX, maxY };
  }, [analysisA, analysisB, activeReagent, yMetric]);

  // Compute bin averages per distinct X concentration so the trend line is crystal-clear
  const buildMeanTrend = (pts: Array<{ x: number; y: number }>) => {
    const map = new Map<number, { sum: number; cnt: number }>();
    for (const p of pts) {
      const k = Math.round(p.x * 100) / 100;
      const cur = map.get(k) || { sum: 0, cnt: 0 };
      cur.sum += p.y;
      cur.cnt += 1;
      map.set(k, cur);
    }
    return Array.from(map.entries())
      .map(([x, v]) => ({ x, y: v.sum / v.cnt }))
      .sort((a, b) => a.x - b.x);
  };

  const trendA = useMemo(() => buildMeanTrend(scatterData.ptsA), [scatterData.ptsA]);
  const trendB = useMemo(() => buildMeanTrend(scatterData.ptsB), [scatterData.ptsB]);

  const tW = 480;
  const tH = 210;
  const tPadL = 44;
  const tPadR = 16;
  const tPadT = 16;
  const tPadB = 34;
  const tPlotW = tW - tPadL - tPadR;
  const tPlotH = tH - tPadT - tPadB;

  const xOfConc = (x: number) =>
    tPadL + ((x - scatterData.minX) / Math.max(1e-6, scatterData.maxX - scatterData.minX)) * tPlotW;
  const yOfVal = (y: number) => tPadT + tPlotH - (Math.max(0, y) / Math.max(1e-6, scatterData.maxY)) * tPlotH;

  const maxClusterWells = Math.max(1, ...analysisA.clusters.map((c) => c.wellCount));

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
        gap: 14,
        alignItems: 'start',
      }}
    >
      {/* Left: Plate-wide Rf Band Clusters */}
      <div className="card" style={{ padding: 14 }}>
        <div style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--fg)' }}>
            Recurring Rf Species Across Plate
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
            Spots clustered by Rf across all wells — mark recurring SM or Target Product bands in one click
          </div>
        </div>

        {analysisA.clusters.length === 0 ? (
          <div style={{ padding: 16, fontSize: 12, color: 'var(--mut)', textAlign: 'center' }}>
            No spots above the current strength threshold.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {analysisA.clusters.slice(0, 8).map((cl: RfCluster) => {
              const barPct = Math.round((cl.wellCount / maxClusterWells) * 100);
              const col = roleColor(cl.roleHint);
              return (
                <div
                  key={cl.id}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '64px 1fr 122px',
                    alignItems: 'center',
                    gap: 10,
                    padding: '6px 0',
                    borderBottom: '1px solid var(--line2)',
                    fontSize: 11.5,
                  }}
                >
                  <div>
                    <div className="mono" style={{ fontWeight: 700, color: 'var(--fg)', fontSize: 12.5 }}>
                      Rf {cl.meanRf.toFixed(2)}
                    </div>
                    <div className="mono" style={{ fontSize: 10, color: 'var(--mut)' }}>
                      {cl.channels.join('+')}
                    </div>
                  </div>

                  <div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: 11,
                        marginBottom: 3,
                      }}
                    >
                      <span style={{ color: col, fontWeight: 600 }}>{roleLabel(cl.roleHint)}</span>
                      <span className="mono" style={{ color: 'var(--fg2)' }}>
                        {cl.wellCount} well{cl.wellCount === 1 ? '' : 's'} · str {cl.meanStrength.toFixed(2)}
                      </span>
                    </div>
                    <div
                      style={{
                        height: 6,
                        borderRadius: 3,
                        background: 'var(--soft)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${barPct}%`,
                          height: '100%',
                          background: col,
                          opacity: 0.8,
                        }}
                      />
                    </div>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
                    <button
                      type="button"
                      className="btn sm"
                      style={{ height: 24, padding: '0 7px', fontSize: 10.5 }}
                      onClick={() => onQuickAddBand(cl.meanRf, 'sm')}
                      title={`Mark Rf ${cl.meanRf.toFixed(2)} as Starting Material`}
                    >
                      Set SM
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      style={{ height: 24, padding: '0 7px', fontSize: 10.5 }}
                      onClick={() => onQuickAddBand(cl.meanRf, 'target')}
                      title={`Mark Rf ${cl.meanRf.toFixed(2)} as Target Product`}
                    >
                      Target
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Right: Reagent Concentration / Condition Response Trend */}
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
              Condition &amp; Concentration Trend
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>
              {reagentCodes.length > 0
                ? 'Mean response curves across reagent concentrations (click any dot to inspect well)'
                : 'Export TLC data with a recipe loaded to plot reagent concentration trends'}
            </div>
          </div>

          {reagentCodes.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <select
                value={activeReagent}
                onChange={(e) => setSelectedReagent(e.target.value)}
                style={{
                  height: 26,
                  padding: '0 6px',
                  borderRadius: 5,
                  border: '1px solid var(--line)',
                  background: 'var(--panel)',
                  color: 'var(--fg)',
                  fontSize: 11.5,
                }}
              >
                {reagentCodes.map((c) => (
                  <option key={c} value={c}>
                    {analysisA.dataset.reagentNames[c] ? `${c} (${analysisA.dataset.reagentNames[c]})` : `${c} (mM)`}
                  </option>
                ))}
              </select>

              <div className="seg sm">
                <button
                  type="button"
                  className={yMetric === 'newPct' ? 'on' : ''}
                  onClick={() => setYMetric('newPct')}
                >
                  New %
                </button>
                <button
                  type="button"
                  className={yMetric === 'primaryRf' ? 'on' : ''}
                  onClick={() => setYMetric('primaryRf')}
                >
                  Primary Rf
                </button>
                <button
                  type="button"
                  className={yMetric === 'spotCount' ? 'on' : ''}
                  onClick={() => setYMetric('spotCount')}
                >
                  Spots
                </button>
              </div>

              <ChartExportBar
                svgRef={trendSvgRef}
                compact
                filename={`TLC_Trend_${activeReagent}_${yMetric}`}
                title={`TLC Condition Trend: ${reagentDisplayName}`}
                subtitle={
                  yMetric === 'newPct'
                    ? 'New Product Share (%)'
                    : yMetric === 'primaryRf'
                    ? 'Primary Spot Rf'
                    : 'Spot Count per Well'
                }
                interactiveSpec={(): InteractiveChartSpec => ({
                  kind: 'scatter',
                  title: `TLC Condition Trend: ${reagentDisplayName}`,
                  subtitle: `${analysisA.dataset.label}${analysisB ? ` vs ${analysisB.dataset.label}` : ''}`,
                  xLabel: `${reagentDisplayName} (mM)`,
                  yLabel:
                    yMetric === 'newPct'
                      ? 'New Product Share (%)'
                      : yMetric === 'primaryRf'
                      ? 'Primary Spot Rf'
                      : 'Spot Count',
                  xMin: scatterData.minX,
                  xMax: scatterData.maxX,
                  yMin: 0,
                  yMax: scatterData.maxY,
                  xDecimals: 1,
                  yDecimals: yMetric === 'primaryRf' ? 3 : 1,
                  trendLine: trendA,
                  points: [
                    ...scatterData.ptsA.map((p) => ({
                      x: p.x,
                      y: p.y,
                      label: `${p.well} (${analysisA.dataset.label})`,
                      detail: p.outcome,
                      color: '#2563eb',
                    })),
                    ...scatterData.ptsB.map((p) => ({
                      x: p.x,
                      y: p.y,
                      label: `${p.well} (${analysisB?.dataset.label || 'Plate B'})`,
                      detail: p.outcome,
                      color: '#d97706',
                    })),
                  ],
                })}
              />
            </div>
          )}
        </div>

        {reagentCodes.length === 0 ? (
          <div style={{ padding: '26px 12px', textAlign: 'center', fontSize: 12, color: 'var(--mut)' }}>
            No reagent concentration columns (`A_mM`, `B_mM`, …) were found in this TLC export.
          </div>
        ) : (
          <>
            <svg ref={trendSvgRef} viewBox={`0 0 ${tW} ${tH}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
              <rect
                x={tPadL}
                y={tPadT}
                width={tPlotW}
                height={tPlotH}
                fill="var(--panel)"
                stroke="var(--line)"
              />

              {/* Horizontal Gridlines */}
              {[0, 0.25, 0.5, 0.75, 1].map((f) => {
                const v = scatterData.maxY * f;
                const y = yOfVal(v);
                return (
                  <g key={f}>
                    <line x1={tPadL} y1={y} x2={tW - tPadR} y2={y} stroke="var(--line2)" />
                    <text
                      x={tPadL - 6}
                      y={y + 3}
                      textAnchor="end"
                      fontSize="9.5"
                      fill="var(--mut)"
                      fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                    >
                      {yMetric === 'primaryRf' ? v.toFixed(2) : Math.round(v)}
                    </text>
                  </g>
                );
              })}

              {/* X-axis Min / Mid / Max */}
              {[0, 0.5, 1].map((f) => {
                const xv = scatterData.minX + (scatterData.maxX - scatterData.minX) * f;
                const x = xOfConc(xv);
                return (
                  <text
                    key={f}
                    x={x}
                    y={tPadT + tPlotH + 14}
                    textAnchor="middle"
                    fontSize="9.5"
                    fill="var(--mut)"
                    fontFamily="'IBM Plex Mono', ui-monospace, monospace"
                  >
                    {xv.toFixed(xv >= 10 ? 0 : 1)}
                  </text>
                );
              })}

              {/* Mean Trend Lines */}
              {trendA.length > 1 && (
                <polyline
                  fill="none"
                  stroke="#2563eb"
                  strokeWidth="2"
                  points={trendA.map((p) => `${xOfConc(p.x).toFixed(1)},${yOfVal(p.y).toFixed(1)}`).join(' ')}
                />
              )}
              {trendB.length > 1 && (
                <polyline
                  fill="none"
                  stroke="#059669"
                  strokeWidth="2"
                  strokeDasharray="5 3"
                  points={trendB.map((p) => `${xOfConc(p.x).toFixed(1)},${yOfVal(p.y).toFixed(1)}`).join(' ')}
                />
              )}

              {/* Scatter Points Plate A */}
              {scatterData.ptsA.map((p) => (
                <circle
                  key={`ta_${p.containerId}`}
                  cx={xOfConc(p.x)}
                  cy={yOfVal(p.y)}
                  r="4"
                  fill="#2563eb"
                  fillOpacity="0.6"
                  stroke="var(--panel)"
                  strokeWidth="1"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectWell(p.containerId)}
                  onMouseEnter={() =>
                    setHoveredPt({
                      well: p.well,
                      plate: analysisA.dataset.label,
                      xVal: p.x,
                      yVal: p.y,
                      outcome: p.outcome,
                    })
                  }
                  onMouseLeave={() => setHoveredPt(null)}
                />
              ))}

              {/* Scatter Points Plate B */}
              {scatterData.ptsB.map((p) => (
                <circle
                  key={`tb_${p.containerId}`}
                  cx={xOfConc(p.x)}
                  cy={yOfVal(p.y)}
                  r="4"
                  fill="#059669"
                  fillOpacity="0.65"
                  stroke="var(--panel)"
                  strokeWidth="1"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectWell(p.containerId)}
                  onMouseEnter={() =>
                    setHoveredPt({
                      well: p.well,
                      plate: analysisB?.dataset.label || 'Plate B',
                      xVal: p.x,
                      yVal: p.y,
                      outcome: p.outcome,
                    })
                  }
                  onMouseLeave={() => setHoveredPt(null)}
                />
              ))}

              <text
                x={tPadL + tPlotW / 2}
                y={tH - 4}
                textAnchor="middle"
                fontSize="10"
                fill="var(--mut)"
              >
                {reagentDisplayName} Concentration (mM)
              </text>
            </svg>

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                fontSize: 11,
                color: 'var(--mut)',
                marginTop: 4,
              }}
            >
              <div style={{ display: 'flex', gap: 12 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <i style={{ width: 12, height: 2, background: '#2563eb', display: 'inline-block' }} />
                  {analysisA.dataset.label}
                </span>
                {analysisB && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <i style={{ width: 12, height: 0, borderTop: '2px dashed #059669', display: 'inline-block' }} />
                    {analysisB.dataset.label}
                  </span>
                )}
              </div>
              {hoveredPt && (
                <span className="mono" style={{ color: 'var(--fg)' }}>
                  <strong>{hoveredPt.well}</strong> · {hoveredPt.xVal} mM ·{' '}
                  {yMetric === 'newPct'
                    ? `${hoveredPt.yVal}% new`
                    : yMetric === 'primaryRf'
                    ? `Rf ${hoveredPt.yVal.toFixed(2)}`
                    : `${hoveredPt.yVal} spots`}{' '}
                  ({hoveredPt.outcome})
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

import React, { useMemo, useRef, useState } from 'react';
import { ArrowRight, FolderOpen, RotateCcw } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  analyzeTlcDataset,
  evaluatePlateReproducibility,
  restrictDatasetChannels,
  type TlcChannelNorm,
  type TlcPlateDataset,
} from '../../engine/tlcAnalysisPipeline';
import { TlcChannelTicks } from './TlcChannelPicker';
import {
  buildFolderPlate,
  folderPlatePicture,
  scanFolder,
  type FolderPlate,
  type FolderScan,
  type HalfLines,
} from '../../engine/tlcFolderCompare';
import { buildReproFigureData, matchColor, similaritySummaries } from '../../engine/tlcReproFigures';
import { TlcReproFiguresCard } from './TlcReproFiguresCard';

const METHODS = ['mean', 'max', 'savgol4_25max', 'savgol4_25middle', 'savgol_automiddle', 'sides_2px'];

interface Side {
  name: string;
  scan: FolderScan | null;
  lines: [HalfLines | null, HalfLines | null];
  fileCount: number;
}

const emptySide = (): Side => ({ name: '', scan: null, lines: [null, null], fileCount: 0 });

/** Reads the densitogram CSVs (and any lane config) of a picked folder. */
async function readFolderFiles(list: FileList): Promise<{ files: Array<{ name: string; text: string }>; folder: string }> {
  const picked = Array.from(list).filter(
    (f) => /lane_\d+_densitogram\.csv$/i.test(f.name) || /lane_config.*\.csv$/i.test(f.name)
  );
  const files = await Promise.all(picked.map(async (f) => ({ name: f.name, text: await f.text() })));
  const rel = (list[0] as File & { webkitRelativePath?: string })?.webkitRelativePath || '';
  const parts = rel.split('/').filter(Boolean);
  return { files, folder: parts.length > 1 ? parts[parts.length - 2] : parts[0] || 'folder' };
}

/**
 * Compare two plates straight from two densitogram folders (get_lanes.py output). The app finds the
 * origin and solvent front on the curves; the user checks them on a picture of each plate rebuilt
 * from its curves and drags a line where needed. The comparison then uses the same scores and slide
 * figures as the Reproducibility view.
 */
export const TlcFolderComparePanel: React.FC<{
  onOpenInReproducibility: (a: TlcPlateDataset, b: TlcPlateDataset) => void;
  /** Channels left out of the comparison (shared with the Reproducibility view). */
  excludedChannels: TlcChannelNorm[];
  onExcludedChannels: (next: TlcChannelNorm[]) => void;
}> = ({ onOpenInReproducibility, excludedChannels, onExcludedChannels }) => {
  const { toast } = useApp();
  const [sides, setSides] = useState<[Side, Side]>([emptySide(), emptySide()]);
  const [busy, setBusy] = useState<number | null>(null);
  const inputs = [useRef<HTMLInputElement | null>(null), useRef<HTMLInputElement | null>(null)];


  const load = async (idx: 0 | 1, list: FileList | null) => {
    if (!list?.length) return;
    setBusy(idx);
    try {
      const { files, folder } = await readFolderFiles(list);
      if (!files.some((f) => /densitogram/i.test(f.name))) {
        toast('No lane_<n>_densitogram.csv files found in the selected folder.');
        return;
      }
      const method = METHODS.includes(folder) ? folder : 'mean';
      // Let the busy state paint before the (blocking) scan.
      await new Promise((r) => setTimeout(r, 30));
      const scan = scanFolder(files, method);
      const rel = (list[0] as File & { webkitRelativePath?: string })?.webkitRelativePath || '';
      const top = rel.split('/').filter(Boolean)[0] || folder;
      setSides((prev) => {
        const next = [...prev] as [Side, Side];
        next[idx] = { name: METHODS.includes(top) ? `Plate ${idx ? 'B' : 'A'}` : top, scan, lines: [null, null], fileCount: files.length };
        return next;
      });
      toast(`Plate ${idx ? 'B' : 'A'}: ${scan.lanes.length} lanes read (${method}). Check the origin and front lines.`);
    } catch (err: any) {
      toast('Could not read the folder: ' + (err?.message || err));
    } finally {
      setBusy(null);
    }
  };

  const plates: [FolderPlate | null, FolderPlate | null] = useMemo(
    () =>
      sides.map((s, i) =>
        s.scan ? buildFolderPlate(s.scan, s.name || `Plate ${i ? 'B' : 'A'}`, { lines: s.lines }) : null
      ) as [FolderPlate | null, FolderPlate | null],
    [sides]
  );

  const presentChannels = useMemo(() => {
    const set = new Set<TlcChannelNorm>();
    for (const p of plates) for (const c of p?.dataset.channels ?? []) set.add(c);
    return [...set];
  }, [plates]);
  const keep = useMemo(
    () => (['UV254', 'UV366', 'White'] as TlcChannelNorm[]).filter((c) => !excludedChannels.includes(c)),
    [excludedChannels]
  );

  const compare = useMemo(() => {
    const [a, b] = plates;
    if (!a || !b || !a.laneCount || !b.laneCount) return null;
    const opts = { channelMode: 'merged' as const, rfTolerance: 0.03, minStrength: 0.15, referenceBands: [] };
    const analysisA = analyzeTlcDataset(restrictDatasetChannels(a.dataset, keep), opts);
    const analysisB = analyzeTlcDataset(restrictDatasetChannels(b.dataset, keep), opts);
    const report = evaluatePlateReproducibility(analysisA, analysisB, 0.03, 'merged');
    const sums = similaritySummaries(buildReproFigureData({ report, analysisA, analysisB, channelMode: 'merged' }));
    return { analysisA, analysisB, report, sums };
  }, [plates, keep]);

  const setLines = (idx: 0 | 1, half: 0 | 1, lines: HalfLines | null) =>
    setSides((prev) => {
      const next = [...prev] as [Side, Side];
      const l = [...next[idx].lines] as Side['lines'];
      l[half] = lines;
      next[idx] = { ...next[idx], lines: l };
      return next;
    });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="card" style={{ padding: 14 }}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Densitogram Folder Comparison</div>
        <div style={{ fontSize: 12, color: 'var(--fg2)', marginBottom: 12, lineHeight: 1.5 }}>
          Pick one folder of <code>lane_&lt;n&gt;_densitogram.csv</code> files for each plate (for example{' '}
          <code>lanes\mean</code> from get_lanes.py, or <code>app_lane_densitograms\mean</code>). No photos or spot
          picking needed. The origin and solvent front are found on the curves; check them on the plate pictures
          below and drag a line if it sits in the wrong place.
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          {([0, 1] as const).map((idx) => {
            const s = sides[idx];
            const p = plates[idx];
            return (
              <div key={idx} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                <input
                  ref={(el) => {
                    inputs[idx].current = el;
                    // Folder picking needs the non-standard webkitdirectory attribute.
                    el?.setAttribute('webkitdirectory', '');
                  }}
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void load(idx, e.target.files);
                    e.target.value = '';
                  }}
                />
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 13 }}>Plate {idx ? 'B' : 'A'}</strong>
                  <button
                    type="button"
                    className={`btn sm${s.scan ? '' : ' pri'}`}
                    disabled={busy != null}
                    onClick={() => inputs[idx].current?.click()}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                  >
                    <FolderOpen size={13} /> {busy === idx ? 'Reading…' : s.scan ? 'Change Folder…' : 'Select Folder…'}
                  </button>
                  {s.scan && (
                    <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
                      Name
                      <input
                        value={s.name}
                        onChange={(e) =>
                          setSides((prev) => {
                            const next = [...prev] as [Side, Side];
                            next[idx] = { ...next[idx], name: e.target.value };
                            return next;
                          })
                        }
                        style={{ width: 150, fontSize: 12, padding: '3px 7px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--fg)' }}
                      />
                    </label>
                  )}
                </div>
                {p && s.scan && (
                  <div style={{ fontSize: 11.5, color: 'var(--fg2)', marginTop: 6 }}>
                    {p.laneCount} lanes · {s.scan.method} · channels {p.dataset.channels.join(', ') || '—'}
                    {p.skippedLanes.length ? ` · ${p.skippedLanes.length} lanes without origin/front (left out)` : ''}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {([0, 1] as const).map((idx) =>
        sides[idx].scan && plates[idx] ? (
          <PlateLinesCheck
            key={`chk${idx}`}
            title={`Plate ${idx ? 'B' : 'A'}${sides[idx].name ? `: ${sides[idx].name}` : ''}`}
            scan={sides[idx].scan!}
            plate={plates[idx]!}
            userLines={sides[idx].lines}
            onLines={(half, lines) => setLines(idx, half, lines)}
          />
        ) : null
      )}

      {compare && (
        <>
          <div className="card" style={{ padding: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
              <div style={{ fontWeight: 700, fontSize: 14 }}>Whole-densitogram similarity (median per well)</div>
              <TlcChannelTicks present={presentChannels} excluded={excludedChannels} onChange={onExcludedChannels} />
              <button
                type="button"
                className="btn sm"
                style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 5 }}
                onClick={() => onOpenInReproducibility(plates[0]!.dataset, plates[1]!.dataset)}
                title="Open both plates in the Reproducibility & Plate Diff view (well grid, overlays, line-up details)"
              >
                Open in Reproducibility View <ArrowRight size={13} />
              </button>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {compare.sums.map((s) => (
                <div
                  key={s.key}
                  style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '8px 14px', minWidth: 140 }}
                >
                  <div style={{ fontSize: 12, color: 'var(--fg2)' }}>{s.label}</div>
                  <div style={{ fontSize: 22, fontWeight: 800, color: s.median != null ? matchColor(s.median) : 'var(--fg2)' }}>
                    {s.median != null ? `${s.median.toFixed(0)}%` : '—'}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--fg2)' }}>
                    {s.strong} of {s.scores.length} wells ≥ 85%
                    {s.blank ? ` · ${s.blank} without spots` : ''}
                  </div>
                </div>
              ))}
            </div>
            {compare.report.alignmentSummary && (
              <div style={{ fontSize: 11.5, color: 'var(--fg2)', marginTop: 8 }}>
                Plate B lined up to Plate A: {compare.report.alignmentSummary}.
              </div>
            )}
          </div>
          <TlcReproFiguresCard
            report={compare.report}
            analysisA={compare.analysisA}
            analysisB={compare.analysisB}
            channelMode="merged"
            selectedContainerId={null}
            initialPreview="similarity"
          />
        </>
      )}
    </div>
  );
};

const PIC_H = 200;
const COL_W = 12;
const COL_GAP = 2;

/** One plate rebuilt from its curves, with the origin (yellow) and front (red) lines and drag handles. */
const PlateLinesCheck: React.FC<{
  title: string;
  scan: FolderScan;
  plate: FolderPlate;
  userLines: [HalfLines | null, HalfLines | null];
  onLines: (half: 0 | 1, lines: HalfLines | null) => void;
}> = ({ title, scan, plate, userLines, onLines }) => {
  const picture = useMemo(() => folderPlatePicture(scan, PIC_H), [scan]);
  const edited = userLines.some(Boolean);
  return (
    <div className="card" style={{ padding: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
        <div style={{ fontWeight: 700, fontSize: 13.5 }}>{title}: origin and front check</div>
        <span style={{ fontSize: 11.5, color: 'var(--fg2)' }}>
          Plate rebuilt from the UV 254 curves (dark = spot). Yellow = origin, red = solvent front; thick ticks were
          found on that lane, thin ticks follow the line. Drag the round handles to move a line.
        </span>
        {edited && (
          <button
            type="button"
            className="btn sm"
            style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 5 }}
            onClick={() => {
              onLines(0, null);
              onLines(1, null);
            }}
          >
            <RotateCcw size={12} /> Automatic Lines
          </button>
        )}
      </div>
      <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
        {([0, 1] as const).map((half) => (
          <HalfPicture
            key={half}
            half={half}
            cols={picture.filter((c) => c.half === half)}
            rows={scan.lanes.find((l) => (l.id < 27 ? 0 : 1) === half)?.rows ?? 1}
            lines={userLines[half] ?? scan.autoLines[half]}
            geometry={plate.geometry.filter((g) => (g.laneId < 27 ? 0 : 1) === half)}
            onLines={(l) => onLines(half, l)}
          />
        ))}
      </div>
    </div>
  );
};

const HalfPicture: React.FC<{
  half: 0 | 1;
  cols: Array<{ laneId: number; values: number[] }>;
  rows: number;
  lines: HalfLines;
  geometry: FolderPlate['geometry'];
  onLines: (l: HalfLines) => void;
}> = ({ half, cols, rows, lines, geometry, onLines }) => {
  const sorted = useMemo(() => [...cols].sort((a, b) => a.laneId - b.laneId), [cols]);
  const W = sorted.length * (COL_W + COL_GAP) - COL_GAP;
  const padX = 14;
  const padTop = 18;
  const svgW = W + 2 * padX;
  const svgH = PIC_H + padTop + 22;
  const yOf = (row: number) => padTop + PIC_H - (row / Math.max(1, rows - 1)) * PIC_H;
  const rowOf = (y: number) => Math.round(((padTop + PIC_H - y) / PIC_H) * (rows - 1));
  const xOfU = (u: number) => padX + ((u + 1) / 2) * W;
  const xOfLane = (laneId: number) => {
    const i = sorted.findIndex((c) => c.laneId === laneId);
    return padX + i * (COL_W + COL_GAP) + COL_W / 2;
  };

  const imgUrl = useMemo(() => {
    if (typeof document === 'undefined' || !sorted.length) return '';
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = PIC_H;
    const ctx = cv.getContext('2d');
    if (!ctx) return '';
    const img = ctx.createImageData(W, PIC_H);
    sorted.forEach((c, i) => {
      for (let k = 0; k < PIC_H; k += 1) {
        const v = c.values[k] ?? 0;
        const g = Math.round(40 + 215 * v);
        const y = PIC_H - 1 - k; // lane start at the bottom
        for (let dx = 0; dx < COL_W; dx += 1) {
          const o = (y * W + i * (COL_W + COL_GAP) + dx) * 4;
          img.data[o] = Math.round(g * 0.55);
          img.data[o + 1] = g;
          img.data[o + 2] = Math.round(g * 0.55);
          img.data[o + 3] = 255;
        }
      }
    });
    ctx.putImageData(img, 0, 0);
    return cv.toDataURL();
  }, [sorted, W]);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const [drag, setDrag] = useState<{ which: 'origin' | 'front'; k: 0 | 1 | 2 } | null>(null);
  const [live, setLive] = useState<HalfLines | null>(null);
  const shown = live ?? lines;

  const pointerRow = (e: React.PointerEvent) => {
    const svg = svgRef.current;
    if (!svg) return 0;
    const r = svg.getBoundingClientRect();
    const y = ((e.clientY - r.top) / r.height) * svgH;
    return Math.max(0, Math.min(rows - 1, rowOf(y)));
  };

  const linePath = (v: [number, number, number] | null) =>
    v ? `M${xOfU(-1)},${yOf(v[0])} L${xOfU(0)},${yOf(v[1])} L${xOfU(1)},${yOf(v[2])}` : '';

  return (
    <div>
      <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--fg2)', marginBottom: 2 }}>
        {half === 0 ? 'Lanes 0–26' : 'Lanes 27–53'}
      </div>
      <svg
        ref={svgRef}
        width={svgW}
        height={svgH}
        viewBox={`0 0 ${svgW} ${svgH}`}
        style={{ display: 'block', touchAction: 'none', background: '#0b1f0b', borderRadius: 6 }}
        onPointerMove={(e) => {
          if (!drag) return;
          const row = pointerRow(e);
          const base = live ?? lines;
          const cur = (base[drag.which] ?? [row, row, row]).slice() as [number, number, number];
          cur[drag.k] = row;
          setLive({ ...base, [drag.which]: cur });
        }}
        onPointerUp={() => {
          if (drag && live) onLines(live);
          setDrag(null);
          setLive(null);
        }}
        onPointerLeave={() => {
          if (drag && live) onLines(live);
          setDrag(null);
          setLive(null);
        }}
      >
        {imgUrl && <image href={imgUrl} x={padX} y={padTop} width={W} height={PIC_H} preserveAspectRatio="none" />}
        {geometry.map((g) => (
          <g key={g.laneId}>
            <line x1={xOfLane(g.laneId) - COL_W / 2} x2={xOfLane(g.laneId) + COL_W / 2} y1={yOf(g.origin)} y2={yOf(g.origin)} stroke="#facc15" strokeWidth={g.originOwn ? 3 : 1.2} />
            <line x1={xOfLane(g.laneId) - COL_W / 2} x2={xOfLane(g.laneId) + COL_W / 2} y1={yOf(g.front)} y2={yOf(g.front)} stroke="#ef4444" strokeWidth={g.frontOwn ? 3 : 1.2} />
          </g>
        ))}
        {(['origin', 'front'] as const).map((which) => {
          const v = shown[which];
          if (!v) return null;
          const col = which === 'origin' ? '#facc15' : '#ef4444';
          return (
            <g key={which}>
              <path d={linePath(v)} stroke={col} strokeWidth={1} strokeDasharray="4 3" fill="none" opacity={0.8} />
              {([0, 1, 2] as const).map((k) => (
                <circle
                  key={k}
                  cx={xOfU(k - 1)}
                  cy={yOf(v[k])}
                  r={6}
                  fill={col}
                  stroke="#111827"
                  strokeWidth={1.5}
                  style={{ cursor: 'ns-resize' }}
                  onPointerDown={(e) => {
                    (e.target as Element).setPointerCapture?.(e.pointerId);
                    setDrag({ which, k });
                  }}
                >
                  <title>{`${which === 'origin' ? 'Origin' : 'Front'}: drag up or down`}</title>
                </circle>
              ))}
            </g>
          );
        })}
        <text x={padX} y={12} fontSize={10} fill="#d1d5db">
          lane end
        </text>
        <text x={padX} y={svgH - 6} fontSize={10} fill="#d1d5db">
          lane start
        </text>
      </svg>
    </div>
  );
};

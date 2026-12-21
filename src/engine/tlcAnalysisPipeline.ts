// Robowski Studio - Exported TLC Data Analysis & Visual Comparison Pipeline
// Parses exported TLC analysis CSV and JSON files (single or multi-plate),
// classifies starting material vs. new product spots against reference Rf bands,
// clusters plate-wide Rf band families, synthesizes continuous Gaussian densitograms,
// and computes quantitative lane-to-lane & plate-to-plate diffs.

export type TlcChannelNorm = 'UV254' | 'UV366' | 'White';
export type TlcChannelViewMode = 'merged' | TlcChannelNorm;

export interface PipelineSpot {
  rf: number;
  strength: number;
  areaPct: number | null;
  posPx: number | null;
  channel: TlcChannelNorm;
  channels: TlcChannelNorm[];
  label?: string;
  /** How the spot was picked in the TLC Map, when the export says so. */
  source?: 'auto' | 'adjusted' | 'manual';
}

export interface PipelineLane {
  well: string;
  containerId: number;
  laneId: number;
  reactionIndex: number | null;
  reagents: Record<string, number>;
  solventUl: number | null;
  originPx: number | null;
  frontPx: number | null;
  spanPx: number | null;
  spotsByChannel: Partial<Record<TlcChannelNorm, PipelineSpot[]>>;
  /**
   * Lane densitogram per channel on an even Rf grid (index i ↔ Rf i·step, step = 0.01),
   * background removed so spots are positive. Present in exports made by newer versions.
   */
  traceByChannel?: Partial<Record<TlcChannelNorm, number[]>>;
}

export interface TlcPlateDataset {
  id: string;
  label: string;
  sourceFile: string;
  format: 'json' | 'csv' | 'demo';
  plateNumber: number;
  setName: string;
  exportedAt?: string;
  channels: TlcChannelNorm[];
  reagentCodes: string[];
  reagentNames: Record<string, string>;
  lanes: PipelineLane[];
}

export interface ReferenceBand {
  id: string;
  rf: number;
  role: 'sm' | 'target';
  label: string;
}

export type SpotRole = 'sm' | 'target' | 'new' | 'baseline' | 'front';

export interface ClassifiedSpot extends PipelineSpot {
  role: SpotRole;
  matchedBandId?: string;
  matchedBandLabel?: string;
  weight: number;
}

export type WellOutcome = 'clean-hit' | 'partial' | 'sm-only' | 'multi-spot' | 'empty';

export interface AnalyzedLane {
  lane: PipelineLane;
  spots: ClassifiedSpot[];
  outcome: WellOutcome;
  outcomeLabel: string;
  smSharePct: number;
  newProductSharePct: number;
  targetHit: boolean;
  newSpotCount: number;
  smSpotCount: number;
  primaryRf: number | null;
  bestNewRf: number | null;
  separationDeltaRf: number | null;
  maxStrength: number;
}

export interface RfCluster {
  id: string;
  meanRf: number;
  minRf: number;
  maxRf: number;
  wellCount: number;
  wells: string[];
  meanStrength: number;
  channels: TlcChannelNorm[];
  roleHint: SpotRole;
}

export interface PlateAnalysisResult {
  dataset: TlcPlateDataset;
  lanes: AnalyzedLane[];
  byContainerId: Record<number, AnalyzedLane>;
  counts: Record<WellOutcome, number>;
  clusters: RfCluster[];
  meanNewProductPct: number;
  hitRatePct: number;
}

export type PlateDiffStatus = 'new-product' | 'sm-consumed' | 'shifted' | 'unchanged' | 'missing';

export interface WellPlateDiff {
  well: string;
  containerId: number;
  status: PlateDiffStatus;
  statusLabel: string;
  gainedRfs: number[];
  lostRfs: number[];
  sharedRfs: number[];
  deltaNewProductPct: number;
  fingerprintSimilarityPct: number;
}

export interface PairwiseLaneComparison {
  labelA: string;
  labelB: string;
  wellA: string;
  wellB: string;
  similarityPct: number;
  sharedPairs: Array<{ spotA: ClassifiedSpot; spotB: ClassifiedSpot; deltaRf: number }>;
  onlyInA: ClassifiedSpot[];
  onlyInB: ClassifiedSpot[];
}

export interface SyntheticDensitogram {
  rfGrid: number[];
  total: number[];
  sm: number[];
  product: number[];
  other: number[];
}

const ROW_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

export function containerIdToWell(containerId: number): string {
  if (!Number.isInteger(containerId) || containerId < 0 || containerId >= 54) {
    return `L${containerId + 1}`;
  }
  const r = Math.floor(containerId / 9);
  const c = (containerId % 9) + 1;
  return `${ROW_LETTERS[r]}${c}`;
}

export function wellToContainerId(well: string, fallbackIndex: number): number {
  const m = String(well || '')
    .trim()
    .toUpperCase()
    .match(/^([A-F])\s*[-_]?0?([1-9])$/);
  if (m) {
    const r = m[1].charCodeAt(0) - 65;
    const c = parseInt(m[2], 10) - 1;
    if (r >= 0 && r < 6 && c >= 0 && c < 9) return r * 9 + c;
  }
  return Math.max(0, fallbackIndex);
}

export function normalizeTlcChannel(raw: string | undefined | null): TlcChannelNorm {
  const s = String(raw || '').trim().toLowerCase();
  if (s.includes('366') || s.includes('365') || s.includes('fluor')) return 'UV366';
  if (s.includes('white') || s.includes('vis') || s.includes('day')) return 'White';
  return 'UV254';
}

export function formatChannelLabel(ch: TlcChannelViewMode): string {
  if (ch === 'merged') return 'All Channels';
  if (ch === 'UV254') return 'UV 254 nm';
  if (ch === 'UV366') return 'UV 366 nm';
  return 'White Light';
}

/**
 * The same plate with only the chosen light channels (spots and lane traces of the others removed),
 * so a channel that was not used (e.g. no stain) counts nowhere: not in the combined score, the
 * spot lists or the figures. Returns the dataset unchanged when every channel is kept.
 */
export function restrictDatasetChannels(ds: TlcPlateDataset, keep: TlcChannelNorm[]): TlcPlateDataset {
  if (ds.channels.every((c) => keep.includes(c))) return ds;
  const pick = <T,>(rec: Partial<Record<TlcChannelNorm, T>> | undefined): Partial<Record<TlcChannelNorm, T>> | undefined => {
    if (!rec) return rec;
    const out: Partial<Record<TlcChannelNorm, T>> = {};
    for (const c of keep) if (rec[c] !== undefined) out[c] = rec[c];
    return out;
  };
  return {
    ...ds,
    channels: ds.channels.filter((c) => keep.includes(c)),
    lanes: ds.lanes.map((l) => ({
      ...l,
      spotsByChannel: pick(l.spotsByChannel) ?? {},
      ...(l.traceByChannel ? { traceByChannel: pick(l.traceByChannel) } : {}),
    })),
  };
}

function splitCsvRow(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function detectCsvDelimiter(headerLine: string): string {
  const tabs = (headerLine.match(/\t/g) || []).length;
  const semis = (headerLine.match(/;/g) || []).length;
  const commas = (headerLine.match(/,/g) || []).length;
  if (tabs >= commas && tabs >= semis && tabs > 0) return '\t';
  if (semis > commas && semis > 0) return ';';
  return ',';
}

function toFiniteNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function makeDatasetId(prefix: string, idx: number): string {
  return `${prefix}_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Parses Robowski TLC Analysis JSON (`Robowski-TLC-Analysis-Export` v1.0)
 * as well as single-plate or multi-plate TLC analysis CSV files.
 */
export function parseTlcExportFile(fileName: string, content: string): TlcPlateDataset[] {
  const trimmed = (content || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error(`File "${fileName}" is empty.`);
  }

  const lowerName = fileName.toLowerCase();
  if (lowerName.endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return parseTlcJsonExport(fileName, trimmed);
  }
  return parseTlcCsvExport(fileName, trimmed);
}

/** Standard trace grid: 101 points, Rf 0.00 … 1.00. */
export const TRACE_POINTS = 101;

function readSpotSource(v: unknown): PipelineSpot['source'] {
  const t = String(v ?? '').trim().toLowerCase();
  return t === 'manual' || t === 'adjusted' || t === 'auto' ? t : undefined;
}

/** Reads an exported lane trace and puts it on the standard 101-point Rf grid. */
function readTraceValues(raw: unknown, rfStep: number | null): number[] | null {
  if (!Array.isArray(raw) || raw.length < 11) return null;
  const vals = raw.map((v) => (typeof v === 'number' ? v : toFiniteNum(v)));
  if (vals.some((v) => v == null || !Number.isFinite(v as number))) return null;
  const src = vals as number[];
  const step = rfStep && rfStep > 0 ? rfStep : 1 / (src.length - 1);
  const out = new Array<number>(TRACE_POINTS);
  for (let i = 0; i < TRACE_POINTS; i += 1) {
    const x = i / (TRACE_POINTS - 1) / step;
    const k = Math.max(0, Math.min(src.length - 1, Math.floor(x)));
    const k2 = Math.min(src.length - 1, k + 1);
    const f = Math.max(0, Math.min(1, x - k));
    out[i] = src[k] * (1 - f) + src[k2] * f;
  }
  return out;
}

function parseTlcJsonExport(fileName: string, text: string): TlcPlateDataset[] {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`Could not parse JSON in "${fileName}".`);
  }

  const reagentNames: Record<string, string> = {};
  if (Array.isArray(raw?.runInfo?.reagents)) {
    for (const r of raw.runInfo.reagents) {
      if (r?.code) reagentNames[String(r.code)] = String(r.name || r.code);
    }
  }

  const baseName = fileName.replace(/\.(json|csv|tsv|txt)$/i, '');
  const platesArr: any[] = Array.isArray(raw?.plates)
    ? raw.plates
    : Array.isArray(raw?.lanes)
    ? [{ setName: raw.setName || baseName, lanes: raw.lanes, channelsLoaded: raw.channelsLoaded }]
    : Array.isArray(raw)
    ? [{ setName: baseName, lanes: raw }]
    : [];

  if (platesArr.length === 0) {
    throw new Error(`No TLC plate lanes found in "${fileName}". Expected Robowski TLC Analysis JSON.`);
  }

  const datasets: TlcPlateDataset[] = [];
  const plateNumber = toFiniteNum(raw?.plateNumber) ?? 1;

  platesArr.forEach((pObj, pIdx) => {
    const lanesRaw: any[] = Array.isArray(pObj?.lanes) ? pObj.lanes : [];
    const channelSet = new Set<TlcChannelNorm>();
    const reagentCodeSet = new Set<string>();
    const lanes: PipelineLane[] = [];

    lanesRaw.forEach((lObj, lIdx) => {
      const well = String(lObj?.well || lObj?.wellCoordinate || containerIdToWell(lObj?.vialId ?? lIdx));
      const containerId = toFiniteNum(lObj?.vialId) ?? wellToContainerId(well, lIdx);
      const laneId = toFiniteNum(lObj?.laneId) ?? lIdx;
      const reagents: Record<string, number> = {};

      if (Array.isArray(lObj?.reagents)) {
        for (const r of lObj.reagents) {
          const code = String(r?.code || '').trim();
          const conc = toFiniteNum(r?.targetConcentration_mM ?? r?.concentration ?? r?.mM);
          if (code && conc != null) {
            reagents[code] = conc;
            reagentCodeSet.add(code);
          }
        }
      } else if (lObj?.reagents && typeof lObj.reagents === 'object') {
        for (const [k, v] of Object.entries(lObj.reagents)) {
          const conc = toFiniteNum(v);
          if (conc != null) {
            reagents[k] = conc;
            reagentCodeSet.add(k);
          }
        }
      }

      const spotsByChannel: Partial<Record<TlcChannelNorm, PipelineSpot[]>> = {};
      const traceByChannel: Partial<Record<TlcChannelNorm, number[]>> = {};
      if (lObj?.channels && typeof lObj.channels === 'object') {
        for (const [chKey, chVal] of Object.entries(lObj.channels as Record<string, any>)) {
          const normCh = normalizeTlcChannel(chVal?.channelKey || chVal?.channelLabel || chKey);
          channelSet.add(normCh);
          const tr = readTraceValues(chVal?.trace?.values, toFiniteNum(chVal?.trace?.rfStep));
          if (tr) traceByChannel[normCh] = tr;
          const rawSpots = Array.isArray(chVal?.spots) ? chVal.spots : [];
          spotsByChannel[normCh] = rawSpots
            .map((sp: any) => {
              const rf = toFiniteNum(sp?.rf);
              if (rf == null) return null;
              return {
                rf: Math.max(0, Math.min(1, rf)),
                strength: Math.max(0, toFiniteNum(sp?.strength) ?? 0.5),
                areaPct: toFiniteNum(sp?.areaPct),
                posPx: toFiniteNum(sp?.posPx ?? sp?.pos),
                channel: normCh,
                channels: [normCh],
                label: sp?.label ? String(sp.label) : undefined,
                source: readSpotSource(sp?.source),
              } as PipelineSpot;
            })
            .filter(Boolean) as PipelineSpot[];
        }
      } else if (Array.isArray(lObj?.spots)) {
        const normCh = normalizeTlcChannel(lObj?.channel);
        channelSet.add(normCh);
        spotsByChannel[normCh] = lObj.spots
          .map((sp: any) => {
            const rf = toFiniteNum(sp?.rf);
            if (rf == null) return null;
            return {
              rf: Math.max(0, Math.min(1, rf)),
              strength: Math.max(0, toFiniteNum(sp?.strength) ?? 0.5),
              areaPct: toFiniteNum(sp?.areaPct),
              posPx: toFiniteNum(sp?.posPx ?? sp?.pos),
              channel: normCh,
              channels: [normCh],
              label: sp?.label ? String(sp.label) : undefined,
              source: readSpotSource(sp?.source),
            } as PipelineSpot;
          })
          .filter(Boolean) as PipelineSpot[];
      }

      lanes.push({
        well,
        containerId,
        laneId,
        reactionIndex: toFiniteNum(lObj?.reactionNumber ?? lObj?.reactionIndex),
        reagents,
        solventUl: toFiniteNum(lObj?.solventVolume_uL ?? lObj?.solventUl),
        originPx: toFiniteNum(lObj?.originPx),
        frontPx: toFiniteNum(lObj?.frontPx),
        spanPx: toFiniteNum(lObj?.migrationSpanPx ?? lObj?.spanPx),
        spotsByChannel,
        ...(Object.keys(traceByChannel).length ? { traceByChannel } : {}),
      });
    });

    if (lanes.length === 0) return;
    lanes.sort((a, b) => a.containerId - b.containerId);

    const setName = String(pObj?.setName || `Plate ${plateNumber}`).trim();
    const label =
      platesArr.length > 1
        ? `${baseName} · ${setName}`
        : raw?.runInfo?.runName
        ? `${raw.runInfo.runName} · P${plateNumber} (${setName})`
        : `${baseName} (${setName})`;

    datasets.push({
      id: makeDatasetId('tlc_json', pIdx),
      label,
      sourceFile: fileName,
      format: 'json',
      plateNumber,
      setName,
      exportedAt: raw?.exportedAt ? String(raw.exportedAt) : undefined,
      channels: Array.from(channelSet),
      reagentCodes: Array.from(reagentCodeSet).sort(),
      reagentNames,
      lanes,
    });
  });

  if (datasets.length === 0) {
    throw new Error(`No readable TLC lane data found inside "${fileName}".`);
  }
  return datasets;
}

function parseTlcCsvExport(fileName: string, text: string): TlcPlateDataset[] {
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    throw new Error(`CSV file "${fileName}" does not have enough rows.`);
  }

  const delimiter = detectCsvDelimiter(lines[0]);
  const headers = splitCsvRow(lines[0], delimiter);
  const hLower = headers.map((h) => h.trim().toLowerCase());

  const idxOf = (...names: string[]) => {
    for (const n of names) {
      const i = hLower.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };

  const plateCol = idxOf('plate', 'plate_number');
  const setCol = idxOf('set_name', 'set', 'plate_set');
  const wellCol = idxOf('well', 'well_coordinate', 'well_id');
  const laneCol = idxOf('tlc_lane', 'lane', 'lane_id');
  const rxnCol = idxOf('reaction', 'reaction_index', 'global_index');
  const solventCol = idxOf('solvent_ul', 'solvent_vol', 'solvent');
  const channelCol = idxOf('channel', 'light', 'wavelength');
  const originCol = idxOf('origin_px', 'origin');
  const frontCol = idxOf('front_px', 'front');
  const spanCol = idxOf('migration_span_px', 'span_px');
  const primaryRfCol = idxOf('primary_rf', 'rf', 'rf_values');

  // Identify reagent concentration columns (`A_mM`, `B_mM`, etc.)
  const reagentCols: Array<{ code: string; idx: number }> = [];
  headers.forEach((h, idx) => {
    const m = h.trim().match(/^([A-Za-z0-9_-]+)_mM$/i);
    if (m) reagentCols.push({ code: m[1], idx });
  });

  // Identify numbered spot columns (`rf_1`, `strength_1`, `area_pct_1`, `pos_px_1`, ...)
  const spotSlots: Array<{ n: number; rfIdx: number; strIdx: number; areaIdx: number; posIdx: number; srcIdx: number }> = [];
  const seenN = new Set<number>();
  hLower.forEach((h, idx) => {
    const m = h.match(/^rf_(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!seenN.has(n)) {
        seenN.add(n);
        spotSlots.push({
          n,
          rfIdx: idx,
          strIdx: hLower.indexOf(`strength_${n}`),
          areaIdx: hLower.indexOf(`area_pct_${n}`),
          posIdx: hLower.indexOf(`pos_px_${n}`),
          srcIdx: hLower.indexOf(`source_${n}`),
        });
      }
    }
  });
  spotSlots.sort((a, b) => a.n - b.n);

  // Lane trace columns (`trace_rf_000` … `trace_rf_100`), if the export has them.
  const traceCols: Array<{ i: number; idx: number }> = [];
  hLower.forEach((h, idx) => {
    const m = h.match(/^trace_rf_(\d+)$/);
    if (m) traceCols.push({ i: parseInt(m[1], 10), idx });
  });
  traceCols.sort((a, b) => a.i - b.i);

  if (wellCol < 0 && laneCol < 0) {
    throw new Error(
      `Could not find a "well" or "tlc_lane" column in "${fileName}". Export CSV from TLC Map first.`
    );
  }
  if (spotSlots.length === 0 && primaryRfCol < 0) {
    throw new Error(
      `Could not find Rf columns (rf_1, primary_rf, or rf) in "${fileName}".`
    );
  }

  interface GroupBucket {
    plateNumber: number;
    setName: string;
    channels: Set<TlcChannelNorm>;
    reagentCodes: Set<string>;
    lanesByContainer: Map<number, PipelineLane>;
  }

  const groups = new Map<string, GroupBucket>();
  const baseName = fileName.replace(/\.(csv|tsv|txt)$/i, '');

  for (let r = 1; r < lines.length; r += 1) {
    const cells = splitCsvRow(lines[r], delimiter);
    if (cells.length === 0 || cells.every((c) => !c)) continue;

    const plateNumber = plateCol >= 0 ? toFiniteNum(cells[plateCol]) ?? 1 : 1;
    const setName = setCol >= 0 && cells[setCol] ? cells[setCol] : `Plate ${plateNumber}`;
    const groupKey = `${plateNumber}::${setName}`;

    let bucket = groups.get(groupKey);
    if (!bucket) {
      bucket = {
        plateNumber,
        setName,
        channels: new Set<TlcChannelNorm>(),
        reagentCodes: new Set<string>(),
        lanesByContainer: new Map<number, PipelineLane>(),
      };
      groups.set(groupKey, bucket);
    }

    const rawLaneId = laneCol >= 0 ? toFiniteNum(cells[laneCol]) : null;
    const rawWell = wellCol >= 0 ? cells[wellCol] : '';
    const containerId = rawWell
      ? wellToContainerId(rawWell, rawLaneId ?? r - 1)
      : rawLaneId ?? r - 1;
    const well = rawWell || containerIdToWell(containerId);
    const ch = normalizeTlcChannel(channelCol >= 0 ? cells[channelCol] : 'UV254');
    bucket.channels.add(ch);

    let lane = bucket.lanesByContainer.get(containerId);
    if (!lane) {
      const reagents: Record<string, number> = {};
      for (const rc of reagentCols) {
        const val = toFiniteNum(cells[rc.idx]);
        if (val != null) {
          reagents[rc.code] = val;
          bucket.reagentCodes.add(rc.code);
        }
      }
      lane = {
        well,
        containerId,
        laneId: rawLaneId ?? containerId,
        reactionIndex: rxnCol >= 0 ? toFiniteNum(cells[rxnCol]) : null,
        reagents,
        solventUl: solventCol >= 0 ? toFiniteNum(cells[solventCol]) : null,
        originPx: originCol >= 0 ? toFiniteNum(cells[originCol]) : null,
        frontPx: frontCol >= 0 ? toFiniteNum(cells[frontCol]) : null,
        spanPx: spanCol >= 0 ? toFiniteNum(cells[spanCol]) : null,
        spotsByChannel: {},
      };
      bucket.lanesByContainer.set(containerId, lane);
    }

    const spots: PipelineSpot[] = [];
    if (spotSlots.length > 0) {
      for (const slot of spotSlots) {
        const rf = toFiniteNum(cells[slot.rfIdx]);
        if (rf == null) continue;
        const strength = slot.strIdx >= 0 ? toFiniteNum(cells[slot.strIdx]) ?? 0.5 : 0.5;
        const areaPct = slot.areaIdx >= 0 ? toFiniteNum(cells[slot.areaIdx]) : null;
        const posPx = slot.posIdx >= 0 ? toFiniteNum(cells[slot.posIdx]) : null;
        spots.push({
          rf: Math.max(0, Math.min(1, rf)),
          strength: Math.max(0, strength),
          areaPct,
          posPx,
          channel: ch,
          channels: [ch],
          source: slot.srcIdx >= 0 ? readSpotSource(cells[slot.srcIdx]) : undefined,
        });
      }
    } else if (primaryRfCol >= 0 && cells[primaryRfCol]) {
      const parts = cells[primaryRfCol].split(/[;|\s]+/).filter(Boolean);
      for (const part of parts) {
        const rf = toFiniteNum(part);
        if (rf != null) {
          spots.push({
            rf: Math.max(0, Math.min(1, rf)),
            strength: 0.6,
            areaPct: null,
            posPx: null,
            channel: ch,
            channels: [ch],
          });
        }
      }
    }

    lane.spotsByChannel[ch] = spots;

    if (traceCols.length >= 11) {
      const vals = traceCols.map((tc) => toFiniteNum(cells[tc.idx]));
      const tr = readTraceValues(vals, 1 / (traceCols[traceCols.length - 1].i || 100));
      if (tr) {
        lane.traceByChannel = { ...(lane.traceByChannel || {}), [ch]: tr };
      }
    }
  }

  const datasets: TlcPlateDataset[] = [];
  let idx = 0;
  for (const bucket of groups.values()) {
    const lanes = Array.from(bucket.lanesByContainer.values()).sort(
      (a, b) => a.containerId - b.containerId
    );
    if (lanes.length === 0) continue;
    const label =
      groups.size > 1 ? `${baseName} · ${bucket.setName}` : `${baseName} (${bucket.setName})`;
    datasets.push({
      id: makeDatasetId('tlc_csv', idx++),
      label,
      sourceFile: fileName,
      format: 'csv',
      plateNumber: bucket.plateNumber,
      setName: bucket.setName,
      channels: Array.from(bucket.channels),
      reagentCodes: Array.from(bucket.reagentCodes).sort(),
      reagentNames: {},
      lanes,
    });
  }

  if (datasets.length === 0) {
    throw new Error(`No valid TLC rows parsed from "${fileName}".`);
  }
  return datasets;
}

/**
 * Resolves spots for a lane in either a single channel or merged multi-channel mode.
 * In merged mode, co-eluting spots across UV254/UV366/White within rfTolerance
 * are fused into one chromatographic spot carrying all active channels.
 */
export function resolveLaneSpots(
  lane: PipelineLane,
  channelMode: TlcChannelViewMode,
  rfTolerance: number,
  minStrength: number
): PipelineSpot[] {
  if (channelMode !== 'merged') {
    const raw = lane.spotsByChannel[channelMode] || [];
    return raw
      .filter((s) => s.strength >= minStrength)
      .map((s) => ({ ...s, channels: [channelMode] }))
      .sort((a, b) => a.rf - b.rf);
  }

  const all: PipelineSpot[] = [];
  const order: TlcChannelNorm[] = ['UV254', 'UV366', 'White'];
  for (const ch of order) {
    const arr = lane.spotsByChannel[ch] || [];
    for (const s of arr) {
      if (s.strength >= minStrength) {
        all.push({ ...s, channels: [ch] });
      }
    }
  }
  if (all.length === 0) return [];

  all.sort((a, b) => a.rf - b.rf);
  const mergeTol = Math.max(0.015, rfTolerance * 0.75);
  const merged: Array<{
    sumRfW: number;
    sumW: number;
    maxStrength: number;
    areaSum: number;
    areaCnt: number;
    posPx: number | null;
    primaryChannel: TlcChannelNorm;
    channels: Set<TlcChannelNorm>;
    label?: string;
  }> = [];

  for (const sp of all) {
    const w = Math.max(0.05, sp.strength);
    const last = merged[merged.length - 1];
    if (last && Math.abs(sp.rf - last.sumRfW / last.sumW) <= mergeTol) {
      last.sumRfW += sp.rf * w;
      last.sumW += w;
      if (sp.strength > last.maxStrength) {
        last.maxStrength = sp.strength;
        last.primaryChannel = sp.channel;
      }
      if (sp.areaPct != null) {
        last.areaSum += sp.areaPct;
        last.areaCnt += 1;
      }
      if (!last.label && sp.label) last.label = sp.label;
      last.channels.add(sp.channel);
    } else {
      merged.push({
        sumRfW: sp.rf * w,
        sumW: w,
        maxStrength: sp.strength,
        areaSum: sp.areaPct != null ? sp.areaPct : 0,
        areaCnt: sp.areaPct != null ? 1 : 0,
        posPx: sp.posPx,
        primaryChannel: sp.channel,
        channels: new Set<TlcChannelNorm>([sp.channel]),
        label: sp.label,
      });
    }
  }

  // Re-normalize merged area percentages so a lane sums cleanly to 100%
  const rawSpots: PipelineSpot[] = merged.map((g) => ({
    rf: Math.round((g.sumRfW / g.sumW) * 1000) / 1000,
    strength: Math.round(g.maxStrength * 100) / 100,
    areaPct: g.areaCnt > 0 ? Math.round(g.areaSum / g.areaCnt) : null,
    posPx: g.posPx,
    channel: g.primaryChannel,
    channels: Array.from(g.channels),
    label: g.label,
  }));

  const areaTotal = rawSpots.reduce((acc, s) => acc + (s.areaPct ?? 0), 0);
  if (areaTotal > 0 && rawSpots.every((s) => s.areaPct != null)) {
    for (const s of rawSpots) {
      s.areaPct = Math.round(((s.areaPct || 0) / areaTotal) * 100);
    }
  }

  return rawSpots;
}

export interface AnalyzeTlcOptions {
  channelMode: TlcChannelViewMode;
  rfTolerance: number;
  minStrength: number;
  referenceBands: ReferenceBand[];
}

export const OUTCOME_LABELS: Record<WellOutcome, string> = {
  'clean-hit': 'Clean Hit',
  partial: 'Partial Conv.',
  'sm-only': 'SM Only',
  'multi-spot': 'Multi-Spot',
  empty: 'No Spots',
};

/**
 * Classifies every lane and every spot against user-defined SM & Target Product Rf bands,
 * computes conversion proxies & chromatographic separation (ΔRf), and clusters plate-wide Rf bands.
 */
export function analyzeTlcDataset(
  dataset: TlcPlateDataset,
  options: AnalyzeTlcOptions
): PlateAnalysisResult {
  const { channelMode, rfTolerance, minStrength, referenceBands } = options;
  const smBands = referenceBands.filter((b) => b.role === 'sm');
  const targetBands = referenceBands.filter((b) => b.role === 'target');

  const analyzedLanes: AnalyzedLane[] = [];
  const byContainerId: Record<number, AnalyzedLane> = {};
  const counts: Record<WellOutcome, number> = {
    'clean-hit': 0,
    partial: 0,
    'sm-only': 0,
    'multi-spot': 0,
    empty: 0,
  };

  const allObservedSpots: Array<{ well: string; spot: ClassifiedSpot }> = [];

  for (const lane of dataset.lanes) {
    const resolved = resolveLaneSpots(lane, channelMode, rfTolerance, minStrength);

    // Compute normalized spot weights (prefer areaPct when complete, else strength)
    const hasAreas = resolved.length > 0 && resolved.every((s) => s.areaPct != null && s.areaPct > 0);
    const weightSum = resolved.reduce(
      (acc, s) => acc + (hasAreas ? (s.areaPct as number) : Math.max(0.05, s.strength)),
      0
    );

    const classified: ClassifiedSpot[] = resolved.map((sp) => {
      const weight =
        weightSum > 0
          ? (hasAreas ? (sp.areaPct as number) : Math.max(0.05, sp.strength)) / weightSum
          : 0;

      // Priority: Target band match -> SM band match -> Baseline/Front -> New Product
      let bestTarget: ReferenceBand | null = null;
      let bestTargetDist = Infinity;
      for (const b of targetBands) {
        const d = Math.abs(sp.rf - b.rf);
        if (d <= rfTolerance && d < bestTargetDist) {
          bestTargetDist = d;
          bestTarget = b;
        }
      }

      let bestSm: ReferenceBand | null = null;
      let bestSmDist = Infinity;
      for (const b of smBands) {
        const d = Math.abs(sp.rf - b.rf);
        if (d <= rfTolerance && d < bestSmDist) {
          bestSmDist = d;
          bestSm = b;
        }
      }

      let role: SpotRole = 'new';
      let matchedBandId: string | undefined;
      let matchedBandLabel: string | undefined;

      if (bestTarget && bestTargetDist <= bestSmDist) {
        role = 'target';
        matchedBandId = bestTarget.id;
        matchedBandLabel = bestTarget.label;
      } else if (bestSm) {
        role = 'sm';
        matchedBandId = bestSm.id;
        matchedBandLabel = bestSm.label;
      } else if (sp.rf < 0.06) {
        role = 'baseline';
      } else if (sp.rf > 0.94) {
        role = 'front';
      } else {
        role = 'new';
      }

      return {
        ...sp,
        role,
        matchedBandId,
        matchedBandLabel,
        weight,
      };
    });

    for (const sp of classified) {
      allObservedSpots.push({ well: lane.well, spot: sp });
    }

    const smSpots = classified.filter((s) => s.role === 'sm');
    const newSpots = classified.filter((s) => s.role === 'new' || s.role === 'target');
    const targetHit = classified.some((s) => s.role === 'target');

    const smShare = smSpots.reduce((acc, s) => acc + s.weight, 0);
    const newShare = newSpots.reduce((acc, s) => acc + s.weight, 0);
    const smSharePct = Math.round(smShare * 100);
    const newProductSharePct = Math.round(newShare * 100);

    // Primary Rf = strongest spot
    let primaryRf: number | null = null;
    let maxStrength = 0;
    for (const s of classified) {
      if (s.strength > maxStrength) {
        maxStrength = s.strength;
        primaryRf = s.rf;
      }
    }

    // Best new spot Rf (strongest target/new spot)
    let bestNewRf: number | null = null;
    let bestNewStr = -1;
    for (const s of newSpots) {
      if (s.strength > bestNewStr) {
        bestNewStr = s.strength;
        bestNewRf = s.rf;
      }
    }

    // Separation ΔRf between best new spot and closest SM reference (either in lane or global SM band)
    let separationDeltaRf: number | null = null;
    if (bestNewRf != null) {
      const smRefs =
        smSpots.length > 0 ? smSpots.map((s) => s.rf) : smBands.map((b) => b.rf);
      if (smRefs.length > 0) {
        let minDiff = Infinity;
        for (const r of smRefs) {
          const d = Math.abs(bestNewRf - r);
          if (d < minDiff) minDiff = d;
        }
        separationDeltaRf = Math.round(minDiff * 1000) / 1000;
      }
    }

    let outcome: WellOutcome = 'empty';
    if (classified.length === 0) {
      outcome = 'empty';
    } else if (newSpots.length === 0) {
      outcome = smSpots.length > 0 ? 'sm-only' : 'empty';
    } else if (newSpots.length >= 3 && !targetHit) {
      outcome = 'multi-spot';
    } else if (smBands.length === 0) {
      // No SM bands calibrated yet: distinguish single/clean spots vs messy multi-spot lanes
      outcome = newSpots.length <= 2 ? 'clean-hit' : 'multi-spot';
    } else if (smSpots.length === 0 || (newProductSharePct >= 70 && newSpots.length <= 2)) {
      outcome = 'clean-hit';
    } else if (newSpots.length >= 3) {
      outcome = 'multi-spot';
    } else {
      outcome = 'partial';
    }

    counts[outcome] += 1;

    const analyzed: AnalyzedLane = {
      lane,
      spots: classified,
      outcome,
      outcomeLabel: OUTCOME_LABELS[outcome],
      smSharePct,
      newProductSharePct,
      targetHit,
      newSpotCount: newSpots.length,
      smSpotCount: smSpots.length,
      primaryRf,
      bestNewRf,
      separationDeltaRf,
      maxStrength,
    };

    analyzedLanes.push(analyzed);
    byContainerId[lane.containerId] = analyzed;
  }

  // Cluster plate-wide Rf bands (1D centroid clustering within rfTolerance)
  const sortedObs = [...allObservedSpots].sort((a, b) => a.spot.rf - b.spot.rf);
  const rawClusters: Array<{
    sumRf: number;
    count: number;
    minRf: number;
    maxRf: number;
    wells: Set<string>;
    sumStr: number;
    channels: Set<TlcChannelNorm>;
    roleCounts: Record<SpotRole, number>;
  }> = [];

  const clusterTol = Math.max(0.025, rfTolerance * 1.15);
  for (const { well, spot } of sortedObs) {
    const last = rawClusters[rawClusters.length - 1];
    if (last && Math.abs(spot.rf - last.sumRf / last.count) <= clusterTol) {
      last.sumRf += spot.rf;
      last.count += 1;
      last.minRf = Math.min(last.minRf, spot.rf);
      last.maxRf = Math.max(last.maxRf, spot.rf);
      last.wells.add(well);
      last.sumStr += spot.strength;
      for (const ch of spot.channels) last.channels.add(ch);
      last.roleCounts[spot.role] += 1;
    } else {
      const roleCounts: Record<SpotRole, number> = {
        sm: 0,
        target: 0,
        new: 0,
        baseline: 0,
        front: 0,
      };
      roleCounts[spot.role] = 1;
      rawClusters.push({
        sumRf: spot.rf,
        count: 1,
        minRf: spot.rf,
        maxRf: spot.rf,
        wells: new Set([well]),
        sumStr: spot.strength,
        channels: new Set(spot.channels),
        roleCounts,
      });
    }
  }

  const clusters: RfCluster[] = rawClusters
    .map((c, idx) => {
      const meanRf = Math.round((c.sumRf / c.count) * 1000) / 1000;
      const roleHint = (Object.entries(c.roleCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ||
        'new') as SpotRole;
      return {
        id: `cluster_${idx}_${Math.round(meanRf * 1000)}`,
        meanRf,
        minRf: Math.round(c.minRf * 1000) / 1000,
        maxRf: Math.round(c.maxRf * 1000) / 1000,
        wellCount: c.wells.size,
        wells: Array.from(c.wells),
        meanStrength: Math.round((c.sumStr / c.count) * 100) / 100,
        channels: Array.from(c.channels),
        roleHint,
      };
    })
    .sort((a, b) => b.wellCount - a.wellCount);

  const nonEmptyCount = analyzedLanes.filter((l) => l.outcome !== 'empty').length;
  const meanNewProductPct =
    nonEmptyCount > 0
      ? Math.round(
          analyzedLanes.reduce((acc, l) => acc + (l.outcome !== 'empty' ? l.newProductSharePct : 0), 0) /
            nonEmptyCount
        )
      : 0;
  const hitRatePct =
    nonEmptyCount > 0
      ? Math.round(((counts['clean-hit'] + counts.partial) / nonEmptyCount) * 100)
      : 0;

  return {
    dataset,
    lanes: analyzedLanes,
    byContainerId,
    counts,
    clusters,
    meanNewProductPct,
    hitRatePct,
  };
}

/**
 * Reconstructs a smooth continuous Gaussian chromatographic trace (Rf 0.00 -> 1.00)
 * from exported spot Rf, strength, and area values for visual densitogram overlays.
 */
export function synthesizeDensitogram(
  spots: ClassifiedSpot[],
  gridPoints = 201
): SyntheticDensitogram {
  const rfGrid = new Array<number>(gridPoints);
  const total = new Array<number>(gridPoints).fill(0);
  const sm = new Array<number>(gridPoints).fill(0);
  const product = new Array<number>(gridPoints).fill(0);
  const other = new Array<number>(gridPoints).fill(0);

  for (let i = 0; i < gridPoints; i += 1) {
    rfGrid[i] = i / (gridPoints - 1);
  }

  for (const sp of spots) {
    const amp = Math.max(0.08, sp.strength);
    const spreadFactor = Math.sqrt(Math.max(0.05, sp.rf * (1 - sp.rf)));
    const sigma = 0.016 + 0.014 * spreadFactor;
    const invTwoSig2 = 1 / (2 * sigma * sigma);
    for (let i = 0; i < gridPoints; i += 1) {
      const d = rfGrid[i] - sp.rf;
      if (Math.abs(d) > sigma * 4.2) continue;
      const val = amp * Math.exp(-d * d * invTwoSig2);
      total[i] += val;
      if (sp.role === 'sm') sm[i] += val;
      else if (sp.role === 'new' || sp.role === 'target') product[i] += val;
      else other[i] += val;
    }
  }

  return { rfGrid, total, sm, product, other };
}

/**
 * Computes continuous Gaussian-kernel cosine similarity (0..100%) between two lanes'
 * TLC spot patterns, gracefully tolerating minor plate-to-plate Rf drift.
 */
export function computeChromatogramSimilarityPct(
  spotsA: ClassifiedSpot[],
  spotsB: ClassifiedSpot[],
  sigma = 0.028
): number {
  if (spotsA.length === 0 && spotsB.length === 0) return 100;
  if (spotsA.length === 0 || spotsB.length === 0) return 0;

  const invTwoSig2 = 1 / (2 * sigma * sigma);
  const kernel = (r1: number, r2: number) => Math.exp(-((r1 - r2) * (r1 - r2)) * invTwoSig2);

  let dotAB = 0;
  let normA = 0;
  let normB = 0;

  for (const a1 of spotsA) {
    const w1 = Math.max(0.05, a1.strength);
    for (const a2 of spotsA) {
      normA += w1 * Math.max(0.05, a2.strength) * kernel(a1.rf, a2.rf);
    }
    for (const b1 of spotsB) {
      dotAB += w1 * Math.max(0.05, b1.strength) * kernel(a1.rf, b1.rf);
    }
  }
  for (const b1 of spotsB) {
    const w1 = Math.max(0.05, b1.strength);
    for (const b2 of spotsB) {
      normB += w1 * Math.max(0.05, b2.strength) * kernel(b1.rf, b2.rf);
    }
  }

  if (normA <= 1e-12 || normB <= 1e-12) return 0;
  return Math.round(Math.max(0, Math.min(1, dotAB / Math.sqrt(normA * normB))) * 1000) / 10;
}

/**
 * Pairwise comparison between two individual lanes (same plate or cross-plate).
 */
export function compareTwoLanes(
  laneA: AnalyzedLane,
  labelA: string,
  laneB: AnalyzedLane,
  labelB: string,
  rfTolerance: number
): PairwiseLaneComparison {
  const usedB = new Set<number>();
  const sharedPairs: Array<{ spotA: ClassifiedSpot; spotB: ClassifiedSpot; deltaRf: number }> = [];
  const onlyInA: ClassifiedSpot[] = [];

  for (const spA of laneA.spots) {
    let bestIdx = -1;
    let bestDist = Infinity;
    laneB.spots.forEach((spB, idx) => {
      if (usedB.has(idx)) return;
      const d = Math.abs(spA.rf - spB.rf);
      if (d <= rfTolerance && d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });
    if (bestIdx >= 0) {
      usedB.add(bestIdx);
      const spB = laneB.spots[bestIdx];
      sharedPairs.push({
        spotA: spA,
        spotB: spB,
        deltaRf: Math.round((spB.rf - spA.rf) * 1000) / 1000,
      });
    } else {
      onlyInA.push(spA);
    }
  }

  const onlyInB = laneB.spots.filter((_, idx) => !usedB.has(idx));
  const similarityPct = computeChromatogramSimilarityPct(
    laneA.spots,
    laneB.spots,
    Math.max(0.022, rfTolerance)
  );

  return {
    labelA,
    labelB,
    wellA: laneA.lane.well,
    wellB: laneB.lane.well,
    similarityPct,
    sharedPairs,
    onlyInA,
    onlyInB,
  };
}

/**
 * Compares Plate A (baseline/earlier) against Plate B (comparison/later) well-by-well.
 */
export function compareTwoPlates(
  analysisA: PlateAnalysisResult,
  analysisB: PlateAnalysisResult,
  rfTolerance: number
): Record<number, WellPlateDiff> {
  const out: Record<number, WellPlateDiff> = {};
  const allIds = new Set<number>([
    ...analysisA.lanes.map((l) => l.lane.containerId),
    ...analysisB.lanes.map((l) => l.lane.containerId),
  ]);

  for (const cid of allIds) {
    const a = analysisA.byContainerId[cid];
    const b = analysisB.byContainerId[cid];
    const well = a?.lane.well || b?.lane.well || containerIdToWell(cid);

    if (!a || !b) {
      out[cid] = {
        well,
        containerId: cid,
        status: 'missing',
        statusLabel: 'Only 1 Plate',
        gainedRfs: b ? b.spots.map((s) => s.rf) : [],
        lostRfs: a ? a.spots.map((s) => s.rf) : [],
        sharedRfs: [],
        deltaNewProductPct: 0,
        fingerprintSimilarityPct: 0,
      };
      continue;
    }

    const pair = compareTwoLanes(a, analysisA.dataset.label, b, analysisB.dataset.label, rfTolerance);
    const gainedRfs = pair.onlyInB.map((s) => s.rf);
    const lostRfs = pair.onlyInA.map((s) => s.rf);
    const sharedRfs = pair.sharedPairs.map((p) => p.spotB.rf);
    const deltaNewProductPct = b.newProductSharePct - a.newProductSharePct;

    let status: PlateDiffStatus = 'unchanged';
    let statusLabel = 'Unchanged';
    if (gainedRfs.length > 0 && lostRfs.length > 0) {
      status = 'shifted';
      statusLabel = 'Converted / Shifted';
    } else if (gainedRfs.length > 0) {
      status = 'new-product';
      statusLabel = `+${gainedRfs.length} New Spot`;
    } else if (lostRfs.length > 0) {
      status = 'sm-consumed';
      statusLabel = `-${lostRfs.length} Consumed`;
    } else if (Math.abs(deltaNewProductPct) >= 18) {
      status = deltaNewProductPct > 0 ? 'new-product' : 'sm-consumed';
      statusLabel = deltaNewProductPct > 0 ? `+${deltaNewProductPct}% Prod` : `${deltaNewProductPct}% Prod`;
    }

    out[cid] = {
      well,
      containerId: cid,
      status,
      statusLabel,
      gainedRfs,
      lostRfs,
      sharedRfs,
      deltaNewProductPct,
      fingerprintSimilarityPct: pair.similarityPct,
    };
  }

  return out;
}

/**
 * Generates a realistic 2-plate HTE TLC export demo pair (25°C 2h vs 80°C 6h)
 * across 54 wells with SM controls, stoichiometry/catalyst gradients, clean hits,
 * fluorescent UV366 side products, and polar baseline spots.
 */
export function buildDemoTlcComparisonDatasets(): TlcPlateDataset[] {
  const makePlate = (tempLabel: string, highTemp: boolean, plateIdx: number): TlcPlateDataset => {
    const lanes: PipelineLane[] = [];
    // Deterministic pseudo-noise helper so demo data is reproducible
    const jitter = (seed: number) => ((Math.sin(seed * 12.9898) * 43758.5453) % 1 - 0.5) * 0.014;

    for (let cid = 0; cid < 54; cid += 1) {
      const r = Math.floor(cid / 9); // 0..5 (A..F -> Catalyst loading 0, 5, 10, 20, 35, 50 mM)
      const c = cid % 9; // 0..8 (1..9 -> Amine eq gradient 0.5 -> 2.5 eq)
      const well = containerIdToWell(cid);
      const aConc = 50; // Aldehyde fixed 50 mM
      const bConc = c === 0 && r === 0 ? 0 : Math.round((25 + c * 12.5) * 10) / 10;
      const catConc = r === 0 ? 0 : [5, 10, 20, 35, 50][r - 1];

      const uv254: PipelineSpot[] = [];
      const uv366: PipelineSpot[] = [];
      const white: PipelineSpot[] = [];

      // Reference SM controls: A1 (Aldehyde only) and A2 (Aldehyde + Amine, no cat)
      if (r === 0 && c === 0) {
        uv254.push({
          rf: 0.72,
          strength: 0.88,
          areaPct: 100,
          posPx: 410,
          channel: 'UV254',
          channels: ['UV254'],
          label: 'Aldehyde SM',
        });
      } else if (r === 0 && c === 1) {
        uv254.push(
          { rf: 0.72, strength: 0.82, areaPct: 58, posPx: 410, channel: 'UV254', channels: ['UV254'] },
          { rf: 0.24, strength: 0.64, areaPct: 42, posPx: 145, channel: 'UV254', channels: ['UV254'] }
        );
      } else if (r === 5 && c >= 7) {
        // Intentional blank/skipped corner wells F8, F9
      } else {
        // Conversion model: increases with catalyst loading (rows B-D optimal), amine eq (cols 3-7), and temperature
        const tempBoost = highTemp ? 0.34 : 0.0;
        const catDrive = r === 0 ? 0.08 : [0.32, 0.56, 0.78, 0.72, 0.58][r - 1];
        const stoichDrive = c <= 1 ? 0.2 : c <= 5 ? 0.55 + (c - 2) * 0.1 : 0.78;
        const conv = Math.max(0, Math.min(0.98, catDrive * stoichDrive + tempBoost - (r === 0 ? 0.22 : 0)));
        const overReact = highTemp && r >= 4 && c >= 4 ? Math.min(0.42, (r - 3) * 0.14 + (c - 3) * 0.04) : 0;
        const smRem = Math.max(0, 1 - conv);
        const prodFrac = Math.max(0, conv - overReact);

        const spotsTmp: Array<{ rf: number; str: number; ch: 'UV254' | 'UV366' | 'White' }> = [];
        if (smRem > 0.12) {
          spotsTmp.push({
            rf: +(0.72 + jitter(cid + plateIdx * 100)).toFixed(3),
            str: +(0.25 + smRem * 0.65).toFixed(2),
            ch: 'UV254',
          });
          if (smRem > 0.35) {
            spotsTmp.push({
              rf: +(0.24 + jitter(cid + 21 + plateIdx * 100)).toFixed(3),
              str: +(0.2 + smRem * 0.45).toFixed(2),
              ch: 'UV254',
            });
          }
        }

        if (prodFrac > 0.14) {
          const prodRf = +(0.41 + jitter(cid + 53 + plateIdx * 100)).toFixed(3);
          const prodStr = +(0.28 + prodFrac * 0.68).toFixed(2);
          spotsTmp.push({ rf: prodRf, str: prodStr, ch: 'UV254' });
          if (prodFrac > 0.45) {
            white.push({
              rf: prodRf,
              strength: +(0.22 + prodFrac * 0.35).toFixed(2),
              areaPct: 100,
              posPx: Math.round(prodRf * 560),
              channel: 'White',
              channels: ['White'],
            });
          }
        }

        if (overReact > 0.12) {
          const sideRf = +(0.61 + jitter(cid + 87 + plateIdx * 100)).toFixed(3);
          spotsTmp.push({ rf: sideRf, str: +(0.25 + overReact * 0.7).toFixed(2), ch: 'UV254' });
          uv366.push({
            rf: sideRf,
            strength: +(0.45 + overReact * 0.5).toFixed(2),
            areaPct: 100,
            posPx: Math.round(sideRf * 560),
            channel: 'UV366',
            channels: ['UV366'],
          });
          if (r === 5 && highTemp) {
            spotsTmp.push({ rf: 0.04, str: 0.42, ch: 'UV254' });
          }
        }

        const uv254Raw = spotsTmp.filter((s) => s.ch === 'UV254');
        const strSum = uv254Raw.reduce((acc, s) => acc + s.str, 0) || 1;
        for (const s of uv254Raw) {
          uv254.push({
            rf: s.rf,
            strength: s.str,
            areaPct: Math.round((s.str / strSum) * 100),
            posPx: Math.round(s.rf * 560),
            channel: 'UV254',
            channels: ['UV254'],
          });
        }
      }

      lanes.push({
        well,
        containerId: cid,
        laneId: cid,
        reactionIndex: cid + 1,
        reagents: { A: aConc, B: bConc, C: catConc },
        solventUl: 450,
        originPx: 64,
        frontPx: 624,
        spanPx: 560,
        spotsByChannel: {
          UV254: uv254,
          UV366: uv366,
          White: white,
        },
      });
    }

    return {
      id: makeDatasetId('tlc_demo', plateIdx),
      label: tempLabel,
      sourceFile: highTemp ? 'demo_plate_80C_6h.json' : 'demo_plate_25C_2h.json',
      format: 'demo',
      plateNumber: plateIdx + 1,
      setName: highTemp ? '80 °C · 6 h' : '25 °C · 2 h',
      exportedAt: new Date().toISOString(),
      channels: ['UV254', 'UV366', 'White'],
      reagentCodes: ['A', 'B', 'C'],
      reagentNames: {
        A: '4-Nitrobenzaldehyde',
        B: 'Aniline',
        C: 'Acetic Acid Cat.',
      },
      lanes,
    };
  };

  return [
    makePlate('Plate 1 · 25 °C (2 h)', false, 0),
    makePlate('Plate 2 · 80 °C (6 h)', true, 1),
  ];
}

function csvCell(v: string | number | null | undefined): string {
  const s = String(v ?? '');
  return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Exports the analyzed TLC comparison table (including Plate A vs Plate B diffs when active) as CSV.
 */
export function exportTlcComparisonCsv(
  analysisA: PlateAnalysisResult,
  analysisB: PlateAnalysisResult | null,
  diffMap: Record<number, WellPlateDiff> | null
): string {
  const codes = analysisA.dataset.reagentCodes;
  const headers = [
    'Well',
    'Lane',
    ...codes.map((c) => `${c}_mM`),
    'Outcome',
    'Spot_Count',
    'New_Product_Pct',
    'SM_Share_Pct',
    'Primary_Rf',
    'Best_New_Rf',
    'Purification_Delta_Rf',
    'All_Spot_Rfs',
    ...(analysisB && diffMap
      ? [
          'Compare_Outcome',
          'Compare_New_Product_Pct',
          'Diff_Status',
          'Delta_New_Product_Pct',
          'Fingerprint_Similarity_Pct',
          'Gained_Rfs',
          'Lost_Rfs',
        ]
      : []),
  ];

  const rows: string[] = [headers.map(csvCell).join(',')];
  for (const item of analysisA.lanes) {
    const cid = item.lane.containerId;
    const b = analysisB?.byContainerId[cid];
    const d = diffMap?.[cid];
    const baseCells: Array<string | number | null | undefined> = [
      item.lane.well,
      item.lane.laneId,
      ...codes.map((c) => item.lane.reagents[c] ?? ''),
      item.outcomeLabel,
      item.spots.length,
      item.newProductSharePct,
      item.smSharePct,
      item.primaryRf != null ? item.primaryRf.toFixed(3) : '',
      item.bestNewRf != null ? item.bestNewRf.toFixed(3) : '',
      item.separationDeltaRf != null ? item.separationDeltaRf.toFixed(3) : '',
      item.spots.map((s) => `${s.rf.toFixed(2)}(${s.role})`).join('; '),
    ];
    if (analysisB && diffMap) {
      baseCells.push(
        b?.outcomeLabel ?? '',
        b?.newProductSharePct ?? '',
        d?.statusLabel ?? '',
        d?.deltaNewProductPct ?? '',
        d?.fingerprintSimilarityPct ?? '',
        d?.gainedRfs.map((r) => r.toFixed(2)).join('; ') ?? '',
        d?.lostRfs.map((r) => r.toFixed(2)).join('; ') ?? ''
      );
    }
    rows.push(baseCells.map(csvCell).join(','));
  }

  return rows.join('\n');
}

// ---------------------------------------------------------------------------
// PLATE & TLC REPRODUCIBILITY ENGINE (Pairwise + N×N Multi-Plate Diagnostics)
// ---------------------------------------------------------------------------

export type ReproducibilityVerdict = 'high' | 'systematic-drift' | 'moderate' | 'poor';
export type WellReproStatus = 'reproducible' | 'drifted' | 'divergent' | 'missing';

export interface MatchedSpotPair {
  well: string;
  containerId: number;
  rowIdx: number;
  colIdx: number;
  rfA: number;
  rfB: number;
  meanRf: number;
  deltaRf: number; // signed rfB - rfA
  areaA: number;
  areaB: number;
  deltaArea: number; // signed areaB - areaA
  strengthA: number;
  strengthB: number;
  withinTol: boolean;
  /** Plate B's Rf after lining Plate B up with Plate A (same as rfB when no line-up helped). */
  rfBLinedUp: number;
  /** rfBLinedUp − rfA */
  deltaRfLinedUp: number;
}

export interface WellReproducibilityCell {
  well: string;
  containerId: number;
  rowIdx: number;
  colIdx: number;
  status: WellReproStatus;
  statusLabel: string;
  similarityPct: number;
  driftCorrectedSimPct: number;
  spotCountA: number;
  spotCountB: number;
  spotCountDiff: number; // spotCountB - spotCountA
  matchedSpots: number; // strict within rfTolerance
  looseMatchedSpots: number; // within extended drift window
  unmatchedA: number;
  unmatchedB: number;
  spotF1Pct: number;
  meanSignedDeltaRf: number | null;
  maxAbsDeltaRf: number | null;
  maxAbsDeltaArea: number | null;
  onlyInARfs: number[];
  onlyInBRfs: number[];
  /** Lane-trace match without line-up (0..100), when both exports carry lane traces. */
  traceSimilarityPct: number | null;
  /** Lane-trace match after lining Plate B up (0..100). */
  traceAlignedSimPct: number | null;
  /**
   * Lane-trace match for each light channel on its own (0..100), as photographed and after the
   * same line-up as the headline match. `signal` says how clearly that channel shows spots on the
   * weaker of the two plates (0 = blank in this channel, so its match says little).
   */
  traceByChannel?: Partial<Record<TlcChannelNorm, ChannelTraceMatch>>;
  /**
   * The well's headline match (0..100) for plots: the lined-up lane-trace match when both
   * exports carry traces, otherwise the better of the raw / lined-up spot-list similarity.
   */
  matchPct: number;
}

export interface ChannelTraceMatch {
  raw: number;
  aligned: number;
  signal: number;
}

export interface PlateReproducibilityReport {
  datasetIdA: string;
  datasetIdB: string;
  labelA: string;
  labelB: string;
  rfTolerance: number;
  verdict: ReproducibilityVerdict;
  verdictLabel: string;
  verdictExplanation: string;
  sharedWellCount: number;
  reproducibleWellCount: number;
  driftedWellCount: number;
  divergentWellCount: number;
  meanSimilarityPct: number;
  driftCorrectedMeanSimPct: number;
  medianSimilarityPct: number;
  spotF1Pct: number;
  driftCorrectedSpotF1Pct: number;
  exactCountAgreementPct: number;
  totalSpotsA: number;
  totalSpotsB: number;
  strictMatchedCount: number;
  rfBias: number | null; // mean(rfB - rfA)
  rfSd: number | null; // SD of (rfB - rfA)
  rfRmsd: number | null;
  rfMad: number | null; // mean |rfB - rfA|
  rfPearsonR: number | null;
  rfSlope: number | null;
  rfIntercept: number | null;
  areaMaePct: number | null;
  areaPearsonR: number | null;
  columnMeanDeltaRf: Array<number | null>; // length 9 (Cols 1..9)
  rowMeanDeltaRf: Array<number | null>; // length 6 (Rows A..F)
  rowMeanSimPct: Array<number | null>; // length 6 (Rows A..F)
  colMeanSimPct: Array<number | null>; // length 9 (Cols 1..9)
  wells: WellReproducibilityCell[];
  byContainerId: Record<number, WellReproducibilityCell>;
  matchedPairs: MatchedSpotPair[];
  discrepantWells: WellReproducibilityCell[];
  /** How Plate B was lined up with Plate A before the "aligned" scores (one entry per plate half). */
  alignment: RfAlignment[];
  /** Plain-language summary of the alignment, e.g. "upper half +0.035 Rf, lower half +0.016 Rf". */
  alignmentSummary: string;
  /** Wells where both plates have lane traces (then traces decide the well status). */
  traceWellCount: number;
  meanTraceSimPct: number | null;
  meanTraceAlignedSimPct: number | null;
  /** Plate headline match (mean of the wells' matchPct) and what it is based on. */
  matchPct: number;
  matchBasis: 'traces' | 'spots';
  rowMeanMatchPct: Array<number | null>;
  colMeanMatchPct: Array<number | null>;
  /** Rf agreement of the matched spots after lining Plate B up. */
  rfBiasLinedUp: number | null;
  rfSdLinedUp: number | null;
  rfRmsdLinedUp: number | null;
  rfPearsonRLinedUp: number | null;
  rfSlopeLinedUp: number | null;
  rfInterceptLinedUp: number | null;
  columnMeanDeltaRfLinedUp: Array<number | null>;
}

export interface MultiPlateReproMatrixCell {
  rowIndex: number;
  colIndex: number;
  datasetIdA: string;
  datasetIdB: string;
  labelA: string;
  labelB: string;
  meanSimilarityPct: number;
  driftCorrectedMeanSimPct: number;
  spotF1Pct: number;
  rfRmsd: number | null;
  rfBias: number | null;
  verdict: ReproducibilityVerdict;
  verdictLabel: string;
  matchPct: number;
  matchBasis: 'traces' | 'spots';
}

const WELL_REPRO_STATUS_LABELS: Record<WellReproStatus, string> = {
  reproducible: 'Reproducible',
  drifted: 'Matches after line-up',
  divergent: 'Divergent',
  missing: 'Missing Well',
};

function roundTo(v: number, decimals: number): number {
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
}

function pearsonAndLinearFit(
  xs: number[],
  ys: number[]
): { r: number | null; slope: number | null; intercept: number | null } {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return { r: null, slope: null, intercept: null };
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  if (sxx <= 1e-12 || syy <= 1e-12) {
    return { r: null, slope: null, intercept: null };
  }
  const r = sxy / Math.sqrt(sxx * syy);
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  return {
    r: roundTo(Math.max(-1, Math.min(1, r)), 4),
    slope: roundTo(slope, 3),
    intercept: roundTo(intercept, 4),
  };
}

function computeNormalizedSpotAreaPct(spot: ClassifiedSpot, laneSpots: ClassifiedSpot[]): number {
  if (spot.areaPct !== null && Number.isFinite(spot.areaPct)) return spot.areaPct;
  const totalWeight = laneSpots.reduce((acc, s) => acc + Math.max(0.01, s.weight), 0) || 1;
  return roundTo((Math.max(0.01, spot.weight) / totalWeight) * 100, 1);
}

/**
 * Greedy minimum-distance bipartite spot matcher between two lanes within maxDist.
 */
function matchSpotsOptimalGreedy(
  spotsA: ClassifiedSpot[],
  spotsB: ClassifiedSpot[],
  maxDist: number
): {
  pairs: Array<{ idxA: number; idxB: number; deltaRf: number }>;
  unmatchedA: number[];
  unmatchedB: number[];
} {
  const candidates: Array<{ idxA: number; idxB: number; absDiff: number; deltaRf: number }> = [];
  for (let i = 0; i < spotsA.length; i += 1) {
    for (let j = 0; j < spotsB.length; j += 1) {
      const deltaRf = spotsB[j].rf - spotsA[i].rf;
      const absDiff = Math.abs(deltaRf);
      if (absDiff <= maxDist) {
        candidates.push({ idxA: i, idxB: j, absDiff, deltaRf });
      }
    }
  }
  candidates.sort((a, b) => a.absDiff - b.absDiff);

  const usedA = new Set<number>();
  const usedB = new Set<number>();
  const pairs: Array<{ idxA: number; idxB: number; deltaRf: number }> = [];

  for (const c of candidates) {
    if (usedA.has(c.idxA) || usedB.has(c.idxB)) continue;
    usedA.add(c.idxA);
    usedB.add(c.idxB);
    pairs.push({ idxA: c.idxA, idxB: c.idxB, deltaRf: c.deltaRf });
  }

  const unmatchedA: number[] = [];
  const unmatchedB: number[] = [];
  for (let i = 0; i < spotsA.length; i += 1) if (!usedA.has(i)) unmatchedA.push(i);
  for (let j = 0; j < spotsB.length; j += 1) if (!usedB.has(j)) unmatchedB.push(j);

  return { pairs, unmatchedA, unmatchedB };
}

/**
 * How much a spot counts when judging reproducibility.
 * Spots sitting on the origin (undissolved residue, spotting marks) or riding the solvent
 * front (front artefacts, co-running junk) are unreliable, so they count less — but are not
 * ignored, since a polar product that stays on the baseline can still be real.
 */
export function rfEdgeWeight(rf: number): number {
  const EDGE_LOW = 0.1;
  const EDGE_HIGH = 0.9;
  const FLOOR = 0.3;
  if (rf < EDGE_LOW) return FLOOR + (1 - FLOOR) * Math.max(0, (rf - 0.02) / (EDGE_LOW - 0.02));
  if (rf > EDGE_HIGH) return FLOOR + (1 - FLOOR) * Math.max(0, (0.98 - rf) / (0.98 - EDGE_HIGH));
  return 1;
}

/** Combined importance of a spot: faint spots and origin/front spots matter less. */
export function reproSpotImportance(spot: { rf: number; strength: number }): number {
  const strengthPart = 0.35 + 0.65 * Math.min(1, Math.max(0, spot.strength) / 0.6);
  return strengthPart * rfEdgeWeight(spot.rf);
}

/** A spot strong enough (and away from origin/front) that missing it means the lanes really differ. */
const KEY_SPOT_IMPORTANCE = 0.85;

/** Rf mapping that lines Plate B up with Plate A: rfB ≈ offset + stretch · rfA. */
export interface RfAlignment {
  group: 'lower' | 'upper' | 'all';
  offset: number;
  stretch: number;
  pairCount: number;
  /** offset + stretch·0.5 − 0.5: how far Plate B's mid-plate spots sit from Plate A's. */
  shiftAtMidRf: number;
  applied: boolean;
  /**
   * Extra shift that changes smoothly across the plate (uneven solvent front):
   * tilt0 + tilt1·u + tilt2·u², with u = lane position in this half scaled to −1…+1.
   */
  tilt: [number, number, number];
  /** Lane ids at the two ends of this half (u = −1 and u = +1). */
  laneRange: [number, number];
  /** Largest extra tilt shift across this half, in Rf (0 when the front was even). */
  tiltSpanRf: number;
}

/** Rf that Plate B's spot would have had on Plate A, using the half fit plus the tilt. */
export function alignRfToPlateA(rfB: number, laneId: number, al: RfAlignment): number {
  const u = laneTiltCoord(laneId, al.laneRange);
  const extra = al.tilt[0] + al.tilt[1] * u + al.tilt[2] * u * u;
  const full = (rfB - al.offset - extra) / (al.stretch || 1);
  // Material sitting on the origin, or riding with the solvent front, does not move with a
  // chamber/plate shift — fade the correction out at both ends.
  const fade = Math.max(0, Math.min(1, rfB / 0.12, (1 - rfB) / 0.12));
  return Math.max(0, Math.min(1, rfB + (full - rfB) * fade));
}

function laneTiltCoord(laneId: number, range: [number, number]): number {
  const [lo, hi] = range;
  if (hi <= lo) return 0;
  return Math.max(-1, Math.min(1, ((laneId - lo) / (hi - lo)) * 2 - 1));
}

/** Solves a small dense linear system (Gaussian elimination with partial pivoting). */
function solveSmallLinear(m: number[][], v: number[]): number[] | null {
  const n = v.length;
  const a = m.map((row, i) => [...row, v[i]]);
  for (let c = 0; c < n; c += 1) {
    let piv = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(a[r][c]) > Math.abs(a[piv][c])) piv = r;
    if (Math.abs(a[piv][c]) < 1e-12) return null;
    [a[c], a[piv]] = [a[piv], a[c]];
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k <= n; k += 1) a[r][k] -= f * a[c][k];
    }
  }
  return a.map((row, i) => row[n] / row[i]);
}

/**
 * Robust fit of the per-lane leftover shift as a smooth curve across the plate
 * (constant + slope + curvature in lane position). Needs several lanes; otherwise flat.
 */
function fitTilt(laneShifts: Array<{ u: number; shift: number; n: number }>): [number, number, number] {
  let pts = laneShifts.filter((p) => p.n >= 1);
  if (pts.length < 5) return [0, 0, 0];
  const degree = pts.length >= 9 ? 2 : 1;
  let coef: number[] = [0, 0, 0];
  for (let iter = 0; iter < 3; iter += 1) {
    const k = degree + 1;
    const ata = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    const atb = new Array<number>(k).fill(0);
    for (const p of pts) {
      const basis = [1, p.u, p.u * p.u].slice(0, k);
      const w = Math.min(3, p.n);
      for (let i = 0; i < k; i += 1) {
        atb[i] += w * basis[i] * p.shift;
        for (let j = 0; j < k; j += 1) ata[i][j] += w * basis[i] * basis[j];
      }
    }
    const sol = solveSmallLinear(ata, atb);
    if (!sol) return [0, 0, 0];
    coef = [sol[0], sol[1] ?? 0, sol[2] ?? 0];
    const res = pts.map((p) => p.shift - (coef[0] + coef[1] * p.u + coef[2] * p.u * p.u));
    const absRes = res.map(Math.abs).sort((x, y) => x - y);
    const mad = absRes[Math.floor(absRes.length / 2)] * 1.4826;
    const cut = Math.max(0.012, 2.5 * mad);
    const kept = pts.filter((_, i) => Math.abs(res[i]) <= cut);
    if (kept.length < 5 || kept.length === pts.length) break;
    pts = kept;
  }
  return [roundTo(coef[0], 4), roundTo(coef[1], 4), roundTo(coef[2], 4)];
}

function laneHalfGroup(laneId: number, useHalves: boolean): 'lower' | 'upper' | 'all' {
  if (!useHalves) return 'all';
  return laneId < 27 ? 'lower' : 'upper';
}

/**
 * Fits rfB = offset + stretch·rfA from strong, mid-plate spots that pair up between the two
 * plates (robust: re-matches around the first fit and drops outliers). Falls back to a pure
 * shift when there are few pairs, and to no change when there are very few.
 */
function fitRfAlignment(
  lanePairs: Array<{ laneId: number; spotsA: ClassifiedSpot[]; spotsB: ClassifiedSpot[] }>,
  group: 'lower' | 'upper' | 'all',
  rfTolerance: number
): RfAlignment {
  const isAnchor = (s: ClassifiedSpot) => s.strength >= 0.35 && s.rf >= 0.08 && s.rf <= 0.92;
  const anchors = lanePairs.map((lp) => ({
    a: lp.spotsA.filter(isAnchor),
    b: lp.spotsB.filter(isAnchor),
  }));

  const collect = (offset: number, stretch: number, window: number) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const { a, b } of anchors) {
      const mappedA = a.map((s) => ({ ...s, rf: offset + stretch * s.rf }));
      const m = matchSpotsOptimalGreedy(mappedA, b, window);
      for (const p of m.pairs) {
        xs.push(a[p.idxA].rf);
        ys.push(b[p.idxB].rf);
      }
    }
    return { xs, ys };
  };

  const median = (v: number[]) => {
    const s = [...v].sort((p, q) => p - q);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
  };

  const fit = (xs: number[], ys: number[]): { offset: number; stretch: number } => {
    if (xs.length < 8) return { offset: median(ys.map((y, i) => y - xs[i])), stretch: 1 };
    let keepX = xs;
    let keepY = ys;
    let offset = 0;
    let stretch = 1;
    for (let iter = 0; iter < 3; iter += 1) {
      const lf = pearsonAndLinearFit(keepX, keepY);
      if (lf.slope === null || lf.intercept === null) {
        return { offset: median(ys.map((y, i) => y - xs[i])), stretch: 1 };
      }
      stretch = Math.max(0.8, Math.min(1.25, lf.slope));
      offset = lf.intercept + (lf.slope - stretch) * (keepX.reduce((a, b) => a + b, 0) / keepX.length);
      const res = xs.map((x, i) => ys[i] - (offset + stretch * x));
      const mad = median(res.map((r) => Math.abs(r - median(res)))) * 1.4826;
      const cut = Math.max(0.015, 2.5 * mad);
      const nx: number[] = [];
      const ny: number[] = [];
      res.forEach((r, i) => {
        if (Math.abs(r) <= cut) {
          nx.push(xs[i]);
          ny.push(ys[i]);
        }
      });
      if (nx.length < 8) break;
      keepX = nx;
      keepY = ny;
    }
    return { offset, stretch };
  };

  // Pass 1: wide window, shift only (robust median) to get close.
  const first = collect(0, 1, 0.12);
  const laneIds = lanePairs.map((lp) => lp.laneId);
  const laneRange: [number, number] = laneIds.length
    ? [Math.min(...laneIds), Math.max(...laneIds)]
    : [0, 0];
  if (first.xs.length < 3) {
    return {
      group, offset: 0, stretch: 1, pairCount: first.xs.length, shiftAtMidRf: 0, applied: false,
      tilt: [0, 0, 0], laneRange, tiltSpanRf: 0,
    };
  }
  const shift0 = median(first.ys.map((y, i) => y - first.xs[i]));
  // Pass 2: re-match around that shift with a tighter window, then fit shift + stretch.
  const second = collect(shift0, 1, Math.max(0.05, rfTolerance * 1.7));
  const { offset, stretch } = fit(second.xs, second.ys);
  // Pass 3: re-match around the full fit and refit, so stretched plates pair up correctly.
  const third = collect(offset, stretch, Math.max(0.04, rfTolerance * 1.4));
  const final = third.xs.length >= 3 ? fit(third.xs, third.ys) : { offset, stretch };

  // Leftover shift per lane (median over that lane's paired strong spots), then a smooth
  // curve across the plate through those: solvent fronts often run unevenly from side to side.
  const laneShifts: Array<{ u: number; shift: number; n: number }> = [];
  lanePairs.forEach((lp, li) => {
    const { a, b } = anchors[li];
    const mappedA = a.map((sp) => ({ ...sp, rf: final.offset + final.stretch * sp.rf }));
    const m = matchSpotsOptimalGreedy(mappedA, b, 0.08);
    if (!m.pairs.length) return;
    laneShifts.push({ u: laneTiltCoord(lp.laneId, laneRange), shift: median(m.pairs.map((p) => p.deltaRf)), n: m.pairs.length });
  });
  const tilt = fitTilt(laneShifts);
  let tiltSpanRf = 0;
  for (let u = -1; u <= 1.0001; u += 0.1) {
    tiltSpanRf = Math.max(tiltSpanRf, Math.abs(tilt[0] + tilt[1] * u + tilt[2] * u * u));
  }

  const shiftAtMidRf = final.offset + tilt[0] + final.stretch * 0.5 - 0.5;
  return {
    group,
    offset: roundTo(final.offset, 4),
    stretch: roundTo(final.stretch, 4),
    pairCount: third.xs.length,
    shiftAtMidRf: roundTo(shiftAtMidRf, 4),
    applied: true,
    tilt,
    laneRange,
    tiltSpanRf: roundTo(tiltSpanRf, 4),
  };
}

/** Largest extra per-lane correction on top of the half-plate line-up (Rf units). */
const MAX_LANE_NUDGE = 0.05;

/**
 * Small extra per-lane shift on top of the half-plate line-up. Solvent fronts are rarely
 * perfectly flat, so neighbouring lanes run slightly differently. Uses only strong mid-plate
 * spots that pair up, needs at least two of them to agree, and is capped at ±MAX_LANE_NUDGE
 * so a genuinely new or missing spot cannot be "corrected" away. Returns the amount to
 * subtract from Plate B's (already half-aligned) Rf values.
 */
function laneResidualShift(
  spotsA: ClassifiedSpot[],
  spotsB: ClassifiedSpot[],
  alignedRfB: number[],
  rfTolerance: number
): number {
  const isAnchor = (s: { rf: number; strength: number }) => s.strength >= 0.35 && s.rf >= 0.08 && s.rf <= 0.92;
  const a = spotsA.filter(isAnchor);
  const bIdx = spotsB.map((_, i) => i).filter((i) => isAnchor({ rf: alignedRfB[i], strength: spotsB[i].strength }));
  const b = bIdx.map((i) => ({ ...spotsB[i], rf: alignedRfB[i] }));
  if (a.length < 2 || b.length < 2) return 0;
  const m = matchSpotsOptimalGreedy(a, b, Math.max(0.045, rfTolerance * 1.6));
  if (m.pairs.length < 2) return 0;
  const deltas = m.pairs.map((p) => p.deltaRf).sort((x, y) => x - y);
  const mid = deltas.length % 2 ? deltas[(deltas.length - 1) / 2] : (deltas[deltas.length / 2 - 1] + deltas[deltas.length / 2]) / 2;
  // The pairs must agree with each other — otherwise this is a real difference, not a lane shift.
  const spread = deltas[deltas.length - 1] - deltas[0];
  if (spread > 0.04) return 0;
  return Math.max(-MAX_LANE_NUDGE, Math.min(MAX_LANE_NUDGE, mid));
}

/**
 * Importance-weighted spot agreement between two lanes (0..100).
 * Every spot counts by {@link reproSpotImportance}; a pair counts by the smaller of the two.
 */
function weightedSpotAgreement(
  spotsA: ClassifiedSpot[],
  spotsB: ClassifiedSpot[],
  tol: number
): { f1Pct: number; pairs: Array<{ idxA: number; idxB: number; deltaRf: number }>; unmatchedA: number[]; unmatchedB: number[] } {
  const m = matchSpotsOptimalGreedy(spotsA, spotsB, tol);
  const wA = spotsA.reduce((acc, s) => acc + reproSpotImportance(s), 0);
  const wB = spotsB.reduce((acc, s) => acc + reproSpotImportance(s), 0);
  let matched = 0;
  for (const p of m.pairs) {
    const ia = reproSpotImportance(spotsA[p.idxA]);
    const ib = reproSpotImportance(spotsB[p.idxB]);
    matched += ia + ib;
  }
  const f1Pct = wA + wB <= 1e-9 ? 100 : roundTo((matched / (wA + wB)) * 100, 1);
  return { f1Pct, ...m };
}

/** Rf → Plate B's Rf for the same material (inverse of alignRfToPlateA), plus an extra lane nudge. */
function plateAToBRf(rfA: number, laneId: number, al: RfAlignment, nudge: number): number {
  const u = laneTiltCoord(laneId, al.laneRange);
  const extra = al.tilt[0] + al.tilt[1] * u + al.tilt[2] * u * u;
  const full = al.applied ? al.offset + extra + al.stretch * rfA : rfA;
  const fade = Math.max(0, Math.min(1, rfA / 0.12, (1 - rfA) / 0.12));
  return rfA + (full + nudge - rfA) * fade;
}

function sampleTrace(trace: number[], rf: number): number {
  const x = Math.max(0, Math.min(trace.length - 1, rf * (trace.length - 1)));
  const k = Math.floor(x);
  const k2 = Math.min(trace.length - 1, k + 1);
  const f = x - k;
  return trace[k] * (1 - f) + trace[k2] * f;
}

/**
 * Shape match (weighted correlation, 0..100) of two lane traces, with Plate B read at
 * mapB(rf). Origin and front regions count less, the same as for spots.
 */
function traceMatchPct(traceA: number[], traceB: number[], mapB: (rfA: number) => number): number | null {
  let sw = 0;
  let sa = 0;
  let sb = 0;
  const pts: Array<{ w: number; a: number; b: number }> = [];
  for (let i = 0; i < traceA.length; i += 1) {
    const rf = i / (traceA.length - 1);
    if (rf < 0.02 || rf > 0.98) continue;
    const w = rfEdgeWeight(rf);
    const a = traceA[i];
    const b = sampleTrace(traceB, mapB(rf));
    pts.push({ w, a, b });
    sw += w;
    sa += w * a;
    sb += w * b;
  }
  if (sw <= 0) return null;
  const ma = sa / sw;
  const mb = sb / sw;
  let cab = 0;
  let caa = 0;
  let cbb = 0;
  for (const p of pts) {
    cab += p.w * (p.a - ma) * (p.b - mb);
    caa += p.w * (p.a - ma) ** 2;
    cbb += p.w * (p.b - mb) ** 2;
  }
  // Two empty (flat) lanes are the same; one flat and one with spots are not.
  const flatA = caa / sw < 1e-3;
  const flatB = cbb / sw < 1e-3;
  if (flatA && flatB) return 100;
  if (flatA || flatB) return 0;
  return roundTo(Math.max(0, cab / Math.sqrt(caa * cbb)) * 100, 1);
}

/** Largest extra per-lane shift searched on top of the plate line-up (Rf units). */
const TRACE_NUDGE_RANGE = 0.04;
/** Widest per-lane shift searched when fitting the plate line-up from traces (Rf units). */
const TRACE_FIT_RANGE = 0.12;

/**
 * How clearly spots stand out in a trace between origin and front, in units of the trace's
 * own noise (so channels with different brightness scales compare fairly). ~0 = blank lane.
 */
function traceSignal(trace: number[]): number {
  const vals: number[] = [];
  for (let i = 0; i < trace.length; i += 1) {
    const rf = i / (trace.length - 1);
    if (rf >= 0.05 && rf <= 0.95) vals.push(trace[i]);
  }
  if (vals.length < 10) return 0;
  const sorted = [...vals].sort((x, y) => x - y);
  const med = sorted[Math.floor(sorted.length / 2)];
  const diffs: number[] = [];
  for (let i = 1; i < vals.length; i += 1) diffs.push(Math.abs(vals[i] - vals[i - 1]));
  diffs.sort((x, y) => x - y);
  // Point-to-point noise (robust), so broad smears don't count as noise.
  const noise = Math.max(1e-6, diffs[Math.floor(diffs.length / 2)] * 1.4826 / Math.SQRT2);
  const top = sorted[Math.floor(sorted.length * 0.98)];
  return Math.max(0, (top - med) / noise - 3);
}

/** The channels both lanes have, each weighted by how much real signal it carries. */
function traceChannels(
  laneA: PipelineLane,
  laneB: PipelineLane,
  channelMode: TlcChannelViewMode
): Array<{ a: number[]; b: number[]; w: number }> {
  const ta = laneA.traceByChannel;
  const tb = laneB.traceByChannel;
  if (!ta || !tb) return [];
  const chans = (channelMode === 'merged' ? (['UV254', 'UV366', 'White'] as TlcChannelNorm[]) : [channelMode]).filter(
    (c) => ta[c] && tb[c]
  );
  const items = chans.map((c) => {
    const sa = traceSignal(ta[c]!);
    const sb = traceSignal(tb[c]!);
    // A channel counts by how clear it is on the weaker of the two plates.
    return { a: ta[c]!, b: tb[c]!, w: Math.min(sa, sb) };
  });
  const total = items.reduce((acc, it) => acc + it.w, 0);
  if (total <= 1e-9) return items.map((it) => ({ ...it, w: 1 / Math.max(1, items.length) }));
  return items.map((it) => ({ ...it, w: it.w / total }));
}

function weightedTraceMatch(
  chans: Array<{ a: number[]; b: number[]; w: number }>,
  mapB: (rf: number) => number
): number {
  let sum = 0;
  for (const c of chans) sum += c.w * (traceMatchPct(c.a, c.b, mapB) ?? 0);
  return sum;
}

/** Best plain shift (faded at origin/front) of Plate B's lane against Plate A's, by trace. */
function bestTraceShift(
  chans: Array<{ a: number[]; b: number[]; w: number }>,
  range: number
): { shift: number; match: number } {
  let best = { shift: 0, match: -Infinity, score: -Infinity };
  for (let d = -range; d <= range + 1e-9; d += 0.005) {
    const m = weightedTraceMatch(chans, (rf) => rf + d * Math.max(0, Math.min(1, rf / 0.12, (1 - rf) / 0.12)));
    const score = m - Math.abs(d) * 10;
    if (score > best.score) best = { shift: d, match: m, score };
  }
  return { shift: roundTo(best.shift, 4), match: best.match };
}

/**
 * Line-up of one plate half fitted from lane traces: each lane's best shift, then a smooth
 * curve across the half (offset + side-to-side tilt). Only lanes with a clear trace match
 * vote, so blank or very different lanes don't drag the fit.
 */
function fitTraceAlignment(
  lanes: Array<{ laneId: number; chans: Array<{ a: number[]; b: number[]; w: number }> }>,
  group: 'lower' | 'upper' | 'all'
): RfAlignment | null {
  const ids = lanes.map((l) => l.laneId);
  if (!ids.length) return null;
  const laneRange: [number, number] = [Math.min(...ids), Math.max(...ids)];
  const votes: Array<{ u: number; shift: number; n: number }> = [];
  for (const l of lanes) {
    if (!l.chans.length) continue;
    const b = bestTraceShift(l.chans, TRACE_FIT_RANGE);
    if (b.match >= 70) votes.push({ u: laneTiltCoord(l.laneId, laneRange), shift: b.shift, n: 1 });
  }
  if (votes.length < 5) return null;
  const tilt = fitTilt(votes);
  let tiltSpanRf = 0;
  const mid = tilt[0];
  for (let u = -1; u <= 1.0001; u += 0.1) {
    tiltSpanRf = Math.max(tiltSpanRf, Math.abs(tilt[1] * u + tilt[2] * u * u + tilt[0] - mid));
  }
  return {
    group,
    offset: 0,
    stretch: 1,
    pairCount: votes.length,
    shiftAtMidRf: roundTo(mid, 4),
    applied: true,
    tilt,
    laneRange,
    tiltSpanRf: roundTo(tiltSpanRf, 4),
  };
}

/**
 * Raw and lined-up lane-trace match for one well (channels weighted by how much signal they
 * carry). Returns nulls when either export has no traces.
 */
function wellTraceMatch(
  laneA: PipelineLane,
  laneB: PipelineLane,
  channelMode: TlcChannelViewMode,
  al: RfAlignment
): { raw: number | null; aligned: number | null; byChannel: Partial<Record<TlcChannelNorm, ChannelTraceMatch>> } {
  const chans = traceChannels(laneA, laneB, channelMode);
  if (!chans.length) return { raw: null, aligned: null, byChannel: {} };
  const laneId = laneB.laneId;
  let bestScore = -Infinity;
  let bestMatch = 0;
  let bestNudge = 0;
  for (let nudge = -TRACE_NUDGE_RANGE; nudge <= TRACE_NUDGE_RANGE + 1e-9; nudge += 0.005) {
    const m = weightedTraceMatch(chans, (rf) => plateAToBRf(rf, laneId, al, nudge));
    // Prefer small nudges when the match is about equal.
    const score = m - Math.abs(nudge) * 20;
    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
      bestNudge = nudge;
    }
  }
  const raw = roundTo(weightedTraceMatch(chans, (rf) => rf), 1);
  const useAligned = bestMatch > raw;
  // Each channel on its own, read with the same line-up as the headline (one shift for the
  // whole lane, so a channel can't look better by sliding on its own).
  const byChannel: Partial<Record<TlcChannelNorm, ChannelTraceMatch>> = {};
  const ta = laneA.traceByChannel;
  const tb = laneB.traceByChannel;
  for (const c of ['UV254', 'UV366', 'White'] as TlcChannelNorm[]) {
    const a = ta?.[c];
    const b = tb?.[c];
    if (!a || !b) continue;
    const r = traceMatchPct(a, b, (rf) => rf) ?? 0;
    const lined = useAligned ? traceMatchPct(a, b, (rf) => plateAToBRf(rf, laneId, al, bestNudge)) ?? 0 : r;
    byChannel[c] = {
      raw: roundTo(r, 1),
      aligned: roundTo(Math.max(r, lined), 1),
      signal: roundTo(Math.min(traceSignal(a), traceSignal(b)), 1),
    };
  }
  return { raw, aligned: roundTo(Math.max(raw, bestMatch), 1), byChannel };
}

/**
 * Plate B's Rf at `rfB` moved onto Plate A's scale with the report's plate line-up (the
 * half-plate fit; a half without its own fit uses the other half's, as the scores do).
 */
export function lineUpRfForLane(report: PlateReproducibilityReport, laneId: number, rfB: number): number {
  const applied = report.alignment.filter((a) => a.applied && a.pairCount >= 6);
  if (!applied.length) return rfB;
  const group = report.alignment.some((a) => a.group === 'all') ? 'all' : laneId < 27 ? 'lower' : 'upper';
  const al = applied.find((a) => a.group === group) ?? applied[0];
  return alignRfToPlateA(rfB, laneId, al);
}

/** Gaussian smoothing of a series (sigma in samples). */
function smoothSeries(v: number[], sigma: number): number[] {
  if (sigma < 0.3) return [...v];
  const r = Math.ceil(sigma * 3);
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
  return v.map((_, i) => {
    let s = 0;
    let w = 0;
    for (let j = -r; j <= r; j += 1) {
      const q = i + j;
      if (q < 0 || q >= v.length) continue;
      s += v[q] * k[j + r];
      w += k[j + r];
    }
    return s / w;
  });
}

/**
 * Removes the slow background under the spots: a rolling minimum (wider than a spot)
 * followed by a rolling maximum of that ("rolling ball"), then smoothed.
 */
function displayBaselineRemoved(v: number[], half: number): number[] {
  const roll = (arr: number[], f: (a: number, b: number) => number) =>
    arr.map((_, i) => {
      let m = arr[i];
      for (let j = Math.max(0, i - half); j <= Math.min(arr.length - 1, i + half); j += 1) m = f(m, arr[j]);
      return m;
    });
  const base = smoothSeries(roll(roll(v, Math.min), Math.max), half / 2);
  return v.map((x, i) => Math.max(0, x - Math.min(x, base[i])));
}

/**
 * The lane's measured densitogram for display, scaled so its tallest spot is 1 (blank
 * baseline at 0). In 'merged' mode the channels are combined, each weighted by how clearly
 * spots stand out in it. Null when the export has no traces for this lane.
 */
export function measuredLaneTrace(
  lane: PipelineLane,
  channelMode: TlcChannelViewMode
): { rfGrid: number[]; values: number[] } | null {
  const tr = lane.traceByChannel;
  if (!tr) return null;
  const chans = (channelMode === 'merged' ? (['UV254', 'UV366', 'White'] as TlcChannelNorm[]) : [channelMode]).filter(
    (c) => tr[c] && tr[c]!.length > 10
  );
  if (!chans.length) return null;
  const n = tr[chans[0]]!.length;
  // Display only (scores use the raw trace): smooth out camera noise, and take away the slow
  // background (tailing, UV 366 glow) so spots stand out from a flat baseline.
  const ptsPerRf = n - 1;
  const scaled = chans.map((c) => {
    const t = displayBaselineRemoved(smoothSeries(tr[c]!, 0.012 * ptsPerRf), Math.round(0.07 * ptsPerRf));
    const inner = t.filter((_, i) => i / (n - 1) >= 0.03 && i / (n - 1) <= 0.97);
    const top = Math.max(...inner, 0);
    return { t: t.map((v) => (top > 1e-9 ? Math.max(0, v / top) : 0)), w: Math.max(0.05, traceSignal(tr[c]!)) };
  });
  const wSum = scaled.reduce((a, x) => a + x.w, 0);
  const values = Array.from({ length: n }, (_, i) => scaled.reduce((a, x) => a + x.t[i] * x.w, 0) / wSum);
  const peak = Math.max(...values.filter((_, i) => i / (n - 1) >= 0.03 && i / (n - 1) <= 0.97), 1e-9);
  return {
    rfGrid: values.map((_, i) => i / (n - 1)),
    values: values.map((v) => Math.min(1.2, v / peak)),
  };
}

/** Lane-trace match at or above this counts as the same lane. */
const TRACE_MATCH_PCT = 85;
/** With lane traces, the trace decides the well alone (hand-picked spot lists are too noisy to overrule it). */
const TRACE_SURE_PCT = TRACE_MATCH_PCT;

/**
 * Same Gaussian similarity as the lane view, but each spot counts by its importance:
 * origin/front spots count less, and darkness differences between two photos matter less
 * (spot strength is relative to the darkest spot in its lane, which changes between plates).
 */
function edgeWeightedSimilarityPct(spotsA: ClassifiedSpot[], spotsB: ClassifiedSpot[], sigma: number): number {
  const reweight = (spots: ClassifiedSpot[]) => spots.map((s) => ({ ...s, strength: reproSpotImportance(s) }));
  return computeChromatogramSimilarityPct(reweight(spotsA), reweight(spotsB), sigma);
}

/**
 * Evaluates full quantitative reproducibility between Plate A and Plate B:
 * - Similarity %, drift-corrected similarity %, strict & drift-corrected Spot Match F1
 * - Rf bias, SD, RMSD, MAD, Pearson r, linear regression slope/intercept
 * - Spot area MAE & Pearson r
 * - Row (A–F) and Column (1–9) marginal similarity & ΔRf profiles for tilt/edge detection
 * - Ranked discrepant wells and an actionable plain-English reproducibility verdict.
 */
export function evaluatePlateReproducibility(
  analysisA: PlateAnalysisResult,
  analysisB: PlateAnalysisResult,
  rfTolerance = 0.03,
  channelMode: TlcChannelViewMode = 'merged'
): PlateReproducibilityReport {
  const sigma = Math.max(0.022, rfTolerance);
  const looseWindow = Math.max(rfTolerance * 2.8, 0.09);

  const allIds = Array.from(
    new Set<number>([
      ...analysisA.lanes.map((l) => l.lane.containerId),
      ...analysisB.lanes.map((l) => l.lane.containerId),
    ])
  ).sort((a, b) => a - b);

  // First pass: collect loose matched spot pairs across all shared wells to estimate plate-wide Rf bias
  const matchedPairs: MatchedSpotPair[] = [];
  const perWellTemp: Array<{
    cid: number;
    well: string;
    rowIdx: number;
    colIdx: number;
    laneA: AnalyzedLane | undefined;
    laneB: AnalyzedLane | undefined;
    strictPairs: Array<{ idxA: number; idxB: number; deltaRf: number }>;
    strictUnmatchedA: number[];
    strictUnmatchedB: number[];
    loosePairs: Array<{ idxA: number; idxB: number; deltaRf: number }>;
    pairRefs: MatchedSpotPair[];
  }> = [];

  for (const cid of allIds) {
    const laneA = analysisA.byContainerId[cid];
    const laneB = analysisB.byContainerId[cid];
    const well = laneA?.lane.well || laneB?.lane.well || containerIdToWell(cid);
    const rowIdx = cid >= 0 && cid < 54 ? Math.floor(cid / 9) : -1;
    const colIdx = cid >= 0 && cid < 54 ? cid % 9 : -1;

    if (!laneA || !laneB) {
      perWellTemp.push({
        cid,
        well,
        rowIdx,
        colIdx,
        laneA,
        laneB,
        strictPairs: [],
        strictUnmatchedA: [],
        strictUnmatchedB: [],
        loosePairs: [],
        pairRefs: [],
      });
      continue;
    }

    const strictMatch = matchSpotsOptimalGreedy(laneA.spots, laneB.spots, rfTolerance);
    const looseMatch = matchSpotsOptimalGreedy(laneA.spots, laneB.spots, looseWindow);

    const pairRefs: MatchedSpotPair[] = [];
    for (const p of looseMatch.pairs) {
      const spA = laneA.spots[p.idxA];
      const spB = laneB.spots[p.idxB];
      const areaA = computeNormalizedSpotAreaPct(spA, laneA.spots);
      const areaB = computeNormalizedSpotAreaPct(spB, laneB.spots);
      const deltaRf = roundTo(spB.rf - spA.rf, 4);
      const pair: MatchedSpotPair = {
        well,
        containerId: cid,
        rowIdx,
        colIdx,
        rfA: spA.rf,
        rfB: spB.rf,
        meanRf: roundTo((spA.rf + spB.rf) / 2, 4),
        deltaRf,
        areaA,
        areaB,
        deltaArea: roundTo(areaB - areaA, 1),
        strengthA: spA.strength,
        strengthB: spB.strength,
        withinTol: Math.abs(deltaRf) <= rfTolerance + 1e-9,
        rfBLinedUp: spB.rf,
        deltaRfLinedUp: deltaRf,
      };
      matchedPairs.push(pair);
      pairRefs.push(pair);
    }

    perWellTemp.push({
      cid,
      well,
      rowIdx,
      colIdx,
      laneA,
      laneB,
      strictPairs: strictMatch.pairs,
      strictUnmatchedA: strictMatch.unmatchedA,
      strictUnmatchedB: strictMatch.unmatchedB,
      loosePairs: looseMatch.pairs,
      pairRefs,
    });
  }

  // Global Rf & Area error statistics across matched spot pairs
  let rfBias: number | null = null;
  let rfSd: number | null = null;
  let rfRmsd: number | null = null;
  let rfMad: number | null = null;
  let rfPearsonR: number | null = null;
  let rfSlope: number | null = null;
  let rfIntercept: number | null = null;
  let areaMaePct: number | null = null;
  let areaPearsonR: number | null = null;

  if (matchedPairs.length > 0) {
    const n = matchedPairs.length;
    const sumDelta = matchedPairs.reduce((acc, p) => acc + p.deltaRf, 0);
    const meanDelta = sumDelta / n;
    const sumSq = matchedPairs.reduce((acc, p) => acc + p.deltaRf * p.deltaRf, 0);
    const sumAbs = matchedPairs.reduce((acc, p) => acc + Math.abs(p.deltaRf), 0);
    const varDelta =
      n > 1
        ? matchedPairs.reduce((acc, p) => acc + (p.deltaRf - meanDelta) * (p.deltaRf - meanDelta), 0) /
          (n - 1)
        : 0;

    rfBias = roundTo(meanDelta, 4);
    rfSd = roundTo(Math.sqrt(Math.max(0, varDelta)), 4);
    rfRmsd = roundTo(Math.sqrt(sumSq / n), 4);
    rfMad = roundTo(sumAbs / n, 4);

    const rfFit = pearsonAndLinearFit(
      matchedPairs.map((p) => p.rfA),
      matchedPairs.map((p) => p.rfB)
    );
    rfPearsonR = rfFit.r;
    rfSlope = rfFit.slope;
    rfIntercept = rfFit.intercept;

    const sumAbsArea = matchedPairs.reduce((acc, p) => acc + Math.abs(p.deltaArea), 0);
    areaMaePct = roundTo(sumAbsArea / n, 1);
    areaPearsonR = pearsonAndLinearFit(
      matchedPairs.map((p) => p.areaA),
      matchedPairs.map((p) => p.areaB)
    ).r;
  }

  // Line Plate B up with Plate A. The two halves of a head-to-head plate are developed
  // from opposite ends, so each half gets its own shift + stretch.
  const sharedItems = perWellTemp.filter((it) => it.laneA && it.laneB);
  const useHalves =
    sharedItems.length > 0 &&
    sharedItems.every((it) => it.laneA!.lane.laneId >= 0 && it.laneA!.lane.laneId < 54) &&
    sharedItems.some((it) => it.laneA!.lane.laneId < 27) &&
    sharedItems.some((it) => it.laneA!.lane.laneId >= 27);
  const groupOf = (it: (typeof perWellTemp)[number]) => laneHalfGroup(it.laneA!.lane.laneId, useHalves);
  const groups: Array<'lower' | 'upper' | 'all'> = useHalves ? ['lower', 'upper'] : ['all'];
  const alignment: RfAlignment[] = groups.map((g) =>
    fitRfAlignment(
      sharedItems
        .filter((it) => groupOf(it) === g)
        .map((it) => ({ laneId: it.laneA!.lane.laneId, spotsA: it.laneA!.spots, spotsB: it.laneB!.spots })),
      g,
      rfTolerance
    )
  );
  // With lane traces in both exports, fit the line-up from the traces instead: they don't
  // depend on where anyone placed the spots.
  const traceLanes = sharedItems
    .map((it) => ({ it, chans: traceChannels(it.laneA!.lane, it.laneB!.lane, channelMode) }))
    .filter((x) => x.chans.length > 0);
  if (traceLanes.length >= sharedItems.length * 0.5) {
    groups.forEach((g, gi) => {
      const fitted = fitTraceAlignment(
        traceLanes.filter((x) => groupOf(x.it) === g).map((x) => ({ laneId: x.it.laneA!.lane.laneId, chans: x.chans })),
        g
      );
      if (fitted) alignment[gi] = fitted;
    });
  }
  // A half with too few pairs borrows the other half's fit rather than staying unaligned.
  const usable = alignment.filter((a) => a.applied && a.pairCount >= 6);
  const alignFor = (g: 'lower' | 'upper' | 'all'): RfAlignment => {
    const own = alignment.find((a) => a.group === g);
    if (own && own.applied && own.pairCount >= 6) return own;
    if (usable.length) return usable[0];
    return (
      own ?? {
        group: g, offset: 0, stretch: 1, pairCount: 0, shiftAtMidRf: 0, applied: false,
        tilt: [0, 0, 0], laneRange: [0, 0], tiltSpanRf: 0,
      }
    );
  };

  const halfName = { lower: 'lower half', upper: 'upper half', all: 'plate' } as const;
  const alignmentSummary = alignment
    .filter((a) => a.applied)
    .map(
      (a) =>
        `${halfName[a.group]} ${a.shiftAtMidRf >= 0 ? '+' : '−'}${Math.abs(a.shiftAtMidRf).toFixed(3)} Rf` +
        (Math.abs(a.stretch - 1) >= 0.03 ? ` (stretch ×${a.stretch.toFixed(2)})` : '') +
        (a.tiltSpanRf >= 0.01 ? `, varying by up to ${a.tiltSpanRf.toFixed(3)} Rf from side to side` : '')
    )
    .join(', ');

  // Second pass: per-well reproducibility cells, drift-corrected metrics, and row/col marginals
  const wells: WellReproducibilityCell[] = [];
  const byContainerId: Record<number, WellReproducibilityCell> = {};

  let sharedWellCount = 0;
  let reproducibleWellCount = 0;
  let driftedWellCount = 0;
  let divergentWellCount = 0;
  let exactCountMatches = 0;
  let totalSpotsA = 0;
  let totalSpotsB = 0;
  let strictMatchedCount = 0;
  let driftCorrectedMatchedCount = 0;
  let weightTotal = 0;
  let weightMatchedRaw = 0;
  let weightMatchedAligned = 0;

  const sims: number[] = [];
  let traceWellCount = 0;
  const traceRawSims: number[] = [];
  const traceAlignedSims: number[] = [];
  const driftCorrectedSims: number[] = [];

  const rowSimSums = new Array<number>(6).fill(0);
  const rowSimCnts = new Array<number>(6).fill(0);
  const colSimSums = new Array<number>(9).fill(0);
  const colSimCnts = new Array<number>(9).fill(0);

  const rowDrfSums = new Array<number>(6).fill(0);
  const rowDrfCnts = new Array<number>(6).fill(0);
  const colDrfSums = new Array<number>(9).fill(0);
  const colDrfCnts = new Array<number>(9).fill(0);

  for (const p of matchedPairs) {
    if (p.rowIdx >= 0 && p.rowIdx < 6) {
      rowDrfSums[p.rowIdx] += p.deltaRf;
      rowDrfCnts[p.rowIdx] += 1;
    }
    if (p.colIdx >= 0 && p.colIdx < 9) {
      colDrfSums[p.colIdx] += p.deltaRf;
      colDrfCnts[p.colIdx] += 1;
    }
  }

  for (const item of perWellTemp) {
    const { cid, well, rowIdx, colIdx, laneA, laneB } = item;
    if (!laneA || !laneB) {
      const cell: WellReproducibilityCell = {
        well,
        containerId: cid,
        rowIdx,
        colIdx,
        status: 'missing',
        statusLabel: WELL_REPRO_STATUS_LABELS.missing,
        similarityPct: 0,
        driftCorrectedSimPct: 0,
        spotCountA: laneA?.spots.length ?? 0,
        spotCountB: laneB?.spots.length ?? 0,
        spotCountDiff: (laneB?.spots.length ?? 0) - (laneA?.spots.length ?? 0),
        matchedSpots: 0,
        looseMatchedSpots: 0,
        unmatchedA: laneA?.spots.length ?? 0,
        unmatchedB: laneB?.spots.length ?? 0,
        spotF1Pct: 0,
        meanSignedDeltaRf: null,
        maxAbsDeltaRf: null,
        maxAbsDeltaArea: null,
        onlyInARfs: laneA ? laneA.spots.map((s) => s.rf) : [],
        onlyInBRfs: laneB ? laneB.spots.map((s) => s.rf) : [],
        traceSimilarityPct: null,
        traceAlignedSimPct: null,
        matchPct: 0,
      };
      wells.push(cell);
      byContainerId[cid] = cell;
      continue;
    }

    sharedWellCount += 1;
    const spotsA = laneA.spots;
    const spotsB = laneB.spots;
    totalSpotsA += spotsA.length;
    totalSpotsB += spotsB.length;

    const spotCountDiff = spotsB.length - spotsA.length;
    if (spotCountDiff === 0) exactCountMatches += 1;

    const similarityPct = edgeWeightedSimilarityPct(spotsA, spotsB, sigma);
    const al = alignFor(groupOf(item));
    const halfAlignedB = spotsB.map((sp) => alignRfToPlateA(sp.rf, laneB.lane.laneId, al));
    const laneNudge = laneResidualShift(spotsA, spotsB, halfAlignedB, rfTolerance);
    // Candidate line-ups for this lane: none, the half-plate fit, and the half-plate fit plus
    // this lane's own (capped, agreement-checked) nudge. A lane that did not move should not be
    // penalised by its half's shift, so the best-agreeing candidate is used.
    const candidates: ClassifiedSpot[][] = [
      spotsB,
      spotsB.map((sp, i) => ({ ...sp, rf: halfAlignedB[i] })),
      spotsB.map((sp, i) => ({ ...sp, rf: Math.max(0, Math.min(1, halfAlignedB[i] - laneNudge)) })),
    ];
    const rawAgree = weightedSpotAgreement(spotsA, spotsB, rfTolerance);
    let shiftedB = candidates[0];
    let alignedAgree = rawAgree;
    let driftCorrectedSimPct = similarityPct;
    for (const cand of candidates.slice(1)) {
      const ag = weightedSpotAgreement(spotsA, cand, rfTolerance);
      const sim = edgeWeightedSimilarityPct(spotsA, cand, sigma);
      if (ag.f1Pct + sim > alignedAgree.f1Pct + driftCorrectedSimPct + 0.5) {
        alignedAgree = ag;
        shiftedB = cand;
        driftCorrectedSimPct = sim;
      }
    }
    item.loosePairs.forEach((lp, k) => {
      const ref = item.pairRefs[k];
      if (!ref) return;
      ref.rfBLinedUp = roundTo(shiftedB[lp.idxB].rf, 4);
      ref.deltaRfLinedUp = roundTo(ref.rfBLinedUp - ref.rfA, 4);
    });
    const wTotal =
      spotsA.reduce((acc, s) => acc + reproSpotImportance(s), 0) +
      spotsB.reduce((acc, s) => acc + reproSpotImportance(s), 0);
    weightTotal += wTotal;
    weightMatchedRaw += (rawAgree.f1Pct / 100) * wTotal;
    weightMatchedAligned += (alignedAgree.f1Pct / 100) * wTotal;
    driftCorrectedMatchedCount += alignedAgree.pairs.length;

    const strictMatched = item.strictPairs.length;
    strictMatchedCount += strictMatched;

    const spotF1Pct = rawAgree.f1Pct;
    // A strong mid-plate spot with no partner means the lanes really differ; a faint spot
    // or one on the origin/front only lowers the score a little.
    const keyUnmatched = (agree: typeof rawAgree, bSpots: ClassifiedSpot[]) =>
      agree.unmatchedA.some((i) => reproSpotImportance(spotsA[i]) >= KEY_SPOT_IMPORTANCE) ||
      agree.unmatchedB.some((j) => reproSpotImportance(bSpots[j]) >= KEY_SPOT_IMPORTANCE);

    let meanSignedDeltaRf: number | null = null;
    let maxAbsDeltaRf: number | null = null;
    let maxAbsDeltaArea: number | null = null;

    if (item.loosePairs.length > 0) {
      let sDelta = 0;
      let mAbs = 0;
      let mArea = 0;
      for (const lp of item.loosePairs) {
        const spA = spotsA[lp.idxA];
        const spB = spotsB[lp.idxB];
        sDelta += lp.deltaRf;
        mAbs = Math.max(mAbs, Math.abs(lp.deltaRf));
        const aA = computeNormalizedSpotAreaPct(spA, spotsA);
        const aB = computeNormalizedSpotAreaPct(spB, spotsB);
        mArea = Math.max(mArea, Math.abs(aB - aA));
      }
      meanSignedDeltaRf = roundTo(sDelta / item.loosePairs.length, 3);
      maxAbsDeltaRf = roundTo(mAbs, 3);
      maxAbsDeltaArea = roundTo(mArea, 1);
    }

    // Lane traces, when both exports have them, judge the well: they need nobody to decide
    // where the spots are. The spot lists still veto a clear strong-spot difference unless the
    // traces agree very closely.
    const tr = wellTraceMatch(laneA.lane, laneB.lane, channelMode, al);
    if (tr.raw !== null) {
      traceWellCount += 1;
      traceRawSims.push(tr.raw);
      traceAlignedSims.push(tr.aligned ?? tr.raw);
    }
    const rawOk =
      tr.raw !== null
        ? tr.raw >= TRACE_MATCH_PCT && (tr.raw >= TRACE_SURE_PCT || !keyUnmatched(rawAgree, spotsB))
        : similarityPct >= 85 && rawAgree.f1Pct >= 80 && !keyUnmatched(rawAgree, spotsB);
    const alignedOk =
      tr.aligned !== null
        ? tr.aligned >= TRACE_MATCH_PCT && (tr.aligned >= TRACE_SURE_PCT || !keyUnmatched(alignedAgree, shiftedB))
        : driftCorrectedSimPct >= 84 && alignedAgree.f1Pct >= 78 && !keyUnmatched(alignedAgree, shiftedB);

    let status: WellReproStatus = 'divergent';
    if (rawOk) {
      status = 'reproducible';
      reproducibleWellCount += 1;
    } else if (alignedOk) {
      status = 'drifted';
      driftedWellCount += 1;
    } else {
      status = 'divergent';
      divergentWellCount += 1;
    }

    sims.push(similarityPct);
    driftCorrectedSims.push(driftCorrectedSimPct);

    if (rowIdx >= 0 && rowIdx < 6) {
      rowSimSums[rowIdx] += similarityPct;
      rowSimCnts[rowIdx] += 1;
    }
    if (colIdx >= 0 && colIdx < 9) {
      colSimSums[colIdx] += similarityPct;
      colSimCnts[colIdx] += 1;
    }

    const cell: WellReproducibilityCell = {
      well,
      containerId: cid,
      rowIdx,
      colIdx,
      status,
      statusLabel: WELL_REPRO_STATUS_LABELS[status],
      similarityPct,
      driftCorrectedSimPct,
      spotCountA: spotsA.length,
      spotCountB: spotsB.length,
      spotCountDiff,
      matchedSpots: strictMatched,
      looseMatchedSpots: item.loosePairs.length,
      unmatchedA: item.strictUnmatchedA.length,
      unmatchedB: item.strictUnmatchedB.length,
      spotF1Pct,
      meanSignedDeltaRf,
      maxAbsDeltaRf,
      maxAbsDeltaArea,
      onlyInARfs: item.strictUnmatchedA.map((i) => spotsA[i].rf),
      onlyInBRfs: item.strictUnmatchedB.map((j) => spotsB[j].rf),
      traceSimilarityPct: tr.raw,
      traceByChannel: tr.byChannel,
      traceAlignedSimPct: tr.aligned,
      matchPct: roundTo(tr.aligned ?? Math.max(similarityPct, driftCorrectedSimPct), 1),
    };
    wells.push(cell);
    byContainerId[cid] = cell;
  }

  const meanSimilarityPct =
    sims.length > 0 ? roundTo(sims.reduce((a, b) => a + b, 0) / sims.length, 1) : 0;
  const driftCorrectedMeanSimPct =
    driftCorrectedSims.length > 0
      ? roundTo(
          driftCorrectedSims.reduce((a, b) => a + b, 0) / driftCorrectedSims.length,
          1
        )
      : 0;
  const sortedSims = [...sims].sort((a, b) => a - b);
  const medianSimilarityPct =
    sortedSims.length > 0
      ? roundTo(
          sortedSims.length % 2 === 1
            ? sortedSims[Math.floor(sortedSims.length / 2)]
            : (sortedSims[sortedSims.length / 2 - 1] + sortedSims[sortedSims.length / 2]) / 2,
          1
        )
      : 0;

  // Importance-weighted: faint spots and origin/front spots count less (see reproSpotImportance).
  const spotF1Pct = weightTotal <= 1e-9 ? 100 : roundTo((weightMatchedRaw / weightTotal) * 100, 1);
  const driftCorrectedSpotF1Pct =
    weightTotal <= 1e-9 ? 100 : roundTo((weightMatchedAligned / weightTotal) * 100, 1);
  const exactCountAgreementPct =
    sharedWellCount > 0 ? roundTo((exactCountMatches / sharedWellCount) * 100, 1) : 0;

  const rowMeanSimPct = rowSimSums.map((s, i) =>
    rowSimCnts[i] > 0 ? roundTo(s / rowSimCnts[i], 1) : null
  );
  const colMeanSimPct = colSimSums.map((s, i) =>
    colSimCnts[i] > 0 ? roundTo(s / colSimCnts[i], 1) : null
  );
  const rowMeanDeltaRf = rowDrfSums.map((s, i) =>
    rowDrfCnts[i] > 0 ? roundTo(s / rowDrfCnts[i], 3) : null
  );
  const columnMeanDeltaRf = colDrfSums.map((s, i) =>
    colDrfCnts[i] > 0 ? roundTo(s / colDrfCnts[i], 3) : null
  );

  // Detect column tilt / edge smiling across Columns 1..9
  const validColDrfs = columnMeanDeltaRf.filter((v): v is number => v !== null);
  const colDriftSpan =
    validColDrfs.length >= 3 ? Math.max(...validColDrfs) - Math.min(...validColDrfs) : 0;

  // Determine overall reproducibility verdict
  let verdict: ReproducibilityVerdict = 'poor';
  let verdictLabel = 'Poor Reproducibility';
  let verdictExplanation = '';

  const meanOf = (v: number[]) => (v.length ? roundTo(v.reduce((x, y) => x + y, 0) / v.length, 1) : null);
  const meanTraceSimPct = meanOf(traceRawSims);
  const meanTraceAlignedSimPct = meanOf(traceAlignedSims);
  // Lane traces decide the verdict when most wells have them (newer exports).
  const useTraces = sharedWellCount > 0 && traceWellCount >= sharedWellCount * 0.5;
  const tiltNoteFor = (strong: boolean) =>
    colDriftSpan >= 0.035
      ? ` ${strong ? 'Strong' : 'Noticeable'} column-to-column front tilt (ΔRf span ${colDriftSpan.toFixed(3)} across Cols 1–9).`
      : '';

  if (sharedWellCount === 0) {
    verdict = 'poor';
    verdictLabel = 'No Shared Wells';
    verdictExplanation = 'Plate A and Plate B do not share matching well IDs.';
  } else if (useTraces && meanTraceSimPct !== null && meanTraceAlignedSimPct !== null) {
    const matching = reproducibleWellCount + driftedWellCount;
    const lineUpGain = meanTraceAlignedSimPct - meanTraceSimPct;
    const traceText = `lane traces match ${meanTraceAlignedSimPct}% after line-up (${meanTraceSimPct}% as photographed); ${matching} of ${sharedWellCount} wells match`;
    if (meanTraceSimPct >= TRACE_MATCH_PCT && divergentWellCount <= sharedWellCount * 0.15) {
      verdict = 'high';
      verdictLabel = 'Highly Reproducible';
      verdictExplanation = `Strong plate-wide agreement: ${traceText}.${
        divergentWellCount > 0 ? ` ${divergentWellCount} well${divergentWellCount === 1 ? '' : 's'} flagged below for review.` : ''
      }`;
    } else if (
      meanTraceAlignedSimPct >= TRACE_MATCH_PCT - 2 &&
      lineUpGain >= 3 &&
      divergentWellCount <= sharedWellCount * 0.25
    ) {
      verdict = 'systematic-drift';
      verdictLabel = 'Systematic Rf Shift';
      verdictExplanation = `Chemistry is reproducible (${traceText}), but Plate B's spots ran at a different height (see line-up below) — typical of chamber saturation, solvent or plate-activity differences rather than different reaction outcomes.`;
    } else if (meanTraceAlignedSimPct >= 78) {
      verdict = 'moderate';
      verdictLabel = 'Moderately Reproducible';
      verdictExplanation = `Partial plate agreement: ${traceText}; ${divergentWellCount} wells differ.${tiltNoteFor(false)}`;
    } else {
      verdict = 'poor';
      verdictLabel = 'Poor Reproducibility';
      verdictExplanation = `Substantial plate-to-plate divergence: ${traceText}; ${divergentWellCount} wells differ.${tiltNoteFor(true)}`;
    }
  } else if (
    meanSimilarityPct >= 88 &&
    spotF1Pct >= 85 &&
    (rfRmsd === null || rfRmsd <= Math.max(0.028, rfTolerance))
  ) {
    verdict = 'high';
    verdictLabel = 'Highly Reproducible';
    const outlierNote =
      divergentWellCount > 0
        ? ` ${divergentWellCount} outlier well${divergentWellCount === 1 ? '' : 's'} flagged below for review.`
        : ' All shared wells agree within tolerance.';
    verdictExplanation = `Strong plate-wide agreement (${meanSimilarityPct}% mean similarity, ${spotF1Pct}% spot F1, Rf RMSD ${
      rfRmsd !== null ? rfRmsd.toFixed(3) : '0.000'
    }).${outlierNote}`;
  } else if (
    driftCorrectedMeanSimPct >= 85 &&
    driftCorrectedSpotF1Pct >= 80 &&
    (driftCorrectedMeanSimPct - meanSimilarityPct >= 4 || driftCorrectedSpotF1Pct - spotF1Pct >= 8) &&
    alignment.some((a) => a.applied && (Math.abs(a.shiftAtMidRf) >= 0.012 || Math.abs(a.stretch - 1) >= 0.04))
  ) {
    verdict = 'systematic-drift';
    verdictLabel = 'Systematic Rf Shift';
    verdictExplanation = `Chemistry is reproducible (${driftCorrectedMeanSimPct}% similarity & ${driftCorrectedSpotF1Pct}% spot match after lining the plates up), but Plate B's spots ran at a different height (see line-up below) — typical of chamber saturation, solvent or plate-activity differences rather than different reaction outcomes.`;
  } else {
    // Judge on the lined-up plates: a plain height shift is already reported above, so it
    // should not by itself turn a plate "poor".
    const simForVerdict = Math.max(meanSimilarityPct, driftCorrectedMeanSimPct);
    const f1ForVerdict = Math.max(spotF1Pct, driftCorrectedSpotF1Pct);
    const alignNote = alignmentSummary ? ' Scores are after lining Plate B up with Plate A.' : '';
    if (simForVerdict >= 70 && f1ForVerdict >= 65) {
      verdict = 'moderate';
      verdictLabel = 'Moderately Reproducible';
      const tiltNote =
        colDriftSpan >= 0.035
          ? ` Noticeable column-to-column front tilt (ΔRf span ${colDriftSpan.toFixed(3)} across Cols 1–9).`
          : '';
      verdictExplanation = `Partial plate agreement (${simForVerdict}% similarity, ${f1ForVerdict}% spot match; ${divergentWellCount} divergent and ${driftedWellCount} Rf-shifted wells).${alignNote}${tiltNote}`;
    } else {
      verdict = 'poor';
      verdictLabel = 'Poor Reproducibility';
      const tiltNote =
        colDriftSpan >= 0.035
          ? ` Strong lateral front tilt detected (ΔRf span ${colDriftSpan.toFixed(3)} across Cols 1–9).`
          : '';
      verdictExplanation = `Substantial plate-to-plate divergence (${simForVerdict}% similarity, ${f1ForVerdict}% spot match, ${divergentWellCount} of ${sharedWellCount} wells divergent).${alignNote}${tiltNote}`;
    }
  }

  // Rank discrepant wells worst-first (divergent/drifted/low-similarity first)
  const discrepantWells = wells
    .filter((w) => w.status !== 'missing')
    .sort((a, b) => {
      if (a.matchPct !== b.matchPct) return a.matchPct - b.matchPct;
      if (Math.abs(b.spotCountDiff) !== Math.abs(a.spotCountDiff)) {
        return Math.abs(b.spotCountDiff) - Math.abs(a.spotCountDiff);
      }
      return (b.maxAbsDeltaRf ?? 0) - (a.maxAbsDeltaRf ?? 0);
    });

  // Headline match for plots, and Rf agreement after the line-up.
  const sharedCells = wells.filter((w) => w.status !== 'missing');
  const matchPct = sharedCells.length
    ? roundTo(sharedCells.reduce((acc, w) => acc + w.matchPct, 0) / sharedCells.length, 1)
    : 0;
  const matchBasis: 'traces' | 'spots' = useTraces ? 'traces' : 'spots';
  const meanBy = (n: number, key: (w: WellReproducibilityCell) => number) => {
    const out: Array<number | null> = [];
    for (let i = 0; i < n; i += 1) {
      const sel = sharedCells.filter((w) => (n === 6 ? w.rowIdx : w.colIdx) === i);
      out.push(sel.length ? roundTo(sel.reduce((acc, w) => acc + key(w), 0) / sel.length, 1) : null);
    }
    return out;
  };
  const rowMeanMatchPct = meanBy(6, (w) => w.matchPct);
  const colMeanMatchPct = meanBy(9, (w) => w.matchPct);
  let rfBiasLinedUp: number | null = null;
  let rfSdLinedUp: number | null = null;
  let rfRmsdLinedUp: number | null = null;
  let rfPearsonRLinedUp: number | null = null;
  let rfSlopeLinedUp: number | null = null;
  let rfInterceptLinedUp: number | null = null;
  const columnMeanDeltaRfLinedUp: Array<number | null> = new Array(9).fill(null);
  if (matchedPairs.length > 0) {
    const d = matchedPairs.map((p) => p.deltaRfLinedUp);
    const n = d.length;
    const mean = d.reduce((a, b) => a + b, 0) / n;
    rfBiasLinedUp = roundTo(mean, 4);
    rfSdLinedUp = roundTo(Math.sqrt(n > 1 ? d.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0), 4);
    rfRmsdLinedUp = roundTo(Math.sqrt(d.reduce((a, b) => a + b * b, 0) / n), 4);
    const fit = pearsonAndLinearFit(
      matchedPairs.map((p) => p.rfA),
      matchedPairs.map((p) => p.rfBLinedUp)
    );
    rfPearsonRLinedUp = fit.r;
    rfSlopeLinedUp = fit.slope;
    rfInterceptLinedUp = fit.intercept;
    for (let c = 0; c < 9; c += 1) {
      const sel = matchedPairs.filter((p) => p.colIdx === c);
      if (sel.length) columnMeanDeltaRfLinedUp[c] = roundTo(sel.reduce((a, p) => a + p.deltaRfLinedUp, 0) / sel.length, 3);
    }
  }

  return {
    datasetIdA: analysisA.dataset.id,
    datasetIdB: analysisB.dataset.id,
    labelA: analysisA.dataset.label,
    labelB: analysisB.dataset.label,
    rfTolerance,
    verdict,
    verdictLabel,
    verdictExplanation,
    sharedWellCount,
    reproducibleWellCount,
    driftedWellCount,
    divergentWellCount,
    meanSimilarityPct,
    driftCorrectedMeanSimPct,
    medianSimilarityPct,
    spotF1Pct,
    driftCorrectedSpotF1Pct,
    exactCountAgreementPct,
    totalSpotsA,
    totalSpotsB,
    strictMatchedCount,
    rfBias,
    rfSd,
    rfRmsd,
    rfMad,
    rfPearsonR,
    rfSlope,
    rfIntercept,
    areaMaePct,
    areaPearsonR,
    columnMeanDeltaRf,
    rowMeanDeltaRf,
    rowMeanSimPct,
    colMeanSimPct,
    wells,
    byContainerId,
    matchedPairs,
    discrepantWells,
    alignment,
    alignmentSummary,
    traceWellCount,
    meanTraceSimPct,
    meanTraceAlignedSimPct,
    matchPct,
    matchBasis,
    rowMeanMatchPct,
    colMeanMatchPct,
    rfBiasLinedUp,
    rfSdLinedUp,
    rfRmsdLinedUp,
    rfPearsonRLinedUp,
    rfSlopeLinedUp,
    rfInterceptLinedUp,
    columnMeanDeltaRfLinedUp,
  };
}

/**
 * Builds an N×N multi-plate reproducibility matrix comparing every uploaded plate
 * against every other plate.
 */
export function buildPlateReproducibilityMatrix(
  analyses: PlateAnalysisResult[],
  rfTolerance = 0.03,
  channelMode: TlcChannelViewMode = 'merged'
): MultiPlateReproMatrixCell[][] {
  const n = analyses.length;
  const matrix: MultiPlateReproMatrixCell[][] = [];

  for (let i = 0; i < n; i += 1) {
    const row: MultiPlateReproMatrixCell[] = [];
    for (let j = 0; j < n; j += 1) {
      const a = analyses[i];
      const b = analyses[j];
      if (i === j) {
        row.push({
          rowIndex: i,
          colIndex: j,
          datasetIdA: a.dataset.id,
          datasetIdB: b.dataset.id,
          labelA: a.dataset.label,
          labelB: b.dataset.label,
          meanSimilarityPct: 100,
          driftCorrectedMeanSimPct: 100,
          spotF1Pct: 100,
          rfRmsd: 0,
          rfBias: 0,
          verdict: 'high',
          verdictLabel: 'Self',
          matchPct: 100,
          matchBasis: 'spots',
        });
      } else {
        const rep = evaluatePlateReproducibility(a, b, rfTolerance, channelMode);
        row.push({
          rowIndex: i,
          colIndex: j,
          datasetIdA: a.dataset.id,
          datasetIdB: b.dataset.id,
          labelA: a.dataset.label,
          labelB: b.dataset.label,
          meanSimilarityPct: rep.meanSimilarityPct,
          driftCorrectedMeanSimPct: rep.driftCorrectedMeanSimPct,
          spotF1Pct: rep.spotF1Pct,
          rfRmsd: rep.rfRmsd,
          rfBias: rep.rfBias,
          verdict: rep.verdict,
          verdictLabel: rep.verdictLabel,
          matchPct: rep.matchPct,
          matchBasis: rep.matchBasis,
        });
      }
    }
    matrix.push(row);
  }
  return matrix;
}

/**
 * Generates a realistic 3-plate 54-well TLC Replicate Demo:
 * - Replicate 1 (Ref): Reference 54-well plate
 * - Replicate 2 (Good Repro): High reproducibility with tiny +0.011 chamber drift & 3 outlier wells (B8, D4, F2)
 * - Replicate 3 (Edge Tilt & Outliers): Chamber front tilt across Columns 1->9 (-0.028 to +0.036 Rf) + 9 divergent wells
 */
export function buildDemoReplicateTlcDatasets(): TlcPlateDataset[] {
  const pseudoNoise = (seed: number) => {
    const x = Math.sin(seed * 91.345 + 17.13) * 43758.5453;
    return (x - Math.floor(x) - 0.5) * 2; // -1..+1
  };

  type BaseSpot = { rf: number; strength: number; uv366?: boolean };

  // Build canonical ground-truth chemistry for 54 wells
  const basePlate: Array<{
    cid: number;
    well: string;
    reagents: Record<string, number>;
    spots: BaseSpot[];
  }> = [];

  for (let cid = 0; cid < 54; cid += 1) {
    const r = Math.floor(cid / 9);
    const c = cid % 9;
    const well = containerIdToWell(cid);
    const aConc = c === 0 && r === 0 ? 0 : 15 + c * 5;
    const bConc = c === 0 && r === 0 ? 0 : 15 + r * 8;
    const catConc = c === 0 && r === 0 ? 0 : r >= 3 ? 10 : 5;

    const spots: BaseSpot[] = [];
    if (cid === 0) {
      // A1 blank
    } else if (cid === 1) {
      // A2 SM control
      spots.push({ rf: 0.72, strength: 0.86 });
      spots.push({ rf: 0.24, strength: 0.76 });
    } else {
      const progress = Math.min(1, Math.max(0, (c * 0.09 + r * 0.13) * 0.9));
      const smRem = Math.max(0, 1 - progress * 1.15);
      if (smRem > 0.14) {
        spots.push({ rf: +(0.72 + pseudoNoise(cid + 1) * 0.008).toFixed(3), strength: +(0.25 + smRem * 0.62).toFixed(2) });
      }
      if (smRem > 0.28) {
        spots.push({ rf: +(0.24 + pseudoNoise(cid + 7) * 0.008).toFixed(3), strength: +(0.22 + smRem * 0.52).toFixed(2) });
      }
      if (progress > 0.15) {
        spots.push({ rf: +(0.43 + pseudoNoise(cid + 19) * 0.008).toFixed(3), strength: +(0.32 + progress * 0.62).toFixed(2) });
      }
      if (r >= 4 && c >= 5) {
        spots.push({
          rf: +(0.61 + pseudoNoise(cid + 31) * 0.008).toFixed(3),
          strength: +(0.34 + (c - 4) * 0.09).toFixed(2),
          uv366: true,
        });
      }
    }

    basePlate.push({ cid, well, reagents: { A: aConc, B: bConc, C: catConc }, spots });
  }

  const makeReplicate = (
    plateIdx: number,
    label: string,
    sourceFile: string,
    setName: string,
    mode: 'ref' | 'good-repro' | 'tilted-divergent'
  ): TlcPlateDataset => {
    const lanes: PipelineLane[] = [];
    const rep2Outliers = new Set([16, 30, 46]); // B8, D4, F2
    const rep3Divergent = new Set([8, 17, 26, 34, 35, 42, 43, 50, 52]); // right edge & bottom row

    for (const w of basePlate) {
      const c = w.cid % 9;
      const uv254: PipelineSpot[] = [];
      const uv366: PipelineSpot[] = [];

      let spotList = w.spots.map((s) => ({ ...s }));

      if (mode === 'good-repro') {
        // Tiny uniform chamber shift (+0.011) + realistic +/-0.005 jitter
        spotList = spotList.map((s, idx) => ({
          ...s,
          rf: +Math.max(0.02, Math.min(0.98, s.rf + 0.011 + pseudoNoise(w.cid * 13 + idx + 101) * 0.005)).toFixed(3),
          strength: +Math.max(0.16, Math.min(0.99, s.strength + pseudoNoise(w.cid * 17 + idx + 201) * 0.04)).toFixed(2),
        }));
        if (rep2Outliers.has(w.cid)) {
          if (w.cid === 16) {
            // B8: missed product spot (dispense failure)
            spotList = spotList.filter((s) => Math.abs(s.rf - 0.44) > 0.08);
          } else if (w.cid === 30) {
            // D4: extra contaminant spot
            spotList.push({ rf: 0.56, strength: 0.64 });
          } else if (w.cid === 46) {
            // F2: shifted polar spot + extra baseline streak
            spotList.push({ rf: 0.11, strength: 0.58 });
          }
        }
      } else if (mode === 'tilted-divergent') {
        // Classic left-to-right TLC front tilt (-0.028 on Col 1 rising to +0.036 on Col 9)
        const colTilt = -0.028 + (c / 8) * 0.064;
        spotList = spotList.map((s, idx) => ({
          ...s,
          rf: +Math.max(0.02, Math.min(0.98, s.rf + colTilt + pseudoNoise(w.cid * 23 + idx + 503) * 0.011)).toFixed(3),
          strength: +Math.max(0.16, Math.min(0.99, s.strength + pseudoNoise(w.cid * 29 + idx + 607) * 0.12)).toFixed(2),
        }));
        if (rep3Divergent.has(w.cid)) {
          if (w.cid % 2 === 0) {
            // Missing main product + extra decomposition spot
            spotList = [{ rf: 0.74, strength: 0.82 }, { rf: 0.09, strength: 0.65 }];
          } else {
            // Extra unexpected byproduct + large Rf offset
            spotList.push({ rf: 0.31, strength: 0.72 });
            spotList.push({ rf: 0.85, strength: 0.55 });
          }
        }
      }

      const strSum = spotList.reduce((acc, s) => acc + s.strength, 0) || 1;
      for (const s of spotList) {
        uv254.push({
          rf: s.rf,
          strength: s.strength,
          areaPct: Math.round((s.strength / strSum) * 100),
          posPx: Math.round(s.rf * 560),
          channel: 'UV254',
          channels: ['UV254'],
        });
        if (s.uv366) {
          uv366.push({
            rf: s.rf,
            strength: Math.min(0.98, +(s.strength + 0.12).toFixed(2)),
            areaPct: 100,
            posPx: Math.round(s.rf * 560),
            channel: 'UV366',
            channels: ['UV366'],
          });
        }
      }

      lanes.push({
        well: w.well,
        containerId: w.cid,
        laneId: w.cid,
        reactionIndex: w.cid + 1,
        reagents: w.reagents,
        solventUl: 450,
        originPx: 64,
        frontPx: 624,
        spanPx: 560,
        spotsByChannel: { UV254: uv254, UV366: uv366 },
      });
    }

    return {
      id: makeDatasetId('tlc_rep_demo', plateIdx),
      label,
      sourceFile,
      format: 'demo',
      plateNumber: plateIdx + 1,
      setName,
      exportedAt: new Date().toISOString(),
      channels: ['UV254', 'UV366'],
      reagentCodes: ['A', 'B', 'C'],
      reagentNames: {
        A: '4-Nitrobenzaldehyde',
        B: 'Aniline',
        C: 'Acetic Acid Cat.',
      },
      lanes,
    };
  };

  return [
    makeReplicate(0, 'Replicate 1 (Ref)', 'replicate_1_ref.json', 'Run 1 · Reference', 'ref'),
    makeReplicate(1, 'Replicate 2 (Good Repro)', 'replicate_2_good.json', 'Run 2 · Same Chamber', 'good-repro'),
    makeReplicate(2, 'Replicate 3 (Tilted + Outliers)', 'replicate_3_tilted.json', 'Run 3 · Edge Tilt', 'tilted-divergent'),
  ];
}

/**
 * Exports the well-by-well Plate A vs Plate B Reproducibility Matrix Report as CSV.
 */
export function exportReproducibilityReportCsv(report: PlateReproducibilityReport): string {
  const headers = [
    'Well',
    'Row',
    'Col',
    'Status',
    'Similarity_Pct',
    'Drift_Corrected_Similarity_Pct',
    'Spot_F1_Pct',
    'Spots_Plate_A',
    'Spots_Plate_B',
    'Spot_Count_Diff_B_minus_A',
    'Strict_Matched_Spots',
    'Mean_Delta_Rf_B_minus_A',
    'Max_Abs_Delta_Rf',
    'Max_Abs_Delta_Area_Pct',
    'Only_In_A_Rfs',
    'Only_In_B_Rfs',
  ];

  const rows: string[] = [
    [
      '# Reproducibility Summary',
      `${report.labelA} vs ${report.labelB}`,
      `Verdict: ${report.verdictLabel}`,
      `Mean Sim: ${report.meanSimilarityPct}%`,
      `Drift-Corr Sim: ${report.driftCorrectedMeanSimPct}%`,
      `Spot F1: ${report.spotF1Pct}%`,
      `Rf RMSD: ${report.rfRmsd ?? ''}`,
      `Rf Bias: ${report.rfBias ?? ''}`,
      `Rf r: ${report.rfPearsonR ?? ''}`,
    ]
      .map(csvCell)
      .join(','),
    headers.map(csvCell).join(','),
  ];

  for (const w of report.wells) {
    rows.push(
      [
        w.well,
        w.rowIdx >= 0 ? ROW_LETTERS[w.rowIdx] : '',
        w.colIdx >= 0 ? w.colIdx + 1 : '',
        w.statusLabel,
        w.similarityPct,
        w.driftCorrectedSimPct,
        w.spotF1Pct,
        w.spotCountA,
        w.spotCountB,
        w.spotCountDiff,
        w.matchedSpots,
        w.meanSignedDeltaRf !== null ? w.meanSignedDeltaRf.toFixed(3) : '',
        w.maxAbsDeltaRf !== null ? w.maxAbsDeltaRf.toFixed(3) : '',
        w.maxAbsDeltaArea !== null ? w.maxAbsDeltaArea.toFixed(1) : '',
        w.onlyInARfs.map((r) => r.toFixed(2)).join('; '),
        w.onlyInBRfs.map((r) => r.toFixed(2)).join('; '),
      ]
        .map(csvCell)
        .join(',')
    );
  }

  return rows.join('\n');
}


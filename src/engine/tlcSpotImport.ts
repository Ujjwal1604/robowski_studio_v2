// Robowski Studio - put the spots from an earlier TLC analysis export back on the plate.
//
// A TLC Map export (CSV or JSON) lists, for every lane and channel, the spots that were
// picked (Rf, darkness, size, position in the lane). Reading it back lets the user re-open
// a plate without picking all the spots again (for example to re-export it with lane traces).
//
// Spots are placed by their position in the lane (pixels), which is tied to the photo, and
// their Rf is re-computed from the plate's current origin and front, so the usual edge
// correction then applies exactly as it does for spots picked by hand.

import type { TlcSpot } from '../types';
import { parseTlcExportFile, type PipelineSpot, type TlcPlateDataset } from './tlcAnalysisPipeline';

export interface LaneGeometry {
  origin: number;
  front: number;
}

export interface ImportedLaneSpots {
  laneId: number;
  spots: TlcSpot[];
}

export interface SpotImportResult {
  datasetLabel: string;
  lanes: ImportedLaneSpots[];
  spotCount: number;
  handMarkedCount: number;
  /** Lanes in the file that this plate doesn't have. */
  skippedLanes: number;
  /** Median |origin in file − origin now| in lane pixels (null if the file has no origins). */
  medianOriginShiftPx: number | null;
}

/** Old exports have no `source` column: a hand-marked spot was then always saved as 0.5 / 20 %. */
function guessSource(sp: PipelineSpot): TlcSpot['source'] {
  if (sp.source) return sp.source;
  return Math.abs(sp.strength - 0.5) < 1e-6 && sp.areaPct != null && Math.abs(sp.areaPct - 20) < 1e-6
    ? 'manual'
    : 'auto';
}

/** Pick which plate/set in a (possibly multi-set) export to use. */
export function pickImportDataset(
  datasets: TlcPlateDataset[],
  setName?: string,
  plateNumber?: number
): TlcPlateDataset | null {
  if (!datasets.length) return null;
  const byBoth = datasets.find((d) => d.setName === setName && d.plateNumber === plateNumber);
  if (byBoth) return byBoth;
  const byPlate = datasets.filter((d) => d.plateNumber === plateNumber);
  if (byPlate.length === 1) return byPlate[0];
  const byName = datasets.find((d) => d.setName === setName);
  return byName || datasets[0];
}

/**
 * Turn one exported plate into a spot list per lane. The channel rows of a lane are merged:
 * a spot seen in several channels becomes one spot (darkest reading kept, channels listed).
 */
export function spotsFromExportDataset(
  ds: TlcPlateDataset,
  geometryOf: (laneId: number) => LaneGeometry | null
): SpotImportResult {
  const lanes: ImportedLaneSpots[] = [];
  let spotCount = 0;
  let handMarkedCount = 0;
  let skippedLanes = 0;
  const originShifts: number[] = [];

  for (const lane of ds.lanes) {
    const geom = geometryOf(lane.laneId);
    if (!geom) {
      skippedLanes += 1;
      continue;
    }
    const fileOrigin = lane.originPx;
    const fileFront = lane.frontPx;
    if (fileOrigin != null) originShifts.push(Math.abs(fileOrigin - geom.origin));
    const span = Math.max(1, geom.front - geom.origin);
    const fileSpan =
      fileOrigin != null && fileFront != null && fileFront > fileOrigin ? fileFront - fileOrigin : span;

    type Merged = { pos: number; strength: number; areaPct: number | null; source: TlcSpot['source']; channels: Set<PipelineSpot['channel']> };
    const merged: Merged[] = [];
    const mergeGap = Math.max(4, span * 0.015);
    for (const list of Object.values(lane.spotsByChannel)) {
      for (const sp of list || []) {
        const pos =
          sp.posPx != null ? sp.posPx : (fileOrigin ?? geom.origin) + sp.rf * fileSpan;
        const src = guessSource(sp);
        const near = merged.find((m) => Math.abs(m.pos - pos) <= mergeGap);
        if (near) {
          near.channels.add(sp.channel);
          if (src === 'manual' || (src === 'adjusted' && near.source === 'auto')) near.source = src;
          if (sp.strength > near.strength) {
            near.strength = sp.strength;
            near.areaPct = sp.areaPct;
          }
        } else {
          merged.push({ pos, strength: sp.strength, areaPct: sp.areaPct, source: src, channels: new Set([sp.channel]) });
        }
      }
    }

    const spots: TlcSpot[] = merged
      .sort((a, b) => a.pos - b.pos)
      .map((m) => {
        const rf = Math.max(0, Math.min(1.2, +((m.pos - geom.origin) / span).toFixed(3)));
        const spot: TlcSpot = {
          pos: Math.round(m.pos),
          rf,
          rfRaw: rf,
          strength: Math.max(0, Math.min(1, m.strength)),
          source: m.source,
          channels: [...m.channels],
        };
        if (m.areaPct != null) spot.areaPct = m.areaPct;
        return spot;
      });
    spotCount += spots.length;
    handMarkedCount += spots.filter((s) => s.source === 'manual').length;
    lanes.push({ laneId: lane.laneId, spots });
  }

  originShifts.sort((a, b) => a - b);
  return {
    datasetLabel: ds.setName ? `${ds.setName}, plate ${ds.plateNumber}` : ds.label,
    lanes,
    spotCount,
    handMarkedCount,
    skippedLanes,
    medianOriginShiftPx: originShifts.length ? originShifts[Math.floor(originShifts.length / 2)] : null,
  };
}

/** Read an export file and return the spots for the current plate. */
export function spotsFromExportFile(
  fileName: string,
  text: string,
  geometryOf: (laneId: number) => LaneGeometry | null,
  current?: { setName?: string; plateNumber?: number }
): SpotImportResult {
  const datasets = parseTlcExportFile(fileName, text);
  const ds = pickImportDataset(datasets, current?.setName, current?.plateNumber);
  if (!ds) throw new Error(`No plates found in "${fileName}".`);
  return spotsFromExportDataset(ds, geometryOf);
}

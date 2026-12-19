// Robowski Studio - Lab densitograms (the lab's get_lanes.py output) used in place of the photo curves.
//
// get_lanes.py writes one lane_<id>_densitogram.csv per lane: a row index column, then
// <channel>_<blue|green|red> for UV254, UV366 and White, row 0 = lane start (origin end), values already
// multiplied by the lab's scale factors (same 0..255 scale as the PNGs, but UV366 is not clipped).
// The app turns those R,G,B values into its own channel curve with the same formula it uses for photos.
import type { TlcChannelKey, TlcLabCurves, TlcLabLaneCurve, TlcLane, TlcLaneConfig, TlcSet } from '../types';
import { labRgbToProfile } from './tlcVision2d';

const CHANNELS: TlcChannelKey[] = ['UV254', 'UV366', 'White'];

export interface LabLanePlacement {
  id: number;
  x0: number;
  y0: number;
  length: number;
  width: number;
  angle: number;
}

/** Reads one lane_<id>_densitogram.csv into interleaved R,G,B arrays per channel */
export function parseLabDensitogramCsv(text: string): TlcLabLaneCurve | null {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 3) return null;
  const head = lines[0].split(',').map((h) => h.trim());
  const col = (name: string) => head.indexOf(name);
  const rows = lines.length - 1;
  const rgb: TlcLabLaneCurve['rgb'] = {};
  const cells = lines.slice(1).map((l) => l.split(','));
  for (const ch of CHANNELS) {
    const ci = [col(`${ch}_red`), col(`${ch}_green`), col(`${ch}_blue`)];
    if (ci.some((i) => i < 0)) continue;
    const arr = new Float32Array(rows * 3);
    for (let j = 0; j < rows; j++) {
      for (let c = 0; c < 3; c++) {
        const v = parseFloat(cells[j][ci[c]]);
        arr[j * 3 + c] = Number.isFinite(v) ? v : 0;
      }
    }
    rgb[ch] = arr;
  }
  return Object.keys(rgb).length ? { rows, rgb } : null;
}

/** Reads a lab lane_config CSV (id,x0,y0,length,width,direction_angle,...) */
export function parseLabLaneConfig(text: string): LabLanePlacement[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const head = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const at = (name: string) => head.indexOf(name);
  const need = ['id', 'x0', 'y0', 'length', 'width', 'direction_angle'].map(at);
  if (need.some((i) => i < 0)) return [];
  return lines
    .slice(1)
    .map((l) => l.split(',').map((c) => parseFloat(c)))
    .filter((c) => need.every((i) => Number.isFinite(c[i])))
    .map((c) => ({ id: c[need[0]], x0: c[need[1]], y0: c[need[2]], length: c[need[3]], width: c[need[4]], angle: c[need[5]] }));
}

/** Builds lab curves from the files of a picked folder (densitogram CSVs, plus a lane config CSV if present) */
export function labCurvesFromFiles(
  files: Array<{ name: string; text: string }>,
  method: string
): { curves: TlcLabCurves; placements: LabLanePlacement[] | null } {
  const lanes: Record<number, TlcLabLaneCurve> = {};
  for (const f of files) {
    const m = /lane_(\d+)_densitogram\.csv$/i.exec(f.name);
    if (!m) continue;
    const c = parseLabDensitogramCsv(f.text);
    if (c) lanes[parseInt(m[1], 10)] = c;
  }
  const cfgFile =
    files.find((f) => /lane_config_used\.csv$/i.test(f.name)) ||
    files.find((f) => /microadjusted_lane_config\.csv$/i.test(f.name)) ||
    files.find((f) => /lane_config.*\.csv$/i.test(f.name));
  const placements = cfgFile ? parseLabLaneConfig(cfgFile.text) : null;
  if (placements) {
    for (const p of placements) {
      const l = lanes[p.id];
      if (l) Object.assign(l, { x0: p.x0, y0: p.y0, angle: p.angle, width: p.width });
    }
  }
  return { curves: { method, lanes }, placements: placements && placements.length ? placements : null };
}

/** Builds lab curves from the server's app_curves.json bundle (lab_pipeline/run_for_app.py) */
export function labCurvesFromBundle(bundle: any): TlcLabCurves {
  const lanes: Record<number, TlcLabLaneCurve> = {};
  for (const l of bundle?.lanes || []) {
    const rgb: TlcLabLaneCurve['rgb'] = {};
    for (const ch of CHANNELS) if (Array.isArray(l[ch])) rgb[ch] = Float32Array.from(l[ch]);
    lanes[Number(l.id)] = {
      rows: Number(l.rows) || Math.floor((rgb.UV254?.length || 0) / 3),
      rgb,
      x0: l.x0,
      y0: l.y0,
      angle: l.direction_angle,
      width: l.width,
    };
  }
  return { method: String(bundle?.method || 'mean'), lanes };
}

const angleDiff = (a: number, b: number) => {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
};

/**
 * How many lab lanes do not line up with the app's lane of the same id: a different length, or (when the lab
 * lane positions are known) a start more than 3 px away or a tilt more than 0.3 deg different.
 * null = positions unknown and every length matches, so it could not be checked.
 */
export function countMovedLabLanes(curves: TlcLabCurves, cfg: TlcLaneConfig | null | undefined): number | null {
  if (!cfg?.lanes?.length) return null;
  let known = 0;
  let moved = 0;
  for (const lane of cfg.lanes) {
    const l = curves.lanes[lane.id];
    if (!l) continue;
    const lengthOff = Math.abs(l.rows - Math.round(lane.length)) > 2;
    const posKnown = l.x0 != null && l.y0 != null && l.angle != null;
    if (posKnown) known++;
    const posOff =
      posKnown && (Math.hypot(l.x0! - lane.x0, l.y0! - lane.y0) > 3 || angleDiff(l.angle!, lane.angle) > 0.3);
    if (lengthOff || posOff) moved++;
  }
  return known || moved ? moved : null;
}

/** Lanes of the app's config that have no lab curve */
export function countLanesWithoutLabCurve(curves: TlcLabCurves, cfg: TlcLaneConfig | null | undefined): number {
  return (cfg?.lanes || []).filter((l) => l.id < 1000 && !curves.lanes[l.id]).length;
}

/** The lab curve for this lane/channel in the app's profile form, or null when lab curves are off or missing */
export function getLabProfile(set: TlcSet, key: TlcChannelKey, lane: TlcLane, length: number): number[] | null {
  if (!set?.labCurvesOn || !set.labCurves || lane.id >= 1000) return null;
  const l = set.labCurves.lanes[lane.id];
  const rgb = l?.rgb?.[key];
  if (!l || !rgb) return null;
  return labRgbToProfile(rgb, l.rows, length, key, lane.angle);
}

/** Short key that changes whenever the lab curves in use change (for spot/profile caches) */
export function labCurvesSignature(set: TlcSet | null | undefined): string {
  if (!set?.labCurvesOn || !set.labCurves) return '';
  return `lab:${set.labCurves.method}:${set.labCurvesInfo?.loadedAt || ''}`;
}

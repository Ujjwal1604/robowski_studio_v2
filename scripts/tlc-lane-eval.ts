// Batch check of automatic TLC lane placement against reference lane files.
//
// For every plate it runs the same lane finder as the app's "Auto-detect lanes" button
// (detectLanesFromChannels) and compares each lane's origin point with the reference
// microadjusted_lane_config.csv written by the Python pipeline.
//
// Input images are small raw copies made by scripts/tlc-lane-eval-prepare.py:
//   <images>/<plate>__<variant>__<channel>.rgb.gz   (256-byte JSON header + RGB bytes)
//
// Usage:
//   npx tsx scripts/tlc-lane-eval.ts --images <dir> --root <TLC folder> [--variant uni] [--plate name] [--channels UV254,White] [--verbose]
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { pathToFileURL } from 'url';
import * as current from '../src/engine/tlcLaneDetect';
import type { LaneDetectChannel, RasterImage } from '../src/engine/tlcLaneDetect';

const args = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const imagesDir = opt('images');
const root = opt('root');
const onlyVariant = opt('variant');
const onlyPlate = opt('plate');
const verbose = args.includes('--verbose');
// --base: compare against another copy of the lane finder (path to a module), e.g. the previous version
const baseModule = opt('base');
const onlyChannels = opt('channels')?.split(',') as LaneDetectChannel[] | undefined;
if (!imagesDir || !root) {
  console.error('Usage: tsx scripts/tlc-lane-eval.ts --images <dir> --root <TLC folder> [--variant uni|linint|jpg] [--plate name] [--verbose]');
  process.exit(1);
}

interface RefLane {
  id: number;
  ox: number;
  oy: number;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_');

function readRef(folder: string): RefLane[] | null {
  const p = path.join(root!, folder, 'microadjusted_lane_config.csv');
  if (!fs.existsSync(p)) return null;
  const lines = fs.readFileSync(p, 'utf8').trim().split(/\r?\n/);
  const head = lines[0].split(',').map((s) => s.trim());
  const col = (n: string) => head.indexOf(n);
  const out: RefLane[] = [];
  for (const ln of lines.slice(1)) {
    const v = ln.split(',').map(Number);
    const th = (v[col('direction_angle')] * Math.PI) / 180;
    const z = v[col('px_location_of_zero_rf')];
    out.push({
      id: v[col('id')],
      ox: v[col('x0')] + z * Math.sin(th),
      oy: v[col('y0')] - z * Math.cos(th),
    });
  }
  return out;
}

function readImage(file: string): { img: RasterImage; srcW: number; srcH: number } {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  const meta = JSON.parse(buf.subarray(0, 256).toString('utf8').trim());
  const rgb = buf.subarray(256);
  const n = meta.w * meta.h;
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    data[i * 4] = rgb[i * 3];
    data[i * 4 + 1] = rgb[i * 3 + 1];
    data[i * 4 + 2] = rgb[i * 3 + 2];
    data[i * 4 + 3] = 255;
  }
  return { img: { data, width: meta.w, height: meta.h }, srcW: meta.srcW, srcH: meta.srcH };
}

const median = (a: number[]) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
};

const folders = fs
  .readdirSync(root)
  .filter((d) => fs.existsSync(path.join(root, d, 'microadjusted_lane_config.csv')))
  .filter((d) => !onlyPlate || d.includes(onlyPlate))
  .sort();
const variants = onlyVariant ? [onlyVariant] : ['uni', 'linint', 'jpg'];
const CHANNELS: LaneDetectChannel[] = ['UV254', 'UV366', 'White'];

async function main() {
const eng: typeof current = baseModule ? await import(pathToFileURL(path.resolve(baseModule)).href) : current;
const { detectLanesFromChannels, laneConfigFromDetection } = eng;
for (const variant of variants) {
  let plates = 0;
  let halvesOk = 0;
  let halvesTotal = 0;
  const fails: string[] = [];
  for (const folder of folders) {
    const ref = readRef(folder);
    if (!ref) continue;
    const imgs: Array<{ key: LaneDetectChannel; img: RasterImage }> = [];
    let srcW = 0;
    for (const ch of onlyChannels ?? CHANNELS) {
      const f = path.join(imagesDir, `${safeName(folder)}__${variant}__${ch}.rgb.gz`);
      if (!fs.existsSync(f)) continue;
      const r = readImage(f);
      imgs.push({ key: ch, img: r.img });
      srcW = r.srcW;
    }
    if (!imgs.length) continue;
    plates++;
    const best = detectLanesFromChannels(imgs);
    const cfg = best && (best.det.lower || best.det.upper) ? laneConfigFromDetection(best.det, srcW) : null;
    const pitch = 75.2 * (srcW / 3280);
    const parts: string[] = [];
    for (const half of [0, 1]) {
      halvesTotal++;
      const name = half === 0 ? 'lower' : 'upper';
      const refHalf = ref.filter((l) => (l.id < 27 ? 0 : 1) === half);
      if (!cfg) {
        parts.push(`${name}: not found`);
        continue;
      }
      const dx: number[] = [];
      const dy: number[] = [];
      for (const rl of refHalf) {
        const dl = cfg.lanes.find((l) => l.id === rl.id);
        if (!dl) continue;
        const th = (dl.angle * Math.PI) / 180;
        const z = dl.zeroRf ?? 0;
        dx.push(dl.x0 + z * Math.sin(th) - rl.ox);
        dy.push(dl.y0 - z * Math.cos(th) - rl.oy);
      }
      const mdx = median(dx);
      const mdy = median(dy);
      const ok = Math.abs(mdx) < 0.35 * pitch && Math.abs(mdy) < 0.35 * pitch;
      if (ok) halvesOk++;
      if (!ok || verbose) parts.push(`${name}${ok ? '' : ' WRONG'}: dx ${mdx.toFixed(0)} dy ${mdy.toFixed(0)} px`);
    }
    if (parts.some((p) => p.includes('WRONG') || p.includes('not found')) || verbose) {
      const conf = best ? `${best.label} ${(best.det.confidence * 100).toFixed(0)}%` : 'none';
      const warn = best?.det.warnings.length ? ` | ${best.det.warnings.join(' / ')}` : '';
      fails.push(`  ${folder}: ${parts.join(', ')} [${conf}]${warn}`);
    }
  }
  console.log(`\n=== ${variant}: ${plates} plates, ${halvesOk}/${halvesTotal} halves placed correctly (origin within 0.35 dot spacing)`);
  for (const f of fails) console.log(f);
}
}
main();

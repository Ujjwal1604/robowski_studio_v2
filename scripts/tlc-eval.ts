// Score TLC spot detectors against exported ground-truth files.
//
//   npm run tlc:eval -- [files or folders...] [options]
//
// Inputs: *.tlcgt.json / *.tlcgt.json.gz files exported from the TLC tab ("Ground truth" button).
// Default folder: ./tlc_ground_truth
//
// Options:
//   --detectors 2d,densitogram,1d   which built-in detectors to score (default: all three)
//   --prominence 0.2,0.28,0.4       threshold values to evaluate (default: the value saved in each file)
//   --sweep                         shorthand for --prominence 0.06,0.1,...,0.6
//   --min-width 0.26                override minSpotWidthFrac (default: value saved in each file)
//   --tol 0.02,0.03,0.05            Rf matching tolerances
//   --worst 15                      how many worst lanes to print (0 = none)
//   --out report.json               write the full report as JSON
//   --lanes-csv lanes.csv           write per-lane results as CSV

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  BUILTIN_GT_DETECTORS,
  formatGroundTruthReport,
  groundTruthLanesCsv,
  parseGroundTruthFile,
  scoreGroundTruth,
  type GtFile,
} from '../src/engine/tlcGroundTruth';

function parseArgs(argv: string[]) {
  const paths: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      paths.push(a);
    }
  }
  return { paths, flags };
}

const numList = (v: string | true | undefined): number[] | undefined =>
  typeof v === 'string'
    ? v
        .split(',')
        .map((x) => Number(x.trim()))
        .filter((x) => Number.isFinite(x))
    : undefined;

function collectFiles(paths: string[]): string[] {
  const out: string[] = [];
  const isGt = (f: string) => /\.tlcgt\.json(\.gz)?$/i.test(f);
  for (const p of paths) {
    let st;
    try {
      st = statSync(p);
    } catch {
      console.error(`Not found: ${p}`);
      continue;
    }
    if (st.isDirectory()) {
      for (const f of readdirSync(p)) if (isGt(f)) out.push(join(p, f));
    } else {
      out.push(p);
    }
  }
  return out.sort();
}

function loadFile(path: string): GtFile {
  let buf = readFileSync(path);
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  return parseGroundTruthFile(buf.toString('utf-8'));
}

function main() {
  const { paths, flags } = parseArgs(process.argv.slice(2));
  const files = collectFiles(paths.length ? paths : ['tlc_ground_truth']);
  if (!files.length) {
    console.error(
      'No ground-truth files found. Export some from the TLC tab (Ground truth → Export) into ./tlc_ground_truth, or pass file paths.'
    );
    process.exit(1);
  }

  const loaded = files.map((f) => ({ name: basename(f), data: loadFile(f) }));

  const wanted = typeof flags.detectors === 'string' ? flags.detectors.split(',').map((s) => s.trim()) : null;
  const detectors = wanted ? BUILTIN_GT_DETECTORS.filter((d) => wanted.includes(d.id)) : BUILTIN_GT_DETECTORS;
  if (!detectors.length) {
    console.error(`Unknown detectors: ${flags.detectors}. Available: ${BUILTIN_GT_DETECTORS.map((d) => d.id).join(', ')}`);
    process.exit(1);
  }

  const prominences = flags.sweep
    ? [0.06, 0.1, 0.14, 0.18, 0.22, 0.28, 0.34, 0.4, 0.5, 0.6]
    : numList(flags.prominence);
  const minWidth = numList(flags['min-width'])?.[0];

  const report = scoreGroundTruth(loaded, {
    detectors,
    prominences,
    tolerancesRf: numList(flags.tol),
    minSpotWidthFrac: minWidth,
  });

  const worst = numList(flags.worst)?.[0] ?? 15;
  console.log(formatGroundTruthReport(report, worst));

  if (typeof flags.out === 'string') {
    writeFileSync(flags.out, JSON.stringify(report, null, 2));
    console.log(`\nWrote ${flags.out}`);
  }
  if (typeof flags['lanes-csv'] === 'string') {
    writeFileSync(flags['lanes-csv'], groundTruthLanesCsv(report));
    console.log(`Wrote ${flags['lanes-csv']}`);
  }
}

main();

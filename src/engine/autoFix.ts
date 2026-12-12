// Robowski Studio - Auto-Fix & Diagnostic Solver
import { RunResult, VerifiedFix } from '../types';
import { num } from './constants';
import { buildRun } from './dilution';

export function blocking(run: RunResult): number {
  return run.issues.filter((i) => i.severity === 'block' && i.type !== 'deck-capacity').length;
}

export function trySettings(data: any, patch: any): { run: RunResult; blocks: number; warns: number } | null {
  try {
    const r = buildRun({ ...data, ...patch });
    return { run: r, blocks: blocking(r), warns: r.warningCount };
  } catch {
    return null;
  }
}

function tryFixPatch(data: any, patch: Record<string, any>): { run: RunResult; blocks: number; warns: number } | null {
  const { stocks, ...rest } = patch;
  const runPatch: Record<string, any> = { ...rest };
  if (stocks && typeof stocks === 'object') {
    const rs = data.reagents || [];
    runPatch.reagents = rs.map((r: any, idx: number) =>
      stocks[idx] != null ? { ...r, stock: stocks[idx] } : r
    );
  }
  return trySettings(data, runPatch);
}

function countPatchChanges(patch: Record<string, any>): number {
  let c = 0;
  if (patch.threshold != null) c++;
  if (patch.vialVolume != null) c++;
  if (patch.dilutionFactor != null) c++;
  if (patch.stocks && typeof patch.stocks === 'object') {
    c += Object.keys(patch.stocks).length;
  }
  return c;
}

function formatFixLabel(data: any, patch: Record<string, any>): string {
  const parts: string[] = [];
  const thr = num(data.threshold ?? 50);
  const vial = num(data.vialVolume, 500);
  const curN = num(data.dilutionFactor, 5);
  const rs = data.reagents || [];

  if (patch.stocks && typeof patch.stocks === 'object') {
    const entries = Object.keys(patch.stocks)
      .map(Number)
      .sort((a, b) => a - b)
      .map((k) => ({
        idx: k,
        code: rs[k]?.code || `R${k + 1}`,
        cur: num(rs[k]?.stock),
        next: num(patch.stocks[k]),
      }))
      .filter((e) => e.cur > 0 && e.next > 0);

    if (entries.length >= 3) {
      const samePair = entries.every((e) => e.cur === entries[0].cur && e.next === entries[0].next);
      const ratio0 = entries[0].next / entries[0].cur;
      const sameFactor = entries.every((e) => Math.abs(e.next / e.cur - ratio0) <= ratio0 * 0.03);
      const allReagents = entries.length === rs.length;
      const who = allReagents ? `All ${entries.length}` : entries.map((e) => e.code).join(', ');

      if (samePair) {
        parts.push(`${who} stocks ${entries[0].cur} → ${entries[0].next} mM`);
      } else if (sameFactor) {
        const factorLabel = Number(ratio0.toPrecision(2));
        parts.push(`${who} stocks ×${factorLabel}`);
      } else {
        entries.forEach((e) => parts.push(`${e.code} ${e.cur} → ${e.next} mM`));
      }
    } else {
      entries.forEach((e) => parts.push(`${e.code} stock ${e.cur} → ${e.next} mM`));
    }
  }
  if (patch.vialVolume != null && patch.vialVolume !== vial) {
    parts.push(`Vial ${vial} → ${patch.vialVolume} µL`);
  }
  if (patch.threshold != null && patch.threshold !== thr) {
    parts.push(`Threshold ${thr} → ${patch.threshold} µL`);
  }
  if (patch.dilutionFactor != null && patch.dilutionFactor !== curN) {
    parts.push(`Dilution ${curN}× → ${patch.dilutionFactor}×`);
  }
  return parts.join(' + ');
}

function isStrictSupersetPatch(sub: Record<string, any>, sup: Record<string, any>): boolean {
  const subCount = countPatchChanges(sub);
  const supCount = countPatchChanges(sup);
  if (supCount <= subCount) return false;
  if (sub.threshold != null && sup.threshold !== sub.threshold) return false;
  if (sub.vialVolume != null && sup.vialVolume !== sub.vialVolume) return false;
  if (sub.dilutionFactor != null && sup.dilutionFactor !== sub.dilutionFactor) return false;
  if (sub.stocks && typeof sub.stocks === 'object') {
    if (!sup.stocks || typeof sup.stocks !== 'object') return false;
    for (const [k, v] of Object.entries(sub.stocks)) {
      if (sup.stocks[k] !== v) return false;
    }
  }
  return true;
}

function roundStock(v: number): number {
  if (!(v > 0)) return 0;
  if (v >= 100) return Math.round(v / 5) * 5;
  if (v >= 10) return Number(v.toPrecision(3));
  return Number(v.toPrecision(2));
}

function analyzeCulpritReagents(baseRun: RunResult, data: any): {
  rankedIdxs: number[];
  heavyIdxs: number[];
  tinyIdxs: number[];
  hasLargeTransfer: boolean;
  hasNegSolvent: boolean;
  hasSubminimum: boolean;
} {
  const rs = data.reagents || [];
  const blockIssues = baseRun.issues.filter((i) => i.severity === 'block' && i.type !== 'deck-capacity');
  const hasLargeTransfer = blockIssues.some((i) => i.type === 'large-transfer');
  const hasNegSolvent = blockIssues.some((i) => i.type === 'negative-solvent');
  const hasSubminimum = blockIssues.some((i) => i.type === 'subminimum');

  const maxVolByReagent = new Array(rs.length).fill(0);
  const blockRows = new Set<number>();
  blockIssues.forEach((iss) => {
    if (typeof iss.row === 'number') blockRows.add(iss.row);
  });

  const rowsToScan = blockRows.size > 0
    ? baseRun.rows.filter((_, idx) => blockRows.has(idx))
    : baseRun.rows;

  const codeToIdx = new Map<string, number>();
  rs.forEach((r: any, idx: number) => codeToIdx.set(r.code, idx));

  const largeSet = new Set<number>();
  const tinySet = new Set<number>();

  blockIssues.forEach((iss) => {
    const idx = iss.code ? codeToIdx.get(iss.code) : undefined;
    if (idx != null) {
      if (iss.type === 'large-transfer') largeSet.add(idx);
      if (iss.type === 'subminimum') tinySet.add(idx);
    }
  });

  for (const row of rowsToScan) {
    if ((row as any).excluded) continue;
    for (const rc of row.recipe || []) {
      const idx = codeToIdx.get(rc.code);
      if (idx == null) continue;
      const vol = num(rc.transfer_volume, 0);
      if (vol > maxVolByReagent[idx]) maxVolByReagent[idx] = vol;
    }
  }

  const rankedIdxs = rs
    .map((_: any, i: number) => i)
    .filter((i: number) => num(rs[i].stock) > 0)
    .sort((a: number, b: number) => {
      const aPri = (largeSet.has(a) ? 2 : 0) + (tinySet.has(a) ? 1 : 0);
      const bPri = (largeSet.has(b) ? 2 : 0) + (tinySet.has(b) ? 1 : 0);
      if (bPri !== aPri) return bPri - aPri;
      return maxVolByReagent[b] - maxVolByReagent[a];
    });

  const vial = num(data.vialVolume, 500);
  const heavyIdxs = rankedIdxs.filter(
    (i) => largeSet.has(i) || maxVolByReagent[i] >= vial * 0.2
  );
  if (heavyIdxs.length === 0 && rankedIdxs.length > 0) {
    heavyIdxs.push(...rankedIdxs.slice(0, Math.min(2, rankedIdxs.length)));
  }

  return {
    rankedIdxs,
    heavyIdxs,
    tinyIdxs: [...tinySet],
    hasLargeTransfer,
    hasNegSolvent,
    hasSubminimum,
  };
}

export function suggestFixes(data: any): VerifiedFix[] {
  const base = trySettings(data, {});
  if (!base || base.blocks === 0) return [];
  const out: VerifiedFix[] = [];
  const seen = new Set<string>();
  const thr = num(data.threshold ?? 50);
  const vial = num(data.vialVolume, 500);
  const curN = num(data.dilutionFactor, 5);
  const rs = data.reagents || [];
  const t0 = Date.now();
  const over = () => Date.now() - t0 > 2400;

  const canonicalPatchKey = (patch: Record<string, any>) => {
    const norm: Record<string, any> = {};
    if (patch.threshold != null) norm.threshold = patch.threshold;
    if (patch.vialVolume != null) norm.vialVolume = patch.vialVolume;
    if (patch.dilutionFactor != null) norm.dilutionFactor = patch.dilutionFactor;
    if (patch.stocks && typeof patch.stocks === 'object') {
      const s: Record<string, number> = {};
      Object.keys(patch.stocks)
        .map(Number)
        .sort((a, b) => a - b)
        .forEach((k) => {
          s[String(k)] = patch.stocks[k];
        });
      norm.stocks = s;
    }
    return JSON.stringify(norm);
  };

  const add = (f: VerifiedFix) => {
    const k = canonicalPatchKey(f.patch);
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ ...f, changeCount: f.changeCount ?? countPatchChanges(f.patch) });
      return true;
    }
    return false;
  };

  // --- Stage 1: Single-parameter fixes ---
  for (let t = thr - 5; t >= 5; t -= 5) {
    const x = trySettings(data, { threshold: t });
    if (x && x.blocks === 0) {
      add({
        kind: 'threshold',
        label: `Threshold ${thr} → ${t} µL`,
        patch: { threshold: t },
        warns: x.warns,
        changeCount: 1,
      });
      break;
    }
    if (over()) break;
  }

  for (let v = vial + 50; v <= 1000; v += 50) {
    const x = trySettings(data, { vialVolume: v });
    if (x && x.blocks === 0) {
      add({
        kind: 'vial',
        label: `Vial ${vial} → ${v} µL`,
        patch: { vialVolume: v },
        warns: x.warns,
        changeCount: 1,
      });
      break;
    }
    if (over()) break;
  }

  // Also test lowering vial volume in case large-transfer is the sole blocker
  if (vial > 200 && !over()) {
    for (let v = vial - 50; v >= 150; v -= 50) {
      const x = trySettings(data, { vialVolume: v });
      if (x && x.blocks === 0) {
        add({
          kind: 'vial',
          label: `Vial ${vial} → ${v} µL`,
          patch: { vialVolume: v },
          warns: x.warns,
          changeCount: 1,
        });
        break;
      }
      if (over()) break;
    }
  }

  const nFixes: VerifiedFix[] = [];
  for (const nn of [2, 3, 4, 5, 6, 8, 10]
    .filter((x) => x !== curN)
    .sort((a, b) => Math.abs(a - curN) - Math.abs(b - curN))) {
    const x = trySettings(data, { dilutionFactor: nn });
    if (x && x.blocks === 0) {
      nFixes.push({
        kind: 'dilution',
        label: `Dilution factor ${curN} → ${nn}`,
        patch: { dilutionFactor: nn },
        warns: x.warns,
        changeCount: 1,
      });
    }
    if (nFixes.length >= 2 || over()) break;
  }
  nFixes.forEach(add);

  const factors = [0.8, 1.25, 0.75, 1.5, 0.6, 2, 0.5, 2.5, 0.4, 3, 0.25, 4, 5];
  const stockFixes: VerifiedFix[] = [];

  for (let k = 0; k < rs.length && !over(); k++) {
    const cur = num(rs[k].stock);
    if (!(cur > 0)) continue;
    for (const f of factors) {
      const ns = roundStock(cur * f);
      if (!(ns > 0) || ns === cur) continue;
      const reagents = rs.map((r: any, q: number) => (q === k ? { ...r, stock: ns } : r));
      const x = trySettings(data, { reagents });
      if (x && x.blocks === 0) {
        stockFixes.push({
          kind: 'stock',
          label: `${rs[k].code} stock ${cur} → ${ns} mM`,
          patch: { stocks: { [k]: ns } },
          warns: x.warns,
          dist: Math.abs(Math.log(f)),
          changeCount: 1,
        });
        break;
      }
      if (over()) break;
    }
  }
  stockFixes
    .sort((a, b) => (a.dist || 0) - (b.dist || 0) || a.warns - b.warns)
    .slice(0, 3)
    .forEach(add);

  // --- Stage 2: Multi-parameter combined fixes ---
  // Always run when no single-parameter fix works (and also if only 1 single fix was found, to give alternatives)
  if (out.length < 2 && !over()) {
    const multiCandidates: Array<VerifiedFix & { bucket: string }> = [];
    const multiSeen = new Set<string>(seen);

    const recordMulti = (bucket: string, patch: Record<string, any>, warns: number, dist: number) => {
      const k = canonicalPatchKey(patch);
      if (multiSeen.has(k)) return false;
      multiSeen.add(k);
      const cc = countPatchChanges(patch);
      const kind: VerifiedFix['kind'] =
        cc === 2 && patch.threshold != null && patch.vialVolume != null && !patch.stocks && patch.dilutionFactor == null
          ? 'both'
          : 'multi';
      multiCandidates.push({
        bucket,
        kind,
        label: formatFixLabel(data, patch),
        patch,
        warns,
        dist,
        changeCount: cc,
      });
      return true;
    };

    const { rankedIdxs, heavyIdxs, tinyIdxs, hasLargeTransfer } = analyzeCulpritReagents(base.run, data);

    // Bucket 1: Threshold + Vial Volume (2 changes) — search both smallest-threshold and smallest-vial trade-offs
    {
      const nt = Math.max(0, Math.floor((thr - 5) / 5));
      const nvUp = Math.max(0, Math.floor((1000 - vial) / 50));
      let foundUp = 0;
      searchUp: for (let s = 2; s <= nt + nvUp; s++) {
        for (let a = 1; a < s; a++) {
          const b = s - a;
          if (a > nt || b > nvUp) continue;
          const t = thr - 5 * a;
          const v = vial + 50 * b;
          const x = trySettings(data, { threshold: t, vialVolume: v });
          if (x && x.blocks === 0) {
            recordMulti('vial-threshold', { threshold: t, vialVolume: v }, x.warns, a * 0.25 + b * 0.25);
            foundUp++;
            if (foundUp >= 2) break searchUp;
          }
          if (over()) break searchUp;
        }
      }

      if (hasLargeTransfer && vial > 200 && !over()) {
        const nvDown = Math.max(0, Math.floor((vial - 150) / 50));
        searchDown: for (let s = 2; s <= nt + nvDown; s++) {
          for (let a = 1; a < s; a++) {
            const b = s - a;
            if (a > nt || b > nvDown) continue;
            const t = thr - 5 * a;
            const v = vial - 50 * b;
            const x = trySettings(data, { threshold: t, vialVolume: v });
            if (x && x.blocks === 0) {
              recordMulti('vial-threshold', { threshold: t, vialVolume: v }, x.warns, a * 0.25 + b * 0.3);
              break searchDown;
            }
            if (over()) break searchDown;
          }
        }
      }
    }

    // Bucket 2: Multiple reagent stocks adjusted together (keeps vialVolume & threshold intact!)
    if (rs.length >= 2 && !over()) {
      const multiScaleFactors = [1.5, 2, 2.5, 3, 4, 5, 0.5];

      // 2a. Scale heavy culprit reagents together (+ shrink tiny/subminimum stocks if needed)
      if (heavyIdxs.length >= 2) {
        for (const f of multiScaleFactors) {
          if (over()) break;
          const stocksPatch: Record<number, number> = {};
          let changed = 0;
          for (const idx of heavyIdxs) {
            const cur = num(rs[idx].stock);
            const ns = roundStock(cur * f);
            if (ns > 0 && ns !== cur) {
              stocksPatch[idx] = ns;
              changed++;
            }
          }
          for (const idx of tinyIdxs) {
            if (stocksPatch[idx] != null) continue;
            const cur = num(rs[idx].stock);
            const ns = roundStock(cur * 0.5);
            if (ns > 0 && ns !== cur) {
              stocksPatch[idx] = ns;
              changed++;
            }
          }
          if (changed >= 2) {
            const x = tryFixPatch(data, { stocks: stocksPatch });
            if (x && x.blocks === 0) {
              recordMulti('stocks-multi', { stocks: stocksPatch }, x.warns, Math.abs(Math.log(f)) + changed * 0.15);
              break;
            }
          }
        }
      }

      // 2b. Pairwise 2-reagent stock adjustments among top 4 culprit reagents
      const topPairs = rankedIdxs.slice(0, Math.min(4, rankedIdxs.length));
      const pairFactors = [1.5, 2, 3, 4, 0.5, 0.25];
      let pairFound = 0;
      pairLoop: for (let ii = 0; ii < topPairs.length && !over(); ii++) {
        for (let jj = ii + 1; jj < topPairs.length && !over(); jj++) {
          const i = topPairs[ii];
          const j = topPairs[jj];
          const curI = num(rs[i].stock);
          const curJ = num(rs[j].stock);
          for (const fi of pairFactors) {
            const nsI = roundStock(curI * fi);
            if (!(nsI > 0) || nsI === curI) continue;
            for (const fj of pairFactors) {
              if (over()) break pairLoop;
              const nsJ = roundStock(curJ * fj);
              if (!(nsJ > 0) || nsJ === curJ) continue;
              const patch = { stocks: { [i]: nsI, [j]: nsJ } };
              const x = tryFixPatch(data, patch);
              if (x && x.blocks === 0) {
                recordMulti(
                  'stocks-multi',
                  patch,
                  x.warns,
                  Math.abs(Math.log(fi)) + Math.abs(Math.log(fj))
                );
                pairFound++;
                if (pairFound >= 2) break pairLoop;
                break;
              }
            }
          }
        }
      }

      // 2c. Scale all reagent stocks together if >= 3 reagents and no pair worked yet
      if (rs.length >= 3 && !multiCandidates.some((m) => m.bucket === 'stocks-multi') && !over()) {
        for (const f of [1.5, 2, 2.5, 3, 4, 5]) {
          if (over()) break;
          const stocksPatch: Record<number, number> = {};
          rs.forEach((r: any, idx: number) => {
            const cur = num(r.stock);
            const ns = roundStock(cur * f);
            if (ns > 0 && ns !== cur) stocksPatch[idx] = ns;
          });
          if (Object.keys(stocksPatch).length >= 2) {
            const x = tryFixPatch(data, { stocks: stocksPatch });
            if (x && x.blocks === 0) {
              recordMulti(
                'stocks-multi',
                { stocks: stocksPatch },
                x.warns,
                Math.abs(Math.log(f)) + Object.keys(stocksPatch).length * 0.2
              );
              break;
            }
          }
        }
      }
    }

    // Bucket 3: Dilution Factor (N) + Threshold, or Dilution Factor (N) + Vial Volume
    if (!over()) {
      const nOrder = [3, 4, 2, 6, 8, 10]
        .filter((x) => x !== curN)
        .sort((a, b) => Math.abs(a - curN) - Math.abs(b - curN));
      const thrSteps = [...new Set([thr - 10, thr - 15, thr - 20, thr - 30, 15, 10, 5].filter((t) => t >= 5 && t < thr))];
      const vialSteps = [...new Set([vial + 100, vial + 200, vial + 300, 1000].filter((v) => v > vial && v <= 1000))];

      dilThrLoop: for (const nn of nOrder) {
        for (const t of thrSteps) {
          if (over()) break dilThrLoop;
          const x = trySettings(data, { dilutionFactor: nn, threshold: t });
          if (x && x.blocks === 0) {
            recordMulti('dilution-pair', { dilutionFactor: nn, threshold: t }, x.warns, Math.abs(nn - curN) * 0.2 + (thr - t) / 50);
            break dilThrLoop;
          }
        }
      }

      dilVialLoop: for (const nn of nOrder) {
        for (const v of vialSteps) {
          if (over()) break dilVialLoop;
          const x = trySettings(data, { dilutionFactor: nn, vialVolume: v });
          if (x && x.blocks === 0) {
            recordMulti('dilution-pair', { dilutionFactor: nn, vialVolume: v }, x.warns, Math.abs(nn - curN) * 0.2 + (v - vial) / 250);
            break dilVialLoop;
          }
        }
      }
    }

    // Bucket 4: 1 Culprit Stock + (Threshold OR Vial Volume OR Dilution Factor)
    if (rankedIdxs.length > 0 && !over()) {
      const topStocks = rankedIdxs.slice(0, Math.min(3, rankedIdxs.length));
      const sFactors = [1.5, 2, 2.5, 3, 4, 0.5, 0.25];
      const thrCands = [...new Set([thr - 10, thr - 20, Math.round(thr / 2), 15, 10, 5].filter((t) => t >= 5 && t < thr))];
      const vialCands = [
        ...new Set(
          [vial + 100, vial + 200, vial + 300, 1000, ...(hasLargeTransfer ? [vial - 100, vial - 200] : [])].filter(
            (v) => v >= 150 && v <= 1000 && v !== vial
          )
        ),
      ];
      const dilCands = [3, 4, 2, 6].filter((n) => n !== curN);

      stockGlobalLoop: for (const idx of topStocks) {
        const cur = num(rs[idx].stock);
        let foundForReagent = 0;
        for (const f of sFactors) {
          const ns = roundStock(cur * f);
          if (!(ns > 0) || ns === cur) continue;
          const baseDist = Math.abs(Math.log(f));

          for (const t of thrCands) {
            if (over()) break stockGlobalLoop;
            const patch = { stocks: { [idx]: ns }, threshold: t };
            const x = tryFixPatch(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('stock-plus-global', patch, x.warns, baseDist + (thr - t) / 40);
              foundForReagent++;
              break;
            }
          }

          for (const v of vialCands) {
            if (over()) break stockGlobalLoop;
            const patch = { stocks: { [idx]: ns }, vialVolume: v };
            const x = tryFixPatch(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('stock-plus-global', patch, x.warns, baseDist + Math.abs(v - vial) / 250);
              foundForReagent++;
              break;
            }
          }

          for (const nn of dilCands) {
            if (over()) break stockGlobalLoop;
            const patch = { stocks: { [idx]: ns }, dilutionFactor: nn };
            const x = tryFixPatch(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('stock-plus-global', patch, x.warns, baseDist + Math.abs(nn - curN) * 0.25);
              foundForReagent++;
              break;
            }
          }

          if (foundForReagent >= 2) break;
        }
      }
    }

    // Bucket 5: 3+ parameter combinations (when 2-parameter combinations still didn't produce enough options)
    if (multiCandidates.length < 3 && !over()) {
      // 5a. Threshold + Vial Volume + Dilution Factor
      const thr3 = [...new Set([Math.max(5, thr - 15), Math.max(5, thr - 25), 10, 5].filter((t) => t < thr))];
      const vial3 = [...new Set([Math.min(1000, vial + 150), Math.min(1000, vial + 300), 1000].filter((v) => v > vial))];
      const dil3 = [3, 2, 4, 6].filter((n) => n !== curN);

      tripleGlobal: for (const nn of dil3) {
        for (const v of vial3) {
          for (const t of thr3) {
            if (over()) break tripleGlobal;
            const patch = { threshold: t, vialVolume: v, dilutionFactor: nn };
            const x = trySettings(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('triple', patch, x.warns, 1.2 + (thr - t) / 50 + (v - vial) / 300);
              break tripleGlobal;
            }
          }
        }
      }

      // 5b. Multi-stock scaling + Threshold or Vial Volume
      if (heavyIdxs.length >= 1 && !over()) {
        const thrT = [...new Set([Math.max(5, thr - 15), 15, 10, 5].filter((t) => t < thr))];
        const vialT = [...new Set([Math.min(1000, vial + 200), 1000].filter((v) => v > vial))];

        tripleStockThr: for (const f of [1.5, 2, 3, 4]) {
          const stocksPatch: Record<number, number> = {};
          heavyIdxs.forEach((idx) => {
            const cur = num(rs[idx].stock);
            const ns = roundStock(cur * f);
            if (ns > 0 && ns !== cur) stocksPatch[idx] = ns;
          });
          if (!Object.keys(stocksPatch).length) continue;

          for (const t of thrT) {
            if (over()) break tripleStockThr;
            const patch = { stocks: stocksPatch, threshold: t };
            const x = tryFixPatch(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('triple', patch, x.warns, Math.abs(Math.log(f)) + (thr - t) / 40 + 0.5);
              break tripleStockThr;
            }
          }
        }

        tripleStockVial: for (const f of [1.5, 2, 3, 4]) {
          const stocksPatch: Record<number, number> = {};
          heavyIdxs.forEach((idx) => {
            const cur = num(rs[idx].stock);
            const ns = roundStock(cur * f);
            if (ns > 0 && ns !== cur) stocksPatch[idx] = ns;
          });
          if (!Object.keys(stocksPatch).length) continue;

          for (const v of vialT) {
            if (over()) break tripleStockVial;
            const patch = { stocks: stocksPatch, vialVolume: v };
            const x = tryFixPatch(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('triple', patch, x.warns, Math.abs(Math.log(f)) + (v - vial) / 250 + 0.5);
              break tripleStockVial;
            }
          }
        }

        // 5c. Multi-stock + Threshold + Vial Volume (full rescue for severely constrained grids)
        if (multiCandidates.length === 0 && !over()) {
          const bestThr = Math.min(thr, 10);
          const bestVial = Math.max(vial, 1000);
          for (const f of [2, 3, 4, 5]) {
            if (over()) break;
            const stocksPatch: Record<number, number> = {};
            heavyIdxs.forEach((idx) => {
              const cur = num(rs[idx].stock);
              const ns = roundStock(cur * f);
              if (ns > 0 && ns !== cur) stocksPatch[idx] = ns;
            });
            if (!Object.keys(stocksPatch).length) continue;
            const patch: Record<string, any> = { stocks: stocksPatch };
            if (bestThr < thr) patch.threshold = bestThr;
            if (bestVial > vial) patch.vialVolume = bestVial;
            const x = tryFixPatch(data, patch);
            if (x && x.blocks === 0) {
              recordMulti('triple', patch, x.warns, Math.abs(Math.log(f)) + 1.5);
              break;
            }
          }
        }
      }
    }

    // Pick diverse top multi-parameter solutions (preferring 1st from each distinct strategy bucket, then best overall)
    const sortedMulti = [...multiCandidates].sort(
      (a, b) =>
        (a.changeCount || 2) - (b.changeCount || 2) ||
        (a.dist || 0) - (b.dist || 0) ||
        a.warns - b.warns
    );
    // Filter out redundant supersets (e.g. "All 6 stocks + Vial 900" when "All 6 stocks" alone already works)
    const prunedMulti = sortedMulti.filter(
      (cand) =>
        !out.some((existing) => isStrictSupersetPatch(existing.patch, cand.patch) && cand.warns >= existing.warns) &&
        !sortedMulti.some((other) => other !== cand && isStrictSupersetPatch(other.patch, cand.patch) && cand.warns >= other.warns)
    );
    const chosenBuckets = new Set<string>();
    const picked: VerifiedFix[] = [];
    // First pass: one top solution per strategy bucket so user sees diverse choices
    for (const m of prunedMulti) {
      if (!chosenBuckets.has(m.bucket)) {
        chosenBuckets.add(m.bucket);
        const { bucket: _b, ...fix } = m;
        picked.push(fix);
        if (picked.length >= 5) break;
      }
    }
    // Second pass: fill up to 5 total combined fixes
    if (picked.length < 5) {
      for (const m of prunedMulti) {
        const { bucket: _b, ...fix } = m;
        if (!picked.some((p) => canonicalPatchKey(p.patch) === canonicalPatchKey(fix.patch))) {
          picked.push(fix);
          if (picked.length >= 5) break;
        }
      }
    }
    picked.forEach(add);
  }

  return out;
}

export function explainNoFix(data: any): string[] {
  const base = trySettings(data, {});
  if (!base || base.blocks === 0) return [];
  const r = base.run;
  const vial = num(data.vialVolume, 500);
  const thr = num(data.threshold ?? 50);
  const N = num(data.dilutionFactor, 5);
  const rs = data.reagents || [];
  const out: string[] = [];
  const f1 = (v: number) => (Math.round(v * 10) / 10).toLocaleString('en-US');
  const direct = (row: any) =>
    row.recipe.reduce(
      (s: number, rc: any, k: number) => s + (num(rc.target_concentration) * vial) / Math.max(num(rs[k] && rs[k].stock), 1e-12),
      0
    );
  const types = new Set(
    r.issues.filter((i) => i.severity === 'block' && i.type !== 'deck-capacity').map((i) => i.type)
  );

  if (types.has('negative-solvent')) {
    let worst: { row: any; i: number; s: number } | null = null;
    r.rows.forEach((row, i) => {
      const s = num(row['vol#solvent']);
      if (s < -1e-8 && (!worst || s < worst.s)) worst = { row, i, s };
    });
    if (worst) {
      const D = direct((worst as any).row);
      const n = (worst as any).row.global_index + 1;
      if (D > 1000 + 1e-9) {
        out.push(
          `Vial ${n} would need ${f1(
            D
          )} µL of reagent even from the undiluted stocks, more than the largest vial this tool offers (1000 µL). Its concentrations are too high for these stocks. Raise the stock concentrations of the reagents that take most of the volume, or lower that vial's concentrations.`
        );
      } else if (D > vial + 1e-9) {
        out.push(
          `Vial ${n} would need ${f1(
            D
          )} µL of reagent even from the undiluted stocks, but the vial holds ${f1(
            vial
          )} µL. Raise the stock concentrations of the volume-heavy reagents, increase vial volume, or narrow the upper concentration range.`
        );
      } else {
        out.push(
          `Vial ${n}: the undiluted stocks would need ${f1(D)} µL, which fits in ${f1(
            vial
          )} µL, but the small amounts are taken from ${N}× diluted stocks to stay above the ${thr} µL threshold, and that adds up to ${f1(
            vial - (worst as any).s
          )} µL. Try narrowing the screening range or lowering the threshold with a higher stock.`
        );
      }
    }
  }

  if (types.has('large-transfer')) {
    const it = r.issues.find((i) => i.type === 'large-transfer' && i.severity === 'block');
    if (it) {
      out.push(
        it.message +
          ' A single dispense is limited to one 1000 µL tip, so the stock of that reagent is too dilute for its highest concentration: raise its stock concentration.'
      );
    }
  }
  if (types.has('subminimum')) {
    out.push(
      'Some transfers are below 0.5 µL, which the robot skips. A stock is too concentrated for the lowest concentration of that reagent: lower its stock concentration or raise the lowest concentration.'
    );
  }
  if (types.has('low-solvent')) {
    out.push(
      `In some vials the solvent left over is above 0 but under the ${thr} µL threshold, which the robot cannot pipette accurately. Either the vial is almost full of reagents (raise the vial volume or lower the amounts) or lower the threshold.`
    );
  }
  if (!out.length) {
    out.push(
      'No automatic combination of threshold, vial volume, dilution factor, or stock concentration adjustments clears every blocking check. Narrow one of the concentration ranges or skip outlier wells in Combinations.'
    );
  }
  return out;
}

export function suggestStocks(data: any): Array<{ code: string; current: number; direct_max_stock: number }> {
  const vial = num(data.vialVolume, 500);
  const thr = num(data.threshold ?? 50);
  const mode = data.mode || 'concentration';
  const rs = data.reagents || [];
  if (!rs.length) return [];
  const minAA = num(rs[0].min);
  return rs.map((r: any, i: number) => {
    let minT = num(r.min);
    if (minT <= 0) minT = num(r.step);
    if (mode === 'equivalence' && i > 0) minT = minT * Math.max(minAA, 1e-9);
    const ideal = (minT * vial) / Math.max(thr, 1e-9);
    return { code: r.code, current: num(r.stock), direct_max_stock: ideal };
  });
}

// Robowski Studio - The fewest dilutions that put every well on scale.
//
// Each well already gets its own recommended factor, which is ideal on paper and miserable at the
// bench: six wells can mean six different dilutions to pipette. The other extreme, one uniform
// factor for the plate, is quick but throws wells off scale in both directions - a plate whose
// neat absorbances span 100x cannot be read at a single dilution when the usable window spans
// under 3x.
//
// This sits between them. The window is a RATIO: at 0.3-0.8 AU one dilution covers any well whose
// neat absorbance lies within a factor of 2.67, so a handful of factors covers a whole plate. The
// job is to find the fewest.

/** The bench-friendly ladder. Factors off this list are a nuisance to make accurately. */
export const NICE_DILUTION_LADDER = [
  1, 2, 2.5, 4, 5, 8, 10, 15, 20, 25, 40, 50, 75, 100, 150, 200, 250, 400, 500, 1000, 2000, 5000,
];

/** What the solver needs to know about a well. */
export interface DilutionCandidateWell {
  wellLabel: string;
  containerId: number;
  /** Undiluted absorbance at the wavelength the dilution is sized on: the STRONGEST it can read. */
  neatAu: number;
  /**
   * The WEAKEST it can read, undiluted, once the reaction has run. Omit it and the well is treated
   * as unchanging, which is right for a plain sample list and wrong for a plate: a reaction that
   * destroys a strong absorber and builds a weak one is sized on the starting material and then
   * reads near nothing. Supplying this makes the chosen factor keep BOTH ends on scale.
   */
  neatAuMin?: number;
}

export interface PlannedWell {
  wellLabel: string;
  containerId: number;
  neatAu: number;
  /** What this well should read once diluted by its step's factor, at its strongest. */
  projectedAu: number;
  /** What it should read at its weakest, if the reaction weakens it. Equals projectedAu if not. */
  projectedMinAu: number;
  /**
   * False when this well's signal swings further than the window is wide, so the factor keeps it
   * off the detector ceiling but cannot also hold its weak end above the floor. The plan is still
   * the right one to pipette; the well simply goes quiet at low signal, and should be read at a
   * second, weaker dilution if that end has to be quantified.
   */
  readableAtBothEnds: boolean;
}

export interface DilutionPlanStep {
  factor: number;
  wells: PlannedWell[];
}

export type UnreachableReason = 'too-faint' | 'too-strong';

export interface UnplannedWell {
  wellLabel: string;
  containerId: number;
  neatAu: number;
  reason: UnreachableReason;
  /** Said plainly, for the panel. */
  note: string;
}

export interface DilutionPlan {
  /** The chosen factors, weakest first, each with the wells that use it. */
  steps: DilutionPlanStep[];
  /** Wells no dilution can bring into the window. */
  unplanned: UnplannedWell[];
  targetMinAu: number;
  targetMaxAu: number;
  /** How many separate dilutions this saves against one per well. */
  wellsPlanned: number;
}

export interface DilutionPlanOptions {
  targetMinAu?: number;
  targetMaxAu?: number;
  /** Override the ladder, mainly for tests. */
  ladder?: number[];
}

/**
 * Picks the smallest set of dilution factors that lands every well inside the target window.
 *
 * A well of neat absorbance A reads A/d once diluted, so it is satisfied by any factor in
 * [A/max, A/min]. Because A/d falls as d rises, the ladder steps that satisfy a well form one
 * unbroken run, and covering a set of runs with the fewest points is the classic interval-stabbing
 * problem: sort by where each run ENDS, take that end point, and it covers every run still open.
 * Greedy is optimal here - there is no better answer to find, not merely a decent one.
 *
 * A well is left unplanned only when no factor can help: too faint to reach the window even
 * undiluted, or so strong it would need more than the ladder's largest step.
 */
export function planDilutionSeries(
  wells: DilutionCandidateWell[],
  options?: DilutionPlanOptions
): DilutionPlan {
  const targetMinAu = Math.max(0.01, options?.targetMinAu ?? 0.3);
  const targetMaxAu = Math.max(targetMinAu + 0.01, options?.targetMaxAu ?? 0.8);
  const ladder = [...(options?.ladder ?? NICE_DILUTION_LADDER)].sort((a, b) => a - b);

  const unplanned: UnplannedWell[] = [];
  /** Each well with the run of ladder indices that would satisfy it. */
  const runs: Array<{
    well: DilutionCandidateWell;
    first: number;
    last: number;
    auMin: number;
    fitsBothEnds: boolean;
  }> = [];

  for (const w of wells) {
    const au = Number(w.neatAu);
    if (!Number.isFinite(au) || au <= 0) {
      unplanned.push({
        wellLabel: w.wellLabel, containerId: w.containerId, neatAu: au || 0, reason: 'too-faint',
        note: 'No absorbance predicted here.',
      });
      continue;
    }
    // The weakest this well can get. Absent, it never weakens, and both ends are the same number.
    const auMin = Number.isFinite(w.neatAuMin as number)
      ? Math.max(0, Math.min(au, Number(w.neatAuMin)))
      : au;

    // Two nested sets of factors. The wide one only keeps the strong end off the ceiling, which is
    // the hard requirement: a saturated reading is wrong and you cannot tell from the number.
    // The narrow one also holds the weak end above the floor.
    let ceilFirst = -1;
    let ceilLast = -1;
    let bothFirst = -1;
    let bothLast = -1;
    for (let i = 0; i < ladder.length; i++) {
      if (au / ladder[i] > targetMaxAu) continue;
      if (ceilFirst < 0) ceilFirst = i;
      ceilLast = i;
      if (auMin / ladder[i] >= targetMinAu) {
        if (bothFirst < 0) bothFirst = i;
        bothLast = i;
      }
    }

    if (ceilFirst < 0) {
      // Not even the ceiling can be met: the well is past the end of the ladder.
      unplanned.push({
        wellLabel: w.wellLabel, containerId: w.containerId, neatAu: au, reason: 'too-strong',
        note: `Needs more than ${ladder[ladder.length - 1]}x. Dilute in two steps.`,
      });
      continue;
    }
    if (au < targetMinAu) {
      // Already too faint undiluted, so diluting can only make it worse.
      unplanned.push({
        wellLabel: w.wellLabel, containerId: w.containerId, neatAu: au, reason: 'too-faint',
        note: `Reads ${au.toFixed(2)} AU undiluted, below the ${targetMinAu.toFixed(2)} AU floor. Use a longer path or a stronger sample.`,
      });
      continue;
    }

    // A well whose signal swings further than the window is wide is still planned, not refused.
    // Refusing would drop most of a working plate on the floor: a reaction that builds a strong
    // new band genuinely spans 0 to its full height, and the dilution that reads the product is
    // the useful one. What was missing is being told, so the warning rides along with the well.
    const fitsBothEnds = bothFirst >= 0;
    runs.push({
      well: w,
      first: fitsBothEnds ? bothFirst : ceilFirst,
      last: fitsBothEnds ? bothLast : ceilLast,
      auMin,
      fitsBothEnds,
    });
  }

  // Stab the runs: sort by where each ends, then take that end. Any run still open at that point
  // contains it, because every run that ends later and started earlier spans it.
  runs.sort((a, b) => a.last - b.last || a.first - b.first);
  const covered = new Set<number>();
  const chosen: Array<{ index: number; members: typeof runs }> = [];
  for (let i = 0; i < runs.length; i++) {
    if (covered.has(i)) continue;
    const point = runs[i].last;
    const members: typeof runs = [];
    for (let j = i; j < runs.length; j++) {
      if (covered.has(j)) continue;
      if (runs[j].first <= point && point <= runs[j].last) {
        covered.add(j);
        members.push(runs[j]);
      }
    }
    chosen.push({ index: point, members });
  }

  // Stabbing takes the point where a run ENDS, which is the weakest factor that still works and so
  // parks its wells on the floor of the window. The count is already minimal and re-picking inside
  // each group cannot change it, so each factor is now moved to wherever it centres its own wells.
  // Landing at 0.45 instead of 0.30 costs nothing and leaves room on both sides for the model to
  // be wrong, which on epsilon it routinely is.
  const targetMidAu = Math.sqrt(targetMinAu * targetMaxAu);
  const centred = chosen.map(({ index, members }) => {
    // Any factor every member allows is interchangeable for coverage.
    const lo = Math.max(...members.map((m) => m.first));
    const hi = Math.min(...members.map((m) => m.last));
    let best = index;
    let bestCost = Infinity;
    for (let i = lo; i <= hi; i++) {
      // Worst single reading decides, measured as a ratio so 2x high and 2x low weigh the same.
      // Both ends of each well count: centring only the strong end would leave a well that fades
      // as it reacts sitting just above the floor at its weakest, which is the whole problem.
      const cost = Math.max(
        ...members.flatMap((m) =>
          m.fitsBothEnds
            ? [
                Math.abs(Math.log(m.well.neatAu / ladder[i] / targetMidAu)),
                Math.abs(Math.log(Math.max(m.auMin, 1e-9) / ladder[i] / targetMidAu)),
              ]
            // A well that cannot fit both ends is centred on its strong end alone. Chasing a weak
            // end that is out of reach anyway would only push the strong end toward the ceiling.
            : [Math.abs(Math.log(m.well.neatAu / ladder[i] / targetMidAu))]
        )
      );
      if (cost < bestCost - 1e-12) {
        bestCost = cost;
        best = i;
      }
    }
    return { index: best, members };
  });

  const steps: DilutionPlanStep[] = centred
    .map(({ index, members }) => ({
      factor: ladder[index],
      wells: members
        .map((m) => ({
          wellLabel: m.well.wellLabel,
          containerId: m.well.containerId,
          neatAu: m.well.neatAu,
          projectedAu: m.well.neatAu / ladder[index],
          projectedMinAu: m.auMin / ladder[index],
          readableAtBothEnds: m.fitsBothEnds,
        }))
        .sort((a, b) => a.containerId - b.containerId),
    }))
    .sort((a, b) => a.factor - b.factor);

  return {
    steps,
    unplanned: unplanned.sort((a, b) => a.containerId - b.containerId),
    targetMinAu,
    targetMaxAu,
    wellsPlanned: steps.reduce((n, s) => n + s.wells.length, 0),
  };
}

/** "1x (neat)", "25x" - one spelling everywhere. */
export function formatPlanFactor(factor: number): string {
  if (factor <= 1) return '1× (neat)';
  const rounded = Math.round(factor * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}×`;
}

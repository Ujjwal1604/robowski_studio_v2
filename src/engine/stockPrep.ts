// Robowski Studio - Standalone Stock Solution Preparation
//
// Plans a batch of stock solutions made by weighing a substrate into a 2 mL vial
// and letting the robot add the solvent.
//
// You say how much stock you want and at what concentration; the app suggests a mass.
// The VOLUME you asked for is what you get, because that is the thing you have to have
// enough of. Whatever the balance actually reads, the solvent is adjusted to land on that
// volume and the real concentration is computed back and recorded. Weighing 5% under gives
// you a full vial of 47.5 mM, not a short vial of 50 mM.
//
// Two honest limits are built in and reported rather than hidden:
//   1. A tip holds 1000 uL. More than that per vial is fine - the robot's agent splits the
//      transfer into equal passes by itself - but it is reported, because it costs time.
//   2. A vial is not a volumetric flask. The solid occupies volume, so the solvent added is
//      reduced by (mass / solid density). Without that correction every stock comes out
//      systematically dilute by C*M/(1e4*rho) percent.

import { CONTAINER_GEOMETRY, PLATE_CAPACITY, VIAL_PLATE_IDS, round } from './constants';

/** Largest single transfer the robot will accept (python_backend/robot_safety.py). */
export const MAX_SINGLE_PASS_UL = 1000;

/**
 * How the robot will actually deliver a volume, mirroring `_split_volume_passes` in
 * python_backend/robot_pc_agent.py.
 *
 * Anything over one tipful is split by the robot itself, so the exported file carries the whole
 * volume in one cell and needs no splitting here. The split is into EQUAL passes rather than
 * "fill a tip, then the remainder": 1013.6 uL goes as 506.8 twice, not 1000 then 13.6, which
 * would need a second, smaller tip and a tip change.
 */
export function solventPasses(ul: number, maxPassUl: number = MAX_SINGLE_PASS_UL): number[] {
  const v = Number(ul);
  if (!Number.isFinite(v) || v < 0.5) return [];
  if (v <= maxPassUl) return [round(v, 2)];
  const n = Math.ceil(v / maxPassUl - 1e-9);
  const each = round(v / n, 2);
  const out: number[] = [];
  let rem = round(v, 2);
  for (let i = 0; i < n; i++) {
    const chunk = i === n - 1 ? round(rem, 2) : each;
    out.push(chunk);
    rem = rem - chunk;
  }
  return out;
}

/** The sentence shown when a vial needs more than one pass. */
function passNote(ul: number): string {
  const passes = solventPasses(ul);
  return `${Math.round(ul)} uL is more than the ${MAX_SINGLE_PASS_UL} uL a tip holds. The robot splits it into ${passes.length} equal passes of ${passes[0]} uL with the same tip, so there is nothing to do; it only takes longer.`;
}

/** Default density assumed for an organic solid when none is known (g/mL). */
export const DEFAULT_SOLID_DENSITY = 1.3;

/**
 * The range almost every organic molecular crystal falls in (benzoic acid 1.27, naphthalene 1.14,
 * caffeine 1.23, urea 1.32, aspirin 1.40, glucose 1.54). Used only to say how wrong the assumed
 * density could leave a stock; it is never used as a value.
 */
export const PLAUSIBLE_SOLID_DENSITY_MIN = 1.0;
export const PLAUSIBLE_SOLID_DENSITY_MAX = 1.6;

/**
 * Smallest usable stock volume. The vial's measured dead volume is 50 uL, so anything
 * near that cannot be drawn from afterwards.
 */
export const MIN_STOCK_VOLUME_UL = 200;

/** A tared weighing is two readings, so the net mass carries about sqrt(2) x readability. */
export const TARE_FACTOR = Math.SQRT2;

export interface StockPrepSubstrate {
  id: string;
  name: string;
  smiles?: string;
  /** g/mol. Must be > 0 for anything to be computed. */
  molarMass: number;
  /** g/mL of the neat solid. Undefined means "unknown, use the assumed default". */
  solidDensity?: number;
}

export interface StockPrepSettings {
  /** Target stock concentration in mM. */
  targetConcentrationMm: number;
  /** How much stock you want in each vial, uL. This is what you actually get. */
  targetVolumeUl: number;
  /** Solvent name, carried through to the workbook. */
  solvent: string;
  /** Balance readability in mg (0.1 for a typical analytical balance). */
  balanceReadabilityMg: number;
  /** Largest relative weighing error accepted, in percent. Sets the smallest sensible mass. */
  maxWeighingErrorPct: number;
  /** Density assumed when a substrate has none (g/mL). */
  assumedSolidDensity: number;
  /** Subtract the solid's own volume from the solvent added. */
  correctForSoluteVolume: boolean;
  /**
   * What stays fixed when the balance reading is not the suggested mass.
   *
   * 'volume': every vial gets targetVolumeUl and the concentration moves with the mass, which is
   * then recorded. You always have a full vial.
   *
   * 'concentration': the solvent is worked back from the mass so the stock comes out at
   * targetConcentrationMm exactly, and the volume moves instead. Weigh over and you get more
   * stock, not stronger stock. targetVolumeUl is then only the nominal size.
   */
  hold: 'volume' | 'concentration';
}

export function defaultStockPrepSettings(): StockPrepSettings {
  return {
    targetConcentrationMm: 50,
    targetVolumeUl: 1000,
    solvent: 'DMSO',
    balanceReadabilityMg: 0.1,
    maxWeighingErrorPct: 1,
    assumedSolidDensity: DEFAULT_SOLID_DENSITY,
    correctForSoluteVolume: true,
    hold: 'volume',
  };
}

export interface MassSuggestion {
  /** True when a sensible mass exists for this substrate at these settings. */
  feasible: boolean;
  /** The mass that lands exactly on the target concentration: C x M x V. */
  suggestedMg: number;
  /** Below this the balance alone pushes the concentration past the allowed error. */
  minimumMg: number;
  /** Relative weighing error at the suggested mass, in percent. */
  weighingErrorPctAtSuggested: number;
  /** Plain-language reason when nothing sensible can be weighed. */
  reason?: string;
}

/**
 * What the solid's own volume does to the concentration.
 *
 * A vial is not a volumetric flask: the solid sits in the vial and takes up room, so adding a
 * full 1 mL of solvent gives you MORE than 1 mL of solution and a stock that is too dilute.
 * `ifIgnoredPct` is how far out you would be if that were ignored; it is always negative,
 * because ignoring it can only ever make the stock weaker, never stronger.
 */
export interface SoluteVolumeError {
  /** How dilute the stock would be if the solid's volume were ignored. Percent, always negative. */
  ifIgnoredPct: number;
  /**
   * What is still left once the correction is applied: 0 when the density is known, a +/- band
   * when it had to be assumed, and the whole of `ifIgnoredPct` when correcting is switched off.
   */
  residualPct: number;
  /** True when the density was assumed rather than known for this substrate. */
  assumed: boolean;
  /** Density used for the correction, g/mL. */
  density: number;
  /** Residual if the true density were as low as plausible. Percent, negative. */
  lowPct: number;
  /** Residual if the true density were as high as plausible. Percent, positive. */
  highPct: number;
}

export interface VialPlan {
  substrateId: string;
  name: string;
  smiles?: string;
  molarMass: number;
  solidDensity: number;
  /** True when solidDensity came from the assumed default rather than the substrate. */
  densityAssumed: boolean;
  suggestion: MassSuggestion;
  soluteVolumeError: SoluteVolumeError;
  /** Deck position, filled in by buildStockPrepPlan. */
  plateId: number;
  slot: number;
  /** Set once a real balance reading is entered. */
  actualMassMg?: number;
  /**
   * True when actualMassMg was taken from the suggestion instead of a balance. The arithmetic is
   * identical either way, but a lab record has to say which number was measured and which was
   * assumed, so the exports carry this through.
   */
  massAssumed?: boolean;
  soluteVolumeUl?: number;
  solventVolumeUl?: number;
  totalVolumeUl?: number;
  resultingConcentrationMm?: number;
  /** False when the deck has no slot left for this vial, in which case plateId/slot mean nothing. */
  placed: boolean;
  /** Index into the bottle list this vial's solvent is drawn from. */
  bottleIndex?: number;
  warnings: string[];
}

export interface SolventBottle {
  /** Breadboard plate holding the bottle rack. */
  plateId: number;
  /** Slot within that rack. */
  containerId: number;
  /** Nominal bottle fill in mL (40 mL bottles fit the same rack as 20 mL ones). */
  fillMl: number;
}

export interface StockPrepPlan {
  settings: StockPrepSettings;
  vials: VialPlan[];
  bottles: SolventBottle[];
  /** Solvent actually drawn from each bottle, uL, same order as bottles. */
  bottleUsageUl: number[];
  totalSolventUl: number;
  /** Vials that could not be given solvent because the bottles ran out. */
  unservedVials: number;
  warnings: string[];
}

function usableBottleUl(b: SolventBottle): number {
  const gross = Math.max(0, (Number(b.fillMl) || 0) * 1000);
  return Math.max(0, gross - CONTAINER_GEOMETRY.bottle.deadVolumeUl);
}

function densityFor(
  sub: StockPrepSubstrate,
  settings: StockPrepSettings
): { rho: number; assumed: boolean } {
  const own = Number(sub.solidDensity);
  if (Number.isFinite(own) && own > 0) return { rho: own, assumed: false };
  const fallback = Number(settings.assumedSolidDensity);
  return {
    rho: Number.isFinite(fallback) && fallback > 0 ? fallback : DEFAULT_SOLID_DENSITY,
    assumed: true,
  };
}

/** Volume occupied by the neat solid, uL. mg / (g/mL) comes out directly in uL. */
export function soluteVolumeUl(massMg: number, solidDensityGMl: number): number {
  if (!(massMg > 0) || !(solidDensityGMl > 0)) return 0;
  return massMg / solidDensityGMl;
}

/**
 * Total solution volume (uL) a given mass would make at the target concentration.
 * Kept for the volumetric route and for reporting; the vial route fixes the volume instead.
 */
export function totalVolumeForMassUl(massMg: number, molarMassGMol: number, concMm: number): number {
  if (!(massMg > 0) || !(molarMassGMol > 0) || !(concMm > 0)) return 0;
  return (1e6 * massMg) / (molarMassGMol * concMm);
}

/**
 * Systematic error (as a fraction, negative = too dilute) from ignoring the solid's own volume.
 * Reduces to -C*M/(1e6*rho + C*M), i.e. roughly -C*M/(1e4*rho) percent, independent of batch size.
 */
export function uncorrectedDilutionError(
  concMm: number,
  molarMassGMol: number,
  solidDensityGMl: number
): number {
  if (!(concMm > 0) || !(molarMassGMol > 0) || !(solidDensityGMl > 0)) return 0;
  const cm = concMm * molarMassGMol;
  return -cm / (1e6 * solidDensityGMl + cm);
}

/**
 * Error left behind after correcting with the wrong density, as a fraction.
 *
 * Adding (V - m/rho_assumed) of solvent to a solid that really occupies m/rho_true leaves a
 * total of V + m(1/rho_true - 1/rho_assumed). With m = C*M*V/1e6 the volume cancels, so this
 * depends only on the concentration, the molar mass and how wrong the density is.
 */
export function densityAssumptionError(
  concMm: number,
  molarMassGMol: number,
  assumedDensity: number,
  trueDensity: number
): number {
  if (!(concMm > 0) || !(molarMassGMol > 0) || !(assumedDensity > 0) || !(trueDensity > 0)) return 0;
  const massPerVolume = (concMm * molarMassGMol) / 1e6; // mg per uL
  const delta = massPerVolume * (1 / trueDensity - 1 / assumedDensity);
  return -delta / (1 + delta);
}

/** How much the solid's own volume is worth to this substrate's concentration. */
export function soluteVolumeError(
  sub: StockPrepSubstrate,
  settings: StockPrepSettings
): SoluteVolumeError {
  const { rho, assumed } = densityFor(sub, settings);
  const M = Number(sub.molarMass);
  const C = Number(settings.targetConcentrationMm);
  const ifIgnoredPct = round(uncorrectedDilutionError(C, M, rho) * 100, 4);

  // Not correcting at all: the whole error is still sitting in the vial.
  if (!settings.correctForSoluteVolume) {
    return {
      ifIgnoredPct,
      residualPct: round(Math.abs(ifIgnoredPct), 4),
      assumed,
      density: rho,
      lowPct: ifIgnoredPct,
      highPct: 0,
    };
  }

  // A density we were given is treated as known, so the correction is exact.
  if (!assumed) {
    return { ifIgnoredPct, residualPct: 0, assumed: false, density: rho, lowPct: 0, highPct: 0 };
  }

  const low = round(densityAssumptionError(C, M, rho, PLAUSIBLE_SOLID_DENSITY_MIN) * 100, 4);
  const high = round(densityAssumptionError(C, M, rho, PLAUSIBLE_SOLID_DENSITY_MAX) * 100, 4);
  return {
    ifIgnoredPct,
    residualPct: round(Math.max(Math.abs(low), Math.abs(high)), 4),
    assumed: true,
    density: rho,
    lowPct: low,
    highPct: high,
  };
}

/** Smallest mass that keeps the relative weighing error within the allowed percentage. */
export function minimumWeighableMassMg(readabilityMg: number, maxErrorPct: number): number {
  const d = Number(readabilityMg);
  const pct = Number(maxErrorPct);
  if (!(d > 0) || !(pct > 0)) return 0;
  return (TARE_FACTOR * d) / (pct / 100);
}

/**
 * The mass to aim for: whatever makes the requested volume come out at the target concentration.
 *   m (mg) = C (mM) x M (g/mol) x V (uL) / 1e6
 */
export function suggestMassFor(
  sub: StockPrepSubstrate,
  settings: StockPrepSettings
): MassSuggestion {
  const bad = (reason: string): MassSuggestion => ({
    feasible: false,
    suggestedMg: 0,
    minimumMg: 0,
    weighingErrorPctAtSuggested: 0,
    reason,
  });

  const M = Number(sub.molarMass);
  const C = Number(settings.targetConcentrationMm);
  const V = Number(settings.targetVolumeUl);
  if (!(M > 0)) return bad('No molar mass. Add a SMILES or type the molar mass in.');
  if (!(C > 0)) return bad('Set a target concentration above 0 mM.');
  if (!(V > 0)) return bad('Set a vial volume above 0 uL.');
  if (V > CONTAINER_GEOMETRY.vial.volumeMaxUl) {
    return bad(`${Math.round(V)} uL does not fit a ${CONTAINER_GEOMETRY.vial.volumeMaxUl} uL vial.`);
  }

  const suggestedMg = (C * M * V) / 1e6;
  const minimumMg = minimumWeighableMassMg(settings.balanceReadabilityMg, settings.maxWeighingErrorPct);
  const errPct =
    suggestedMg > 0
      ? ((TARE_FACTOR * Number(settings.balanceReadabilityMg)) / suggestedMg) * 100
      : 0;

  const { rho } = densityFor(sub, settings);
  if (settings.correctForSoluteVolume && soluteVolumeUl(suggestedMg, rho) >= V) {
    return bad('The solid alone would more than fill the vial at this concentration.');
  }

  const out: MassSuggestion = {
    feasible: true,
    suggestedMg: round(suggestedMg, 3),
    minimumMg: round(minimumMg, 3),
    weighingErrorPctAtSuggested: round(errPct, 3),
  };
  if (V > MAX_SINGLE_PASS_UL) {
    // A warning, not a refusal: the robot's own agent splits the transfer.
    out.reason = passNote(V);
  } else if (V < MIN_STOCK_VOLUME_UL) {
    out.reason = `Only ${Math.round(V)} uL per vial; the vial's dead volume is ${CONTAINER_GEOMETRY.vial.deadVolumeUl} uL, so little can be drawn back out.`;
  } else if (suggestedMg < minimumMg) {
    out.reason = `${round(suggestedMg, 2)} mg is below the ${round(
      minimumMg,
      2
    )} mg this balance needs for ${settings.maxWeighingErrorPct}%. Make more per vial, raise the concentration, or accept a larger error.`;
  }
  return out;
}

export interface DissolveResult {
  soluteVolumeUl: number;
  solventVolumeUl: number;
  totalVolumeUl: number;
  resultingConcentrationMm: number;
  warnings: string[];
}

/**
 * What to dispense for a mass that was really weighed, and what concentration results.
 *
 * The requested volume is held: solvent = V - (volume of the solid). The solvent figure is
 * rounded to whole uL because that is what the robot receives, and the concentration is
 * computed back from the rounded total so the record matches what is really in the vial.
 */
export function dissolveForMass(
  massMg: number,
  sub: StockPrepSubstrate,
  settings: StockPrepSettings
): DissolveResult {
  const warnings: string[] = [];
  const M = Number(sub.molarMass);
  const C = Number(settings.targetConcentrationMm);
  const V = Number(settings.targetVolumeUl);
  const { rho, assumed } = densityFor(sub, settings);

  if (!(massMg > 0) || !(M > 0) || !(V > 0)) {
    return {
      soluteVolumeUl: 0,
      solventVolumeUl: 0,
      totalVolumeUl: 0,
      resultingConcentrationMm: 0,
      warnings: ['Need a mass, a molar mass and a vial volume.'],
    };
  }

  const vSolid = soluteVolumeUl(massMg, rho);
  // Holding the concentration: the total volume is whatever this mass needs to come out at C.
  // Holding the volume: the total is what you asked for and C moves. Either way the solid's own
  // volume comes off the solvent when that correction is on.
  const target =
    settings.hold === 'concentration' && C > 0 ? totalVolumeForMassUl(massMg, M, C) : V;
  const rawSolvent = settings.correctForSoluteVolume ? target - vSolid : target;

  if (rawSolvent <= 0) {
    return {
      soluteVolumeUl: round(vSolid, 3),
      solventVolumeUl: 0,
      totalVolumeUl: round(vSolid, 3),
      resultingConcentrationMm: 0,
      warnings: ['That mass alone is more than the whole vial volume. Weigh less.'],
    };
  }

  const solvent = Math.round(rawSolvent);
  if (solvent > MAX_SINGLE_PASS_UL) {
    warnings.push(passNote(solvent));
  }

  const total = solvent + vSolid;
  if (total > CONTAINER_GEOMETRY.vial.volumeMaxUl) {
    warnings.push(
      `${Math.round(total)} uL does not fit a ${CONTAINER_GEOMETRY.vial.volumeMaxUl} uL vial.`
    );
  }
  if (total < MIN_STOCK_VOLUME_UL) {
    warnings.push(
      `Only ${Math.round(total)} uL of stock; the vial's dead volume is ${CONTAINER_GEOMETRY.vial.deadVolumeUl} uL, so little of it can be drawn back out.`
    );
  }
  if (assumed && settings.correctForSoluteVolume) {
    warnings.push(`Solid density assumed to be ${rho} g/mL; the real value would be better.`);
  }

  // n (mmol) = mass/M; C (mM) = 1e6 * n / V(uL)
  const resulting = (1e6 * (massMg / M)) / total;

  if (settings.hold === 'concentration' && V > 0 && Math.abs(target - V) / V > 0.25) {
    warnings.push(
      `This mass needs ${Math.round(target)} uL to reach ${round(C, 1)} mM, not the ${Math.round(
        V
      )} uL asked for. Check the reading.`
    );
  }
  if (settings.hold === 'volume' && C > 0 && Math.abs(resulting - C) / C > 0.2) {
    warnings.push(
      `This gives ${round(resulting, 1)} mM, not ${round(C, 1)} mM. Check the mass.`
    );
  }

  return {
    soluteVolumeUl: round(vSolid, 3),
    solventVolumeUl: solvent,
    totalVolumeUl: round(total, 3),
    resultingConcentrationMm: round(resulting, 4),
    warnings,
  };
}

/** Mass to weigh for the volumetric-flask route, where you fill to the mark. No solute correction needed. */
export function volumetricMassMg(molarMassGMol: number, concMm: number, flaskMl: number): number {
  if (!(molarMassGMol > 0) || !(concMm > 0) || !(flaskMl > 0)) return 0;
  return round((concMm * molarMassGMol * flaskMl) / 1000, 4);
}

/**
 * Walks the vials in order, draining one bottle before starting the next.
 * A vial is never served from two bottles: when the remainder cannot cover a whole vial it is
 * abandoned (a millilitre or two of solvent) so every vial has a single clean source.
 */
export function allocateBottles(
  neededUl: number[],
  bottles: SolventBottle[]
): { assignment: Array<number | null>; usageUl: number[]; unserved: number } {
  const usageUl = bottles.map(() => 0);
  const remaining = bottles.map(usableBottleUl);
  const assignment: Array<number | null> = [];
  let cursor = 0;
  let unserved = 0;

  for (const need of neededUl) {
    if (!(need > 0)) {
      assignment.push(null);
      continue;
    }
    while (cursor < bottles.length && remaining[cursor] < need) cursor++;
    if (cursor >= bottles.length) {
      assignment.push(null);
      unserved++;
      continue;
    }
    remaining[cursor] -= need;
    usageUl[cursor] += need;
    assignment.push(cursor);
  }

  return { assignment, usageUl: usageUl.map((u) => round(u, 3)), unserved };
}

export interface BuildPlanInput {
  substrates: StockPrepSubstrate[];
  settings: StockPrepSettings;
  bottles: SolventBottle[];
  /** Balance readings keyed by substrate id, in mg. Missing entries stay unweighed. */
  massesMg?: Record<string, number>;
  /**
   * Substrate ids whose mass in massesMg was filled from the suggestion rather than read off a
   * balance. Only marks the record; it changes no arithmetic.
   */
  assumedMassIds?: string[];
  /**
   * Vial plates to fill, in order. Defaults to every plate that holds a vial rack, so a batch
   * of more than 54 simply carries on onto the next plate instead of failing.
   */
  vialPlates?: number[];
}

/** Builds the whole batch: a suggested mass for every substrate, dispense volumes for those weighed. */
export function buildStockPrepPlan(input: BuildPlanInput): StockPrepPlan {
  const { substrates, settings, bottles } = input;
  const masses = input.massesMg || {};
  const assumedMasses = new Set(input.assumedMassIds || []);
  const plates = input.vialPlates && input.vialPlates.length ? input.vialPlates : [...VIAL_PLATE_IDS];
  const slotsPerPlate = PLATE_CAPACITY;
  const capacity = plates.length * slotsPerPlate;
  const warnings: string[] = [];

  const vials: VialPlan[] = substrates.map((sub, i) => {
    const { rho, assumed } = densityFor(sub, settings);
    // Fill one plate, then carry on onto the next. Beyond the last plate there is nowhere to
    // put the vial, so say so rather than stacking it on top of one already spoken for.
    const plateIdx = Math.floor(i / slotsPerPlate);
    const placed = i < capacity;
    const vial: VialPlan = {
      substrateId: sub.id,
      name: sub.name,
      smiles: sub.smiles,
      molarMass: Number(sub.molarMass) || 0,
      solidDensity: rho,
      densityAssumed: assumed,
      suggestion: suggestMassFor(sub, settings),
      soluteVolumeError: soluteVolumeError(sub, settings),
      plateId: placed ? plates[plateIdx] : -1,
      slot: placed ? i % slotsPerPlate : -1,
      placed,
      warnings: placed ? [] : ['No slot left on the deck for this vial.'],
    };

    const m = Number(masses[sub.id]);
    if (Number.isFinite(m) && m > 0) {
      const d = dissolveForMass(m, sub, settings);
      vial.actualMassMg = m;
      if (assumedMasses.has(sub.id)) vial.massAssumed = true;
      vial.soluteVolumeUl = d.soluteVolumeUl;
      vial.solventVolumeUl = d.solventVolumeUl;
      vial.totalVolumeUl = d.totalVolumeUl;
      vial.resultingConcentrationMm = d.resultingConcentrationMm;
      vial.warnings = d.warnings;
      if (vial.suggestion.feasible && m < vial.suggestion.minimumMg) {
        vial.warnings.push(
          `${m} mg is below the ${vial.suggestion.minimumMg} mg this balance can weigh to ${settings.maxWeighingErrorPct}%.`
        );
      }
    }
    return vial;
  });

  if (substrates.length > capacity) {
    warnings.push(
      `${substrates.length} substrates need more than the ${capacity} vial slots on plate(s) ${plates.join(
        ', '
      )}; the last ${substrates.length - capacity} have nowhere to go. Run them as a second batch.`
    );
  }

  const needed = vials.map((v) => v.solventVolumeUl || 0);
  const { assignment, usageUl, unserved } = allocateBottles(needed, bottles);
  vials.forEach((v, i) => {
    const b = assignment[i];
    if (b != null) v.bottleIndex = b;
  });

  if (unserved > 0) {
    const shortfall = needed.reduce((a, b) => a + b, 0) - usageUl.reduce((a, b) => a + b, 0);
    warnings.push(
      `${unserved} vial(s) have no solvent left: about ${round(
        shortfall / 1000,
        2
      )} mL short. Add another bottle.`
    );
  }

  return {
    settings,
    vials,
    bottles,
    bottleUsageUl: usageUl,
    totalSolventUl: round(
      usageUl.reduce((a, b) => a + b, 0),
      3
    ),
    unservedVials: unserved,
    warnings,
  };
}

export interface BottleStint {
  /** Index into plan.bottles, which is also the "from bottle N" shown on a vial. */
  index: number;
  bottle: SolventBottle;
  /** Fill minus the bottle's dead volume: what the robot can actually draw. */
  usableUl: number;
  /** What the tip cannot reach, measured, not estimated. */
  deadVolumeUl: number;
  drawnUl: number;
  /** Still drawable after the batch. The dead volume is already out of this. */
  spareUl: number;
  /** Least you can put in and still finish this bottle's vials, dead volume included. */
  minimumFillMl: number;
  /** The vials it serves, in deck order. Empty for a bottle this batch never reaches. */
  vials: VialPlan[];
}

/**
 * Which bottle feeds which vials, and how much is left in each.
 *
 * The robot never finds out that a bottle is empty: every position is written into the file before
 * the run, and it goes where it is told. So the handover point is decided here, and the only thing
 * that can go wrong is a bottle that was not filled to what this says. Then the tip draws air and
 * the vials after that point are short, with nothing to catch it.
 */
export function bottleSchedule(plan: StockPrepPlan): BottleStint[] {
  return plan.bottles.map((bottle, index) => {
    const usableUl = round(usableBottleUl(bottle), 3);
    const drawnUl = round(plan.bottleUsageUl[index] || 0, 3);
    return {
      index,
      bottle,
      usableUl,
      deadVolumeUl: CONTAINER_GEOMETRY.bottle.deadVolumeUl,
      drawnUl,
      spareUl: round(Math.max(0, usableUl - drawnUl), 3),
      // Round up to a tenth of a mL: nobody pours to the microlitre, and erring low is the one
      // mistake that shorts a vial.
      minimumFillMl:
        drawnUl > 0
          ? Math.ceil(((drawnUl + CONTAINER_GEOMETRY.bottle.deadVolumeUl) / 1000) * 10) / 10
          : 0,
      vials: plan.vials.filter((v) => v.bottleIndex === index),
    };
  });
}

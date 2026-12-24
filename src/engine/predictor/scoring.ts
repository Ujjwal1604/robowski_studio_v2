// Robowski Studio - Thermodynamic + Bottleneck Kinetic Scoring & Ring-Size Analysis
import { AcidBaseSummary, ConfidenceClass, PredictionTier, StepEvent, WellConditionConfig } from './types';
import { ReactionRuleDef, SNAR_EWG_OP } from './rules';
import { countSubstruct } from './molQueries';
import { inspectMatchedSite } from './rdkitGraph';

export function computeRingSizesFromMol(mol: any): number[] {
  try {
    const json = JSON.parse(mol.get_json());
    const m0 = json?.molecules?.[0];
    const ext = m0?.extensions?.find((e: any) => Array.isArray(e?.atomRings));
    if (!ext) return [];
    return ext.atomRings.map((r: number[]) => r.length);
  } catch {
    return [];
  }
}

export function evaluateNewRingFactor(
  parentRingSizes: number[][],
  productRingSizes: number[]
): { factor: number; addedSizes: number[]; reject: boolean } {
  const prevCounts = new Map<number, number>();
  for (const rs of parentRingSizes) {
    for (const sz of rs) prevCounts.set(sz, (prevCounts.get(sz) || 0) + 1);
  }
  const prodCounts = new Map<number, number>();
  for (const sz of productRingSizes) {
    prodCounts.set(sz, (prodCounts.get(sz) || 0) + 1);
  }

  const addedSizes: number[] = [];
  for (const [sz, cnt] of prodCounts.entries()) {
    const diff = cnt - (prevCounts.get(sz) || 0);
    for (let i = 0; i < diff; i++) addedSizes.push(sz);
  }

  if (addedSizes.length === 0) {
    return { factor: 1.0, addedSizes: [], reject: false };
  }

  let factor = 1.0;
  let reject = false;
  for (const sz of addedSizes) {
    if (sz <= 4) {
      factor *= 0.04;
      reject = true;
    } else if (sz === 5 || sz === 6) {
      // Baldwin / effective molarity advantage in dilute screening wells
      factor *= 1.38;
    } else if (sz === 7) {
      factor *= 0.62;
    } else {
      // 8+ macrocyclization is negligible in standard HTE concentration
      factor *= 0.05;
      reject = true;
    }
  }
  return { factor, addedSizes, reject };
}

export function temperatureGate(rule: ReactionRuleDef, tempC: number): number {
  const w = Math.max(4, rule.width || 15);
  const z = Math.max(-20, Math.min(20, -(tempC - rule.t50) / w));
  return 1 / (1 + Math.exp(z));
}

export function conditionGate(
  rule: ReactionRuleDef,
  acidBase: AcidBaseSummary,
  cond: WellConditionConfig
): number {
  const isDmso = !cond.solvent || /dmso|dimethyl\s*sulfoxide/i.test(cond.solvent);
  if (rule.requiresSolvent === 'dmso' && !isDmso) {
    return 0.0;
  }

  if (rule.requiresFreeAcid) {
    if (acidBase.freeAcidEq < 0.05) return 0.0;
    return Math.min(1.0, acidBase.acidBlend * Math.min(1.0, acidBase.freeAcidEq * 2.5));
  }

  const denom = acidBase.acidBlend + acidBase.baseBlend + acidBase.neutralBlend || 1;
  let blend =
    (acidBase.acidBlend * rule.acidFactor +
      acidBase.baseBlend * rule.baseFactor +
      acidBase.neutralBlend * rule.neutralFactor) /
    denom;

  if (isDmso && rule.dmsoBoost && rule.dmsoBoost > 1) {
    blend *= rule.dmsoBoost;
  }

  // Ammonium-salt general-acid catalysis in buffered acid/amine wells (e.g. 0.5 eq TsOH + 1 eq amine):
  // protonated amine (R2NH2+) catalyzes carbinolamine -> iminium dehydration and ketone enolization
  if (
    rule.id.includes('carbinolamine_mannich') &&
    acidBase.effectiveMedium === 'buffered' &&
    acidBase.totalAddedAcidEq > 0
  ) {
    const catFrac = Math.min(1.0, acidBase.totalAddedAcidEq / 0.5);
    const bufferedMannich = rule.neutralFactor + (rule.acidFactor - rule.neutralFactor) * 0.85 * catFrac;
    blend = Math.max(blend, bufferedMannich);
  }

  // Krapcho decarbalkoxylation in DMSO benefits from trace water (moist DMSO)
  if (rule.id === 'DC_krapcho_dmso') {
    const water = Math.max(0, Number(cond.waterPct) || 0);
    if (water < 0.05) blend *= 0.65;
  }

  // Water retardation on dehydrations
  if (rule.waterSensitiveReverse) {
    const water = Math.max(0, Number(cond.waterPct) || 0);
    const waterFactor = 1 / (1 + 0.06 * water);
    blend *= waterFactor;
  }

  return Math.max(0, Math.min(1, blend));
}

/**
 * Local steric crowding factor from RDKit descriptors & simple structural motifs.
 * Evaluates tert-butyl / quaternary branching near functional groups.
 */
export function estimateStericFactor(
  rule: ReactionRuleDef,
  reactantSmiles: string[],
  rdkit: any
): number {
  if (!rule.stericRule || rule.stericRule === 'none') return 1.0;

  // RDKit substructure queries so atom order in SMILES never affects steric penalties
  const TERT_BUTYL = '[CX4;H0]([CH3])([CH3])[CH3]';
  const KETONE = '[CX3;H0](=O)([#6])[#6]';
  const ALDEHYDE = '[CX3;H1](=O)[#6]';
  const AMINE_N = '[NX3;H2,H1;!$(N-C=[O,N,S])]';
  const ARYL_AMINE_N = '[NX3;H2,H1;$(N-c);!$(N-C=[O,N,S])]';

  let factor = 1.0;
  for (const smi of reactantSmiles) {
    if (rule.stericRule === 'alpha_branching') {
      const tBu = countSubstruct(rdkit, smi, TERT_BUTYL);
      if (tBu > 0) factor *= Math.pow(0.74, Math.min(2, tBu));
      if (
        !rule.id.includes('mannich') &&
        countSubstruct(rdkit, smi, KETONE) > 0 &&
        countSubstruct(rdkit, smi, ALDEHYDE) === 0
      ) {
        factor *= 0.85;
      }
    } else if (rule.stericRule === 'nucleophile_crowding') {
      const tBu = countSubstruct(rdkit, smi, TERT_BUTYL);
      if (tBu > 0 && countSubstruct(rdkit, smi, AMINE_N) > 0) {
        factor *= Math.pow(0.82, Math.min(2, tBu));
      }
      if (
        countSubstruct(rdkit, smi, ARYL_AMINE_N) > 0 &&
        countSubstruct(rdkit, smi, AMINE_N) === countSubstruct(rdkit, smi, ARYL_AMINE_N)
      ) {
        factor *= 0.86;
        // Local ortho steric crowding on the specific aniline ring (e.g. 2,6-dimethylaniline)
        const site = inspectMatchedSite(rdkit, smi, ARYL_AMINE_N);
        if (site.ring && site.ring.orthoBlockers >= 1.2) {
          factor *= Math.max(0.55, 1 - 0.16 * site.ring.orthoBlockers);
        }
      }
      // Local ortho steric crowding on hindered aryl aldehydes (e.g. mesitaldehyde)
      if (countSubstruct(rdkit, smi, '[CX3;H1](=O)c') > 0) {
        const aldSite = inspectMatchedSite(rdkit, smi, '[CX3;H1](=O)c');
        if (aldSite.ring && aldSite.ring.orthoBlockers >= 1.4) {
          factor *= Math.max(0.62, 1 - 0.14 * aldSite.ring.orthoBlockers);
        }
      }
    }
  }

  return Math.max(0.25, Math.min(1.0, factor));
}

const SN2_I = '[CX4;H3,H2,H1]I';
const SN2_BR = '[CX4;H3,H2,H1]Br';
const SN2_CL = '[CX4;H3,H2,H1]Cl';
const SN2_SULFONATE = '[CX4;H3,H2,H1][OX2][SX4](=[OX1])(=[OX1])[#6]';

// Same activation definition the AR_* rules match on; imported so the two can never drift apart.
const SNAR_ACT_BASE = SNAR_EWG_OP;
const SNAR_ACT_F = `[c;${SNAR_ACT_BASE}]F`;
const SNAR_ACT_CL = `[c;${SNAR_ACT_BASE}]Cl`;
const SNAR_ACT_BR = `[c;${SNAR_ACT_BASE}]Br`;
const SNAR_ACT_I = `[c;${SNAR_ACT_BASE}]I`;
const SNAR_ACT_OTF = `[c;${SNAR_ACT_BASE}][OX2][SX4](=[OX1])(=[OX1])C(F)(F)F`;

const ELEC_ALDEHYDE = '[CX3;$([CH1](=O)[#6]),$([CH2]=O)]=O';
const ELEC_ARYL_KETONE = '[CX3;H0](=O)(c)[#6]';
const ELEC_ALIPH_KETONE = '[CX3;H0](=O)([CX4])[CX4]';
const ELEC_MALONONITRILE = '[CX4;H2](C#N)C#N';

/**
 * Leaving group & electrophile electronics modifier (I > Br > Cl for SN2; F > Cl > Br > I for SNAr;
 * aldehyde > aliphatic ketone > aryl ketone for carbonyl additions).
 * Uses RDKit substructure queries on the reacting electrophile so spectator halogens / CF3 never misfire.
 */
export function estimateElectronicFactor(
  rule: ReactionRuleDef,
  reactantSmiles: string[],
  rdkit?: any
): number {
  let factor = 1.0;
  const electrophile = reactantSmiles[0] || '';

  if (rdkit) {
    if (
      rule.stepLabel === 'SN(N)' ||
      rule.stepLabel === 'SN(S)' ||
      rule.stepLabel === 'SN(O)' ||
      rule.stepLabel === 'SN(C)' ||
      rule.id.startsWith('OX_kornblum')
    ) {
      if (rule.id.includes('sulfonate') || rule.id.includes('tosylate')) {
        if (countSubstruct(rdkit, electrophile, SN2_SULFONATE) > 0) factor *= 1.04;
      } else if (!rule.id.includes('epoxide') && !rule.id.includes('sulfonyl_halide')) {
        if (countSubstruct(rdkit, electrophile, SN2_I) > 0) factor *= 1.08;
        else if (countSubstruct(rdkit, electrophile, SN2_BR) > 0) factor *= 1.02;
        else if (countSubstruct(rdkit, electrophile, SN2_CL) > 0) factor *= 0.86;
      }
    }

    if (rule.stepLabel === 'AR') {
      if (countSubstruct(rdkit, electrophile, SNAR_ACT_F) > 0) factor *= 1.08; // F is fastest in SNAr
      else if (countSubstruct(rdkit, electrophile, SNAR_ACT_OTF) > 0) factor *= 1.02;
      else if (countSubstruct(rdkit, electrophile, SNAR_ACT_CL) > 0) factor *= 0.96;
      else if (countSubstruct(rdkit, electrophile, SNAR_ACT_BR) > 0) factor *= 0.88;
      else if (countSubstruct(rdkit, electrophile, SNAR_ACT_I) > 0) factor *= 0.84;
    }

    if (
      (rule.stepLabel === 'NA(N)' || rule.stepLabel === 'NA(C)') &&
      !rule.id.includes('isocyanate') &&
      !rule.id.includes('nitrile') &&
      !rule.id.includes('imine') &&
      !rule.id.includes('mannich')
    ) {
      // Malononitrile has higher intrinsic carbon-acid reactivity than malonate esters
      if (reactantSmiles.some((s) => countSubstruct(rdkit, s, ELEC_MALONONITRILE) > 0)) {
        factor *= 1.08;
      }
      // Distinguish aldehydes vs aliphatic ketones vs aryl ketones (ketimines from aryl ketones are much less favorable)
      const hasAld = countSubstruct(rdkit, electrophile, ELEC_ALDEHYDE) > 0;
      if (!hasAld) {
        if (countSubstruct(rdkit, electrophile, ELEC_ARYL_KETONE) > 0) {
          factor *= 0.52;
        } else if (countSubstruct(rdkit, electrophile, ELEC_ALIPH_KETONE) > 0) {
          factor *= 0.8;
        }
      } else {
        // Local Hammett electronics on the specific aromatic ring attached to an aryl aldehyde
        const aldSite = inspectMatchedSite(rdkit, electrophile, '[CX3;H1](=O)c');
        if (aldSite.ring) {
          if (aldSite.ring.ewgStrength > 0.4) {
            factor *= Math.min(1.12, 1 + 0.06 * aldSite.ring.ewgStrength);
          } else if (aldSite.ring.edgStrength > 0.5) {
            factor *= Math.max(0.84, 1 - 0.09 * aldSite.ring.edgStrength);
          }
        }
      }
    }

    // Formaldehyde-derived carbinolamines (R2N-CH2-OH <-> R2N+=CH2) are unhindered, hyper-electrophilic Mannich iminium equivalents
    if (rule.id.includes('carbinolamine_mannich')) {
      const hasFormaldehydeCarbinolamine = reactantSmiles.some(
        (s) => countSubstruct(rdkit, s, '[CX4;H2]([OX2H1])[NX3]') > 0
      );
      if (hasFormaldehydeCarbinolamine) {
        factor *= 1.12;
      }
    }

    // Site-localized Hammett electronics on aniline/arylamine nucleophiles (e.g. 4-nitroaniline vs 4-methoxyaniline)
    if (
      reactantSmiles.length >= 2 &&
      (rule.stepLabel === 'NA(N)' ||
        rule.stepLabel === 'MI(N)' ||
        rule.stepLabel === 'SN(N)' ||
        rule.stepLabel === 'AR' ||
        rule.stepLabel === 'AS(N)')
    ) {
      const nuc = reactantSmiles[1];
      const anilSite = inspectMatchedSite(rdkit, nuc, '[NX3;H2,H1;$(N-c);!$(N-C=[O,S,N]);!$(N-S=O)]');
      const hasAliphAmine = countSubstruct(rdkit, nuc, '[NX3;H2,H1;$(N-[#6;X4]);!$(N-C=[O,S,N]);!$(N-S=O);!$(N-c)]') > 0;
      if (anilSite.matched && anilSite.ring && !hasAliphAmine) {
        if (anilSite.ring.ewgStrength > 0.5) {
          factor *= Math.max(0.55, 1 - 0.22 * anilSite.ring.ewgStrength);
        } else if (anilSite.ring.edgStrength > 0.4) {
          factor *= Math.min(1.12, 1 + 0.07 * anilSite.ring.edgStrength);
        }
      }
    }

    // Deactivate Friedel-Crafts / Mannich EA and DMSO Pummerer electrophilic attack on 5-membered pyrrole/indole rings bearing strong conjugating EWGs
    if (
      rule.stepLabel === 'EA' ||
      rule.id === 'OX_dmso_pummerer_sme' ||
      rule.id === 'OX_dmso_methylene_bisindole'
    ) {
      const fiveRingSub =
        rule.id === 'EA_bis_indole_pyrrole' ? reactantSmiles[1] || '' : electrophile;
      const ewgOnFiveRing = countSubstruct(
        rdkit,
        fiveRingSub,
        '[c;r5;$(c([CX3]=O)),$(c(C#N)),$(c([NX3+](=O)[O-])),$(c(S(=O)=O)),$(c(C(F)(F)F))]'
      );
      if (ewgOnFiveRing > 0) {
        // Strong ring deactivation (especially -COCCl3, -CHO, -NO2, -CN on pyrrole/indole)
        const hasTrichloroOrNitro =
          countSubstruct(rdkit, fiveRingSub, '[c;r5]C(=O)C(Cl)(Cl)Cl') > 0 ||
          countSubstruct(rdkit, fiveRingSub, '[c;r5][NX3+](=O)[O-]') > 0;
        factor *= hasTrichloroOrNitro ? 0.22 : 0.38;
      }
    }

    // Ketimines from aryl ketones are thermodynamically & kinetically disfavored vs aldimines
    if (rule.id === 'DH_imine') {
      if (countSubstruct(rdkit, electrophile, '[CX4;H0]([OX2H1])([NX3;H2,H1])(c)[#6]') > 0) {
        factor *= 0.65;
      }
    }
  } else {
    const joined = reactantSmiles.join('.');
    if (rule.stepLabel === 'NA(N)' || rule.stepLabel === 'NA(C)') {
      if (/N#CCC#N/.test(joined)) factor *= 1.08;
    }
  }

  return Math.max(0.2, Math.min(1.15, factor));
}

// Equilibrium constants of reversible step types:
// Bimolecular steps use M^-1 (multiplied by cM); unimolecular dehydration DH shifts strongly right in organic
// solvent relative to the hemiaminal while remaining water-sensitive.
const K_EQ: Record<string, number> = {
  'NA(N)': 3,
  'NA(C)': 3,
  'NA(O)': 2,
  'NA(S)': 5,
  'MI(N)': 10,
  'MI(C)': 40,
  'MI(S)': 8,
  'MI(O)': 3,
  DH: 50, // dehydration equilibrium relative to hemiaminal so imines stay viable in 15-50 mM wells
  IS: 10,
  Tautomer: 0.6,
};
// NOTE: these feed the reported `persistence` only, so they are rough by design. They are NOT
// fitted thermodynamics, and they are keyed by step type, which cannot express the thing that
// matters most - a carbonyl addition's equilibrium depends on the carbonyl (formaldehyde >>
// aldehyde > ketone) and a vinylogous amide is far more stable than an imine. Anything that turns
// these into real reverse rates has to re-fit them first; see the note in equilibriumPersistence.
const K_EQ_BY_RULE: Record<string, number> = {
  // An enamine's C=C is somewhat less settled than a plain imine's C=N, and that is ALL this
  // number should say. It used to be 5 against a DH base of 50, i.e. a tenfold penalty, because it
  // was also standing in for "enamines hydrolyse readily in wet DMSO" and for the ketone such a
  // reaction starts from. Both of those are now accounted for elsewhere - water in the divisor
  // below, the ketone in carbonylAffinityFactor - so leaving it at 5 charged for them three times
  // and pinned every enamine to the persistence floor.
  DH_enamine: 20,
};
const DEFAULT_K_EQ = 5;
const EFFECTIVE_MOLARITY = 5;
const REF_CONC_MM = 50;
const HALF_SAT_MM = 8;

export interface ScoreContext {
  concMm?: number;
  waterPct?: number;
  /** Length of the run. Defaults to DEFAULT_HOURS, the app's own default well time. */
  hours?: number;
}

/** Fallback run length, matching the ELN default in conditions.ts. */
export const DEFAULT_HOURS = 16;

/**
 * Turning a stepWeight into a rate constant.
 *
 * stepWeight is a 0..1.15 plausibility, not a rate, so the mapping is a choice and it is made here
 * in one place. It is exponential, because real reactivity differences across a rule set span orders
 * of magnitude, while stepWeight only spans one decade linearly: treating 0.5 as "half as fast as
 * 1.0" would make every rule look equally fast and destroy any ability to rank them.
 *
 *   k = K_REF * 10^(decadesBelowReference(w))      [per hour]
 *
 * K_REF is the rate of an ideal step (w = 1): half-life ~12 min, i.e. done long before the plate is
 * pulled, but not so fast that everything slower still finishes. That second part matters as much
 * as the first. Conversion is 1 - exp(-k*t), which saturates: once k*t is past about 5 every step
 * reads as 100% and the score stops being able to tell anything apart. With K_REF at 20/h a 16 h
 * run put k*t at 320 for an ideal step, so even two decades down was still pinned at the ceiling,
 * and benzaldehyde and acetophenone - and a dilute well and a concentrated one - came out equal.
 * K_REF is set so that the slowest believable step still has k*t near 1, leaving the whole band
 * resolvable.
 *
 * The curve has TWO slopes, because one straight line cannot do this job. Measuring stepWeight
 * across real wells shows the scale is not used evenly - it is bimodal, with an empty gap in it:
 *
 *   w = 0.03 - 0.07   chemistry that must not happen: unactivated SNAr (0.064), chlorobenzene +
 *                     amine (0.064), Pummerer on an indole (0.034), 2-chloropyridine + amine at
 *                     25 C (0.051 - the temperature gate multiplies into the weight, so a cold
 *                     run lands here too)
 *   w = 0.08 - 0.25   essentially empty
 *   w = 0.26 - 0.80   ordinary bench chemistry: enamine dehydration (0.265), ketone aldol (0.282),
 *                     acetophenone imine (0.387 - 0.409), 2-chloropyridine + amine at 120 C
 *                     (0.546), hydrazone of an aldehyde (0.617), benzaldehyde + amine (0.787),
 *                     activated SNAr (0.795)
 *
 * A single slope steep enough to bury the first band also spreads the third band over two and a
 * half decades, which is what went wrong: a ketone and an aldehyde sit at opposite ends of ordinary
 * chemistry, so they came out 250x apart, and in a well containing both the ketone was starved to a
 * rounding error. But a slope gentle enough to keep ketones alive lets unactivated SNAr through.
 *
 * So the slope changes at the gap. Above RATE_PIVOT_W the fall is gentle, because everything there
 * is real chemistry and the differences between those steps are real but modest. Below it the fall
 * is steep, because that band is things that should not happen at all.
 */
export const K_REF_PER_HOUR = 3.5;
/** Where believable chemistry stops: the middle of the measured gap in the stepWeight scale. */
export const RATE_PIVOT_W = 0.18;
/** Decades of rate spread across the believable band, w = 1 down to the pivot. */
export const NEAR_DECADES = 1.75;
/** Further decades from the pivot down to w = 0, where the doubtful chemistry lives. */
export const FAR_DECADES = 3.0;

/** How many decades below the ideal-step rate a given stepWeight sits. Always <= 0. */
export function rateDecadesBelowReference(w: number): number {
  if (w >= RATE_PIVOT_W) return (NEAR_DECADES * (w - 1)) / (1 - RATE_PIVOT_W);
  return -NEAR_DECADES - (FAR_DECADES * (RATE_PIVOT_W - w)) / RATE_PIVOT_W;
}

/**
 * Reversible steps are discounted when sharing out an intermediate, because material that goes down
 * them comes back and gets another chance at the competing channels. Applied to numerator and
 * denominator alike, so the shares at a node still sum to 1 and a committed step simply wins more.
 *
 * This is a stand-in for running the step backwards, which the network solver does not do; see the
 * note in equilibriumPersistence for why that is still the case.
 */
/**
 * Below the 5% line, how plausible the route has to be to count as Trace rather than Speculative.
 * bottleneckScore is the per-step plausibility read off the real structures, so this asks "would
 * this chemistry go at all", independently of how much material the branch competition left it.
 */
export const TRACE_PLAUSIBILITY = 0.3;

export const REVERSIBLE_RATE_DISCOUNT = 0.4;

/** Pseudo-first-order rate constant (per hour) for one step. */
export function stepRateConstant(step: StepEvent, ctx: ScoreContext = {}): number {
  const w = Math.max(0.01, Math.min(1.15, step.stepWeight));
  let k = K_REF_PER_HOUR * Math.pow(10, rateDecadesBelowReference(w));
  if (step.reversible) k *= REVERSIBLE_RATE_DISCOUNT;
  // A bimolecular step also depends on how concentrated the well is.
  if (step.reactantSmiles.length >= 2) {
    const c = Math.max(1, ctx.concMm ?? REF_CONC_MM);
    k *= c / (c + HALF_SAT_MM) / (REF_CONC_MM / (REF_CONC_MM + HALF_SAT_MM));
  }
  return k;
}

// ---------------------------------------------------------------------------------------------
// Structure-aware equilibrium
//
// How FAST a step is has always been read off the actual molecules. Where it SETTLES was not: it
// was K_EQ above, about seven numbers keyed by the type of step, so formaldehyde, acetone and
// benzophenone adding an amine all got 3, and an imine, an enaminone and a hydrazone all got 50.
// Those differ by orders of magnitude. The table survives below as the base value for each step
// type - a sensible "typical" case - and what follows are structural corrections to it.
//
// Speed and position are related but they are NOT the same quantity, and this must never be
// derived from stepWeight. An aldol addition is fast and uphill, which is the whole reason an
// aldol condensation needs its dehydration to pull it over. tests/equilibriumStructure.test.ts
// holds the known answers, including that one as the guard.
// ---------------------------------------------------------------------------------------------

const EQ_FORMALDEHYDE = '[CX3;H2]=[OX1]';
const EQ_ALDEHYDE = '[CX3;H1](=[OX1])[#6]';
const EQ_ARYL_ALDEHYDE = '[CX3;H1](=[OX1])c';
const EQ_DIARYL_KETONE = '[CX3;H0](=[OX1])(c)c';
const EQ_ARYL_KETONE = '[CX3;H0](=[OX1])(c)[CX4]';
const EQ_ALIPH_KETONE = '[CX3;H0](=[OX1])([CX4])[CX4]';
const EQ_CONJ_ENONE = '[CX3](=[OX1])[CX3]=[CX3]';
// A carbonyl flanked by something strongly withdrawing is far more hydrated / more added-to:
// glyoxylic acid, pyruvate, trifluoromethyl ketones, ninhydrin-like systems.
const EQ_ACTIVATED_CARBONYL =
  '[CX3](=[OX1])[$(C(F)(F)F),$(C#N),$([CX3]=[OX1]),$(C(=O)[OX2H1]),$([NX3+](=O)[O-])]';

const EQ_ALPHA_NUCLEOPHILE = '[NX3;H2,H1][$([NX3]),$([OX2H1])]'; // hydrazine, hydroxylamine
const EQ_ARYL_AMINE = '[NX3;H2,H1;!$(N[CX3]=[OX1])]c';
const EQ_SEC_AMINE = '[NX3;H1;!$(N[CX3]=[OX1]);!$(Nc)]([CX4])[CX4]';
const EQ_AMIDE_N = '[NX3][CX3]=[OX1]';
const EQ_AMMONIA = '[NX3;H3]';
const EQ_NH_IMINE = '[CX3]=[NX2;H1]';

const EQ_ENAMINONE = '[NX3][CX3]=[CX3][CX3]=[OX1]'; // vinylogous amide
const EQ_ENAMINE = '[NX3;!$(N[CX3]=[OX1])][CX3]=[CX3]';
const EQ_HYDRAZONE = '[CX3]=[NX2][NX3]';
const EQ_OXIME = '[CX3]=[NX2][OX2H1]';
const EQ_CONJ_IMINE = '[CX3](=[NX2])[c,$([CX3]=[CX3])]';
// Conjugated on BOTH sides, as in benzylideneaniline: a bench-stable solid, not a species that
// needs arguing for. Crediting only one side left it below the carbinolamine in a dilute well.
const EQ_DIARYL_IMINE = '[c,$([CX3]=[CX3])][CX3]=[NX2][c,$([CX3]=[CX3])]';
const EQ_CONJ_ALKENE = '[CX3]=[CX3][c,$([CX3]=[OX1]),$(C#N)]';

/** Does this SMILES contain the pattern? Cheap wrapper that never throws. */
const has = (rdkit: any, smiles: string, smarts: string): boolean => {
  if (!rdkit || !smiles) return false;
  try {
    return countSubstruct(rdkit, smiles, smarts) > 0;
  } catch {
    return false;
  }
};

const EQ_ANY_CARBONYL = '[CX3]=[OX1]';

/**
 * Which reactant is the carbonyl, and which is attacking it.
 *
 * This used to be read off POSITION - reactantSmiles[0] was taken to be the electrophile - and
 * position is not a role. The engine passes the species it is EXPANDING first, so the order is
 * just whichever half the search reached first. When an amine was the parent, the amine went to
 * carbonylAffinityFactor and the carbonyl to nucleophileAffinityFactor; neither matched, both
 * returned 1, and the structure-aware model quietly switched itself off for that step - a ketone
 * then scored like formaldehyde. Roles come from structure instead, so the answer no longer
 * depends on which way round the search happened to find the pair.
 */
function splitRoles(
  rdkit: any,
  reactantSmiles: string[]
): { electrophile: string; nucleophile: string } {
  const first = reactantSmiles[0] ?? '';
  const rest = reactantSmiles.slice(1);
  if (!rest.length) return { electrophile: first, nucleophile: first };
  if (has(rdkit, first, EQ_ANY_CARBONYL)) return { electrophile: first, nucleophile: rest.join('.') };
  const i = rest.findIndex((r) => has(rdkit, r, EQ_ANY_CARBONYL));
  if (i < 0) return { electrophile: first, nucleophile: rest.join('.') };
  return {
    electrophile: rest[i],
    nucleophile: [first, ...rest.filter((_, j) => j !== i)].join('.'),
  };
}

/**
 * How much more (or less) willing this carbonyl is to be added to than a plain alkyl aldehyde.
 *
 * Anchored to measured HYDRATION constants, which are the best-characterised equilibria of exactly
 * this shape - a nucleophile adding across C=O to give a tetrahedral adduct. Relative to
 * acetaldehyde at 1, K_hyd runs roughly:
 *
 *   formaldehyde 2000   acetaldehyde 1   benzaldehyde 0.008   acetone 0.0014
 *   acetophenone 6e-5   benzophenone ~1e-6
 *
 * That is nine orders of magnitude, and more than a carbinolamine really spans: an amine is a far
 * better nucleophile than water, which flattens the series. The factors below are close to the
 * square root of those ratios, a standard way of carrying a trend from one nucleophile to another.
 * It keeps the ordering and the honest size of the gaps while staying in a range a prediction can
 * live with. This is the span a single step-type constant could not express at all.
 */
function carbonylAffinityFactor(rdkit: any, electrophile: string): number {
  if (has(rdkit, electrophile, EQ_ACTIVATED_CARBONYL)) return 25;
  if (has(rdkit, electrophile, EQ_FORMALDEHYDE)) return 45;
  if (has(rdkit, electrophile, EQ_ALDEHYDE)) {
    // Conjugation stabilises the carbonyl you start from, so there is less to gain by adding.
    if (has(rdkit, electrophile, EQ_CONJ_ENONE)) return 0.06;
    if (has(rdkit, electrophile, EQ_ARYL_ALDEHYDE)) return 0.09;
    return 1;
  }
  if (has(rdkit, electrophile, EQ_DIARYL_KETONE)) return 0.001;
  if (has(rdkit, electrophile, EQ_ARYL_KETONE)) return 0.008;
  if (has(rdkit, electrophile, EQ_ALIPH_KETONE)) return 0.037;
  return 1;
}

/**
 * How much more (or less) willing this nucleophile is than a plain primary alkyl amine.
 *
 * Note how little of the hydrazine advantage lives here. The alpha effect is mostly KINETIC - it
 * makes hydrazine and hydroxylamine better nucleophiles - and the thermodynamic part of why
 * hydrazone and oxime ligation hold up in water is the conjugated C=N they end at, not the
 * tetrahedral adduct on the way. Putting the whole advantage on the addition left the carbinolamine
 * of a hydrazine sitting at 48% of the well and ranking as a confident product, which it is not.
 * It belongs on the dehydration, below.
 */
function nucleophileAffinityFactor(rdkit: any, nu: string): number {
  if (has(rdkit, nu, EQ_ALPHA_NUCLEOPHILE)) return 4;
  // Ammonia, which arrives here only as something another step released. Its hemiaminal is not a
  // species you can put on a plate: it reverts, or it runs on to an imine that oligomerises.
  // Left at the default it was read as an ordinary primary amine and parked at 14-20% of an
  // aldehyde - a confident-looking row for a compound nobody can isolate.
  if (has(rdkit, nu, EQ_AMMONIA)) return 0.12;
  if (has(rdkit, nu, EQ_AMIDE_N)) return 0.05;
  if (has(rdkit, nu, EQ_ARYL_AMINE)) return 0.35;
  if (has(rdkit, nu, EQ_SEC_AMINE)) return 0.6;
  return 1;
}

/**
 * How much the double bond being formed is stabilised, relative to a plain alkyl imine.
 *
 * This is where the real difference between an imine and a hydrazone, an oxime or a vinylogous
 * amide sits: all of them are conjugated and an alkyl imine is not.
 */
function dehydrationProductFactor(rdkit: any, product: string): number {
  // An unsubstituted C=N-H is the one imine with nothing holding it together: it hydrolyses and
  // self-condenses. Applied as a multiplier, not a branch, so a conjugated N-H imine still ranks
  // above an aliphatic one - it is the N-H that costs, not the rest of the molecule.
  const nh = has(rdkit, product, EQ_NH_IMINE) ? 0.2 : 1;
  if (has(rdkit, product, EQ_OXIME)) return 50;
  if (has(rdkit, product, EQ_HYDRAZONE)) return 40;
  if (has(rdkit, product, EQ_ENAMINONE)) return 18; // vinylogous amide, strongly delocalised
  if (has(rdkit, product, EQ_DIARYL_IMINE)) return nh * 10;
  if (has(rdkit, product, EQ_CONJ_IMINE)) return nh * 2.5;
  if (has(rdkit, product, EQ_CONJ_ALKENE)) return 3;
  return nh;
}

/**
 * Where one reversible step sits at equilibrium: [product]/[reactant] at the well's concentration,
 * dimensionless. 0 for a step that does not come back.
 *
 * This is the number a network solver would turn into a reverse rate (k_reverse = k_forward /
 * ratio), and the same number `equilibriumPersistence` uses, so the two cannot drift apart.
 */
export function estimateEquilibriumRatio(
  rule: ReactionRuleDef,
  reactantSmiles: string[],
  productSmiles: string | undefined,
  ctx: ScoreContext = {},
  rdkit?: any
): number {
  if (!rule.reversible) return 0;
  const cM = Math.max(1, ctx.concMm ?? REF_CONC_MM) / 1000;
  const water = Math.max(0, ctx.waterPct ?? 0);
  const base = K_EQ_BY_RULE[rule.id] ?? K_EQ[rule.stepLabel] ?? DEFAULT_K_EQ;

  if (rule.stepLabel === 'DH') {
    const k = base * dehydrationProductFactor(rdkit, productSmiles ?? '');
    return k / (1 + 0.35 * water);
  }
  if (rule.stepLabel === 'Tautomer') return base * tautomerProductFactor(rdkit, productSmiles ?? '');

  // Additions to a carbonyl: both halves of the step matter.
  let k = base;
  if (rule.stepLabel.startsWith('NA(') || rule.stepLabel.startsWith('MI(')) {
    const { electrophile, nucleophile } = splitRoles(rdkit, reactantSmiles);
    k *= carbonylAffinityFactor(rdkit, electrophile);
    if (rule.stepLabel === 'NA(N)') k *= nucleophileAffinityFactor(rdkit, nucleophile);
  }

  return rule.numReactants >= 2 ? k * cM : k * EFFECTIVE_MOLARITY;
}

/**
 * How far a tautomerisation actually goes, from the structure of the form it produces.
 *
 * The flat K of 0.6 said that 37% of ANY imine sits as its enamine. That is not what an
 * imine/enamine pair does: unlike keto/enol, the C=N form is the stable one, by two or three
 * orders of magnitude, and the enamine is a reactive trace. Only when the enamine is held in
 * conjugation - a vinylogous amide above all - does it take a real share. The flat value was
 * harmless while each form was priced on its own, and stopped being harmless the moment the two
 * forms had to divide one pool between them: it took a third of every ketone hydrazone away and
 * dropped it a tier.
 *
 * This does not throttle what the enamine goes on to DO. Its rate constant is untouched, so
 * enamine chemistry still runs; what changes is how much of the pool the enamine itself is
 * reported as holding.
 */
function tautomerProductFactor(rdkit: any, product: string): number {
  if (!product) return 1;
  if (has(rdkit, product, EQ_ENAMINONE)) return 30; // vinylogous amide: the enamine wins
  // Being an enamine is the deciding feature, so it is asked FIRST. Conjugation was asked first
  // once, and the enamine of an acetophenone imine - a styrene, so a conjugated alkene - took the
  // 2.5x meant for a plain C=C isomerisation and outscored the imine it came from. Conjugation
  // does steady an enamine, but nothing like enough to beat a C=N that is conjugated to the very
  // same ring.
  if (has(rdkit, product, EQ_ENAMINE)) return has(rdkit, product, EQ_CONJ_ALKENE) ? 0.08 : 0.03;
  if (has(rdkit, product, EQ_CONJ_ALKENE)) return 2.5; // a C=C moving into conjugation
  return 1;
}

/** As above, for a step the engine has already built. */
export function stepEquilibriumRatio(step: StepEvent, ctx: ScoreContext = {}): number {
  if (!step.reversible) return 0;
  if (typeof step.equilibriumRatio === 'number') return step.equilibriumRatio;
  // Fallback for a chain built without the structural pass: the old step-type behaviour.
  const cM = Math.max(1, ctx.concMm ?? REF_CONC_MM) / 1000;
  const water = Math.max(0, ctx.waterPct ?? 0);
  const k = K_EQ_BY_RULE[step.ruleId] ?? K_EQ[step.stepLabel] ?? DEFAULT_K_EQ;
  if (step.stepLabel === 'DH') return k / (1 + 0.35 * water);
  if (step.stepLabel === 'Tautomer') return k;
  if (step.reactantSmiles.length >= 2) return k * cM;
  return k * EFFECTIVE_MOLARITY;
}

/** Fraction of an intermediate consumed in `hours`, given the total rate of everything draining it. */
export function nodeConversion(totalOutRatePerHour: number, hours: number): number {
  if (!(totalOutRatePerHour > 0) || !(hours > 0)) return 0;
  return 1 - Math.exp(-totalOutRatePerHour * hours);
}

/**
 * Share of a reversible end-species expected to persist at equilibrium.
 */
/**
 * The raw equilibrium ratio of a species against the last thing it cannot go back past, or null
 * when nothing at the end of its chain is reversible.
 *
 * `equilibriumPersistence` turns this into x/(1+x), which answers "this form against everything
 * else" and so cannot be added up: an imine at 0.607 and its own enamine tautomer at 0.481 came
 * to 109% of one pool. The engine needs the bare ratio to share one reversible pool out among all
 * the forms sitting in it.
 */
export function equilibriumRatio(chain: StepEvent[], ctx: ScoreContext = {}): number | null {
  let x = 1;
  let n = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    const st = chain[i];
    if (!st.reversible) break;
    x *= stepEquilibriumRatio(st, ctx);
    n++;
  }
  return n === 0 ? null : x;
}

export function equilibriumPersistence(chain: StepEvent[], ctx: ScoreContext = {}): number {
  const cM = Math.max(1, ctx.concMm ?? REF_CONC_MM) / 1000;
  const water = Math.max(0, ctx.waterPct ?? 0);
  let x = 1;
  let n = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    const st = chain[i];
    if (!st.reversible) break;
    x *= stepEquilibriumRatio(st, ctx);
    n++;
  }
  if (n === 0) return 1;
  return Math.max(0.02, Math.min(0.97, x / (1 + x)));
}

/**
 * Pathway plausibility.
 *
 * `pathFlux` is the fraction of the limiting substrate that reaches this species, computed by the
 * engine from the whole reaction network: at every intermediate the material is split between the
 * channels draining it in proportion to their rates, and only the part that reacts within the run
 * time moves on. See `computePathFlux` in engine.ts.
 *
 * That single number replaces what used to be four separate guards - a bottleneck term, an 8%
 * per-step depth discount, a concentration factor and a competition penalty. They were all
 * approximating the same thing, so stacking them penalised a long chain four times over. Chain
 * length now costs exactly what the kinetics say it costs: each extra step is another node where
 * material is shared out and another conversion that has to finish in time.
 *
 * `bottleneckScore` is still computed and reported, because the UI shows it as a "weakest step"
 * diagnostic, but it no longer feeds the score.
 */
export function scoreChain(
  chain: StepEvent[],
  cumulativeThermoBonus: number,
  isTransient: boolean,
  lowestClass: ConfidenceClass,
  pathFlux = 1.0,
  ctx: ScoreContext = {},
  /**
   * The share of its reversible pool this species gets, when the engine has worked that out
   * across every form sitting in the same pool. Left out, the species is priced on its own.
   */
  persistenceOverride?: number
): {
  score: number;
  likelihood: number;
  persistence: number;
  bottleneckScore: number;
  thermoBoost: number;
  pathFlux: number;
  tier: PredictionTier;
} {
  if (chain.length === 0) {
    return {
      score: 1.0, likelihood: 1.0, persistence: 1.0, bottleneckScore: 1.0,
      thermoBoost: 0, pathFlux: 1.0, tier: 'High',
    };
  }

  const weights = chain.map((s) => Math.max(0.01, Math.min(1.15, s.stepWeight)));
  const minW = Math.min(...weights);
  const logSum = weights.reduce((acc, w) => acc + Math.log(w), 0);
  const geomMean = Math.exp(logSum / weights.length);

  // Reported as a "weakest step" diagnostic only - the kinetics in pathFlux already price this in.
  const bottleneckScore = Math.pow(minW, 0.48) * Math.pow(geomMean, 0.52);

  const thermoBoost = Math.min(0.32, Math.max(-0.08, cumulativeThermoBonus * 0.42));
  // A downhill step helps by locking the product in rather than by going faster, so thermodynamics
  // is a modest nudge on the flux, not a driver of it.
  //
  // Capped at 1, never above. `pathFlux` is already a share of the limiting substrate, so a
  // thermodynamic BONUS on top of it would conjure material that was never charged to a
  // substrate: at the old ceiling of 1.1 a favourable reaction was reported 10% higher than the
  // flux it was given, and two bis(indolyl)methane regioisomers carrying 0.862 and 0.131 of the
  // benzaldehyde between them came out at 94.8% and 14.4% - 109% of an aldehyde there was one
  // equivalent of. Downhill now means no penalty rather than a prize; uphill still costs.
  const thermoFactor = Math.min(1, Math.max(0.8, 0.88 + thermoBoost));

  const likelihood = Math.max(0, Math.min(0.98, Math.max(0, pathFlux) * thermoFactor));
  // The override wins even for a species that ends irreversibly: it may still be the ANCHOR of a
  // reversible pool - the pyrazolone that its own enol tautomer sits in equilibrium with - and an
  // anchor that keeps all of itself while its tautomer draws a share as well puts the pair over
  // 100% of the pool.
  const persistence =
    persistenceOverride ?? (isTransient ? equilibriumPersistence(chain, ctx) : 1.0);
  // Straight multiplication, not the old `0.4 + 0.6 * persistence` floor. The floor was there to
  // keep reversible intermediates visible when the score was an abstract plausibility; now that the
  // score is a share of material it would be a lie, and it is what used to leave a hemiaminal
  // scoring about as high as the imine it almost entirely turns into.
  const rawScore = likelihood * persistence;

  const score = Math.max(0, Math.min(0.98, Math.round(rawScore * 1000) / 1000));

  // Thresholds re-based for the new meaning. The score is now the predicted fraction of the
  // limiting substrate, so the old 0.55 cut would have demanded that a product take more than half
  // of everything - which almost nothing does once branches genuinely compete. The High cut is set
  // at 0.30 to match the working definition in the lab's own compatibility matrix, where a
  // reaction counts as working at roughly 20-30% yield.
  // The Low line sits at 5%: below roughly that share of the material a spot is at or under what
  // can be reliably seen on a plate. Under that line the share has stopped being the interesting
  // number and the question becomes whether the route is real, so the two bottom tiers split on
  // the plausibility of the chemistry rather than on how much of it there is.
  let tier: PredictionTier =
    score >= 0.3
      ? 'High'
      : score >= 0.12
        ? 'Medium'
        : score >= 0.05
          ? 'Low'
          : bottleneckScore >= TRACE_PLAUSIBILITY
            ? 'Trace'
            : 'Speculative';

  // A class-C rule is one we are not sure of, which is what Speculative actually means - so a
  // C-grade route drops all the way there rather than one step at a time.
  if (lowestClass === 'C') {
    if (tier === 'High') tier = 'Medium';
    else if (tier === 'Medium') tier = 'Low';
    else if (tier === 'Low' || tier === 'Trace') tier = 'Speculative';
  }

  return {
    score,
    likelihood: Math.round(likelihood * 1000) / 1000,
    persistence: Math.round(persistence * 1000) / 1000,
    bottleneckScore: Math.round(bottleneckScore * 1000) / 1000,
    thermoBoost: Math.round(thermoBoost * 1000) / 1000,
    pathFlux: Math.round(Math.max(0, pathFlux) * 1000) / 1000,
    tier,
  };
}

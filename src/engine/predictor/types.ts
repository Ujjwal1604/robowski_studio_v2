// Robowski Studio - General N-Component Mechanistic Reaction Prediction Types
import type { TlcVisibilityInfo } from './tlcVisibility';

export type MediumMode = 'acid' | 'base' | 'neutral' | 'auto';
export type EquivBasis = 'limiting' | 'total';
export type ConfidenceClass = 'A' | 'B' | 'C';
/**
 * How much of a species to expect, EXCEPT for the bottom two, which split on a different question.
 *
 * High / Medium / Low are shares of the limiting substrate. Below the 5% line, where a spot stops
 * being reliably visible on a plate, the useful question is no longer "how much" but "is this real
 * chemistry at all" - and those are very different answers to a chemist deciding what to look for:
 *   Trace        the chemistry is sound, there is just not much of it. Worth looking for.
 *   Speculative  the route itself is doubtful. Do not plan around it.
 * One word for both is what used to make a perfectly ordinary minor product read like nonsense.
 */
export type PredictionTier = 'High' | 'Medium' | 'Low' | 'Trace' | 'Speculative';

export interface PredictorSubstrateInput {
  id: string;
  code: string;
  name: string;
  iupac?: string;
  smiles: string;
  equivalents: number;
  concentrationMm?: number;
  roleHint?: string;
}

export interface WellConditionConfig {
  medium: MediumMode;
  additiveName: string;
  additiveEquiv: number;
  additivePka: number; // conjugate-acid pKa in DMSO (TsOH ~0.9, DBU ~13.9, TEA ~9.0)
  temperatureC: number; // e.g. 25, 80, 120
  waterPct: number; // effective vol % water (baseWaterPct + hydrateWaterPct)
  baseWaterPct?: number; // nominal solvent / added moisture vol % excluding hydrate water
  hydrateWaterPct?: number; // vol % water contributed by hydrate reagents/additives
  hydrateWaterMm?: number; // mM H2O released by hydrate reagents/additives
  hydrateWaterEquiv?: number; // total equivalents of H2O from hydrates relative to limiting substrate
  hydrateSources?: string[]; // human-readable descriptions of hydrate contributors
  additiveHydrateWaterMm?: number; // mM H2O from additives/catalysts excluded from organic substrates
  additiveHydrateWaterEquiv?: number; // equiv H2O from additives/catalysts
  additiveHydrateSources?: string[];
  solvent: string; // e.g. 'DMSO'
  equivBasis: EquivBasis;
  dilutionFactor?: number; // well total conc factor (default ~50 mM base)
  reactionTimeHours?: number | string;
  atmosphere?: string;
  agitation?: string;
}

export interface IonizableSite {
  id: string;
  substrateCode: string;
  label: string;
  kind: 'acid' | 'base'; // 'acid' = neutral HA -> A- ; 'base' = neutral B -> BH+
  pka: number; // DMSO scale
  atomIndices: number[];
  count: number;
  freeFraction: number; // active reactive fraction under current condition (for nucleophile: unprotonated B or deprotonated A-)
  protonatedFraction: number; // BH+ or HA
}

export interface ParsedSubstrate {
  id: string;
  code: string;
  name: string;
  rawSmiles: string;
  neutralSmiles: string; // active organic parent (counterions/water stripped, protonated nitrogens neutralized)
  equivalents: number;
  concentrationMm: number;
  saltDetected: string | null; // e.g. "HCl (1 eq)", "TFA (1 eq)", "Hydrate"
  saltAcidEquiv: number; // total proton equivalents introduced by salt form (equiv * counterion H+)
  hydrateWaterEquiv: number;
  sites: IonizableSite[];
  exactMass: number;
  formula: string;
  tlcVisibility?: TlcVisibilityInfo;
  valid: boolean;
  error?: string;
}

export interface AcidBaseSummary {
  effectiveMedium: 'free_acid' | 'buffered' | 'basic' | 'neutral';
  effectivePhDmso: number;
  totalAddedAcidEq: number; // from TsOH / acid additive + salt counterions
  totalAddedBaseEq: number; // from DBU / base additive
  freeAcidEq: number;
  freeBaseEq: number;
  acidBlend: number; // 0..1 share of acid-favored catalysis
  baseBlend: number; // 0..1 share of base-favored catalysis
  neutralBlend: number; // 0..1 share of neutral/buffered reactivity
  notes: string[];
}

export interface StepEvent {
  ruleId: string;
  stepLabel: string; // NA(N), NA(C), DH, MI(N), MI(C), SN, AR, AS, IS, EA, AO, DC, EL, OX, PC, Tautomer
  description: string;
  reactantSmiles: string[];
  stepWeight: number;
  bottleneckFactor: number;
  conditionFactor: number;
  tempFactor: number;
  stericFactor: number;
  ringFactor: number;
  electronicFactor: number;
  reversible: boolean;
  /**
   * [product]/[reactant] at equilibrium for this step, at the well's concentration; 0 when the
   * step does not come back. Worked out from the actual molecules when the step is built, the way
   * stepWeight is, because where a step settles depends on the carbonyl and the nucleophile and
   * not just on what kind of step it is.
   */
  equilibriumRatio?: number;
  releasedFragment?: string | null;
  releasedGas?: string | null;
  productSmiles?: string;
}

export type ChemicalAlertKind =
  | 'gas_evolution'
  | 'chelator_motif'
  | 'michael_acceptor'
  | 'salt_effect'
  | 'hydrate_water'
  | 'buffered_well'
  | 'unmodeled_reactive_group'
  | 'uv_invisible_product'
  | 'python_3d_strain'
  | 'tlc_history'
  | 'dmso_reactivity'
  | 'search_truncated'
  | 'blank_likely';

export interface ChemicalAlert {
  kind: ChemicalAlertKind;
  severity: 'info' | 'warn';
  message: string;
}

export interface LossIon {
  label: string; // e.g. [M+H-H2O]+
  mz: number;
  note: string;
}

export interface PredictedSpecies {
  key: string; // canonical SMILES (stereo stripped for v1)
  smiles: string;
  formula: string;
  exactMass: number;
  mhPlus: number;
  mNaPlus: number;
  mHMinus: number;
  clogP: number;
  tpsa: number;
  numRings: number;
  numAromaticRings: number;
  inventory: number[]; // equivalents consumed from each input substrate
  fragmentUses: number; // how many released small-fragment additions used
  score: number; // 0..1 ranking score = likelihood * (0.4 + 0.6 * persistence)
  likelihood: number; // 0..1 kinetic / path plausibility
  persistence: number; // 0..1 equilibrium share expected to persist (1 for irreversible sinks)
  reversibleEnd: boolean; // ends in a reversible equilibrium step
  tautomerKey: string; // shared across mobile-H / tautomer forms of one connectivity
  tautomerForms: number; // count of predicted forms sharing tautomerKey
  lossIons: LossIon[]; // expected ESI in-source loss ions
  bottleneckScore: number;
  thermoBonus: number;
  /** Share of the limiting substrate reaching this species after branch competition and run time. */
  pathFlux?: number;
  /**
   * How much of the limiting substrate ever passed THROUGH this species, as opposed to how much
   * of it is left at the end (`score`). For anything that just accumulates the two are the same;
   * for an intermediate that is consumed onward they are not, and without this an imine that all
   * of the material travelled through would leave no trace of having existed.
   */
  throughput?: number;
  /** Run length used for the kinetics, in hours. */
  runHours?: number;
  tier: PredictionTier;
  /**
   * Set only on a product that is below the visible line here but climbs above it under a drier
   * or hotter run. The whole point of the Trace tier is to say "this is real, just small" - this
   * says what would make it bigger.
   */
  conditionHints?: ConditionHint[];
  status: 'sink' | 'transient' | 'byproduct';
  isSubstrate: boolean;
  isSmallFragment: boolean;
  releasedFragmentName?: string;
  stepsCount: number;
  bestChain: StepEvent[];
  alternativeChains: StepEvent[][];
  mechanismSummary: string;
  tlcVisibility?: TlcVisibilityInfo;
  alerts: ChemicalAlert[];
}

export interface PredictionOptions {
  maxDepth?: number; // default 6
  maxExpansions?: number; // default 160
  maxSpecies?: number; // default 260
  minFrontierScore?: number; // default 0.04
  maxMw?: number; // default 750
  includeSpeculative?: boolean;
  includeTautomers?: boolean;
  /**
   * Re-run the well under a drier and a hotter condition, and mark any product that would climb
   * above the visible line there. Off by default: it costs two extra predictions, which is fine
   * for one well on screen and not fine inside a loop over a plate.
   */
  conditionHints?: boolean;
}

/** What a minor product would reach if one knob were turned, found by actually re-running it. */
export interface ConditionHint {
  /** Short label for the knob, e.g. "dry solvent" or "160 °C". */
  lever: string;
  /** One line a chemist can act on. */
  detail: string;
  /** The share this species reaches under that condition. */
  wouldBe: number;
}

export interface WellPredictionResult {
  wellLabel?: string;
  wellIndex?: number;
  plateIndex?: number;
  condition: WellConditionConfig;
  substrates: ParsedSubstrate[];
  acidBase: AcidBaseSummary;
  species: PredictedSpecies[]; // ranked descending by score (excluding raw substrates)
  releasedFragments: PredictedSpecies[];
  releasedGases: string[];
  alerts: ChemicalAlert[];
  stats: {
    highCount: number;
    mediumCount: number;
    lowCount: number;
    traceCount: number;
    speculativeCount: number;
    sinkCount: number;
    transientCount: number;
    expansionsRun: number;
    totalSpeciesExplored: number;
    truncated: boolean;
    truncationReason?: 'max_expansions' | 'max_species' | null;
    elapsedMs: number;
    pythonRefined?: boolean;
  };
}

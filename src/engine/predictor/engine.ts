// Robowski Studio - General N-Component Priority-Search Reaction Prediction Engine
import {
  ChemicalAlert,
  LossIon,
  PredictedSpecies,
  PredictionOptions,
  PredictorSubstrateInput,
  StepEvent,
  WellConditionConfig,
  WellPredictionResult,
} from './types';
import {
  extractFormulaFromInchi,
  parseSubstrateAndSalts,
  solveAcidBaseEquilibrium,
  stripStereoFromSmiles,
} from './saltAndSites';
import { REACTION_RULES, ReactionRuleDef } from './rules';
import { WATER_PCT_PER_MM } from '../conditions';
import {
  computeRingSizesFromMol,
  conditionGate,
  estimateElectronicFactor,
  estimateStericFactor,
  evaluateNewRingFactor,
  scoreChain,
  equilibriumRatio,
  temperatureGate,
  stepRateConstant,
  estimateEquilibriumRatio,
  nodeConversion,
  DEFAULT_HOURS,
} from './scoring';
import { stepIsAtomBalanced, countSubstruct } from './molQueries';
import { hasAntiBredtDoubleBond, hasImpossibleBridgedAromaticRing } from './rdkitGraph';
import { analyzeTlcVisibility } from './tlcVisibility';

/** Smallest predicted share of material still worth listing in the default view: ~1%. */
const VIEW_FLOOR = 0.01;

const PROTON_MASS = 1.00727647;
const NA_MASS = 22.989218;

// Extra tautomer rule so pre-formed or imine intermediates can access enamine reactivity
export const TAUTOMER_RULES: ReactionRuleDef[] = [
  {
    id: 'TAUT_imine_to_enamine',
    stepLabel: 'Tautomer',
    name: 'Imine–enamine tautomerization',
    description: 'Prototropic shift converts α-CH imine into nucleophilic enamine',
    smarts: '[CX4;H3,H2,H1:1][CX3:2]=[NX2;H1,H0:3]>>[C:1]=[C:2][NH1:3]',
    intramolecular: false,
    numReactants: 1,
    acidFactor: 0.9,
    baseFactor: 0.9,
    neutralFactor: 0.85,
    t50: 20,
    width: 15,
    prior: 0.92,
    reversible: true,
    kClass: 'neutral',
    thermoBonus: 0.0,
    confidenceClass: 'A',
  },
  {
    id: 'TAUT_beta_gamma_enone',
    stepLabel: 'Tautomer',
    name: 'β,γ- to α,β-Enone isomerization',
    description: 'Base/acid-mediated dienolization conjugates an unconjugated β,γ-enone into a Michael-active α,β-enone',
    smarts: '[CX3:1]=[CX3:2]-[CX4;H2,H1:3]-[CX3:4]=[OX1:5]>>[C:1]-[C:2]=[C:3]-[C:4]=[O:5]',
    intramolecular: false,
    numReactants: 1,
    acidFactor: 0.85,
    baseFactor: 0.95,
    neutralFactor: 0.55,
    t50: 25,
    width: 18,
    prior: 0.85,
    reversible: true,
    kClass: 'favorable',
    thermoBonus: 0.02,
    confidenceClass: 'A',
  },
];

interface CompiledRuleEntry {
  rxn: any;
  templates: any[]; // 1 or 2 RDKit QMols for fast ApplicabilityIndex
}

let compiledRuleCache: WeakMap<object, Map<string, CompiledRuleEntry | null>> = new WeakMap();
let chelatorQueriesCache: WeakMap<object, Array<{ label: string; qmol: any }>> = new WeakMap();
let michaelQueryCache: WeakMap<object, any> = new WeakMap();
let unmodeledQueriesCache: WeakMap<object, Array<{ label: string; qmol: any }>> = new WeakMap();

function splitTopLevelDot(s: string): string[] {
  const out: string[] = [];
  let d = 0;
  let sq = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '[') sq++;
    else if (c === ']') sq--;
    else if (sq === 0) {
      if (c === '(') d++;
      else if (c === ')') d--;
      else if (c === '.' && d === 0) {
        out.push(s.slice(start, i));
        start = i + 1;
      }
    }
  }
  out.push(s.slice(start));
  return out;
}

function getCompiledRule(rdkit: any, rule: ReactionRuleDef): CompiledRuleEntry | null {
  let map = compiledRuleCache.get(rdkit);
  if (!map) {
    map = new Map();
    compiledRuleCache.set(rdkit, map);
  }
  if (map.has(rule.id)) return map.get(rule.id) || null;
  try {
    const rxn = rdkit.get_rxn(rule.smarts);
    if (!rxn) {
      map.set(rule.id, null);
      return null;
    }
    let lhs = rule.smarts.split('>>')[0];
    if (rule.intramolecular && lhs.startsWith('(') && lhs.endsWith(')')) {
      lhs = lhs.slice(1, -1);
    }
    const parts = splitTopLevelDot(lhs);
    const templates: any[] = [];
    for (const p of parts) {
      const clean = p.replace(/:\d+(?=\])/g, '');
      const q = rdkit.get_qmol(clean);
      if (q) templates.push(q);
    }
    const entry = { rxn, templates };
    map.set(rule.id, entry);
    return entry;
  } catch {
    map.set(rule.id, null);
    return null;
  }
}

function getChelatorQueries(rdkit: any): Array<{ label: string; qmol: any }> {
  let cached = chelatorQueriesCache.get(rdkit);
  if (cached) return cached;
  const defs: Array<[string, string]> = [
    ['N,N-bidentate azine-imine', '[nX2;r6]:[c;r6]-[CX3]=[NX2]'],
    ['N,N-bidentate azine-amine/guanidine', '[nX2;r6]:[c;r6]-[CX4]-[NX3]'],
    ['2,2′-Bipyridyl / phenanthroline motif', '[nX2;r6]:[c;r6]-[c;r6]:[nX2;r6]'],
    ['1,3-Dicarbonyl chelator', '[OX1]=[CX3]-[CX4,CX3]-[CX3]=[OX1]'],
    ['Salicylaldimine (N,O) motif', '[OX2H1][c]:[c]-[CX3]=[NX2]'],
  ];
  cached = [];
  for (const [label, sma] of defs) {
    try {
      const q = rdkit.get_qmol(sma);
      if (q) cached.push({ label, qmol: q });
    } catch {}
  }
  chelatorQueriesCache.set(rdkit, cached);
  return cached;
}

function getMichaelQuery(rdkit: any): any | null {
  if (michaelQueryCache.has(rdkit)) return michaelQueryCache.get(rdkit);
  try {
    const q = rdkit.get_qmol(
      '[CX3;!$([CX3]([NX3,OX2,SX2]))]=[CX3;$(C([CX3H1]=O)),$(C([CX3](=O)[#6])),$(C([CX3](=O)[OX2H0][#6])),$(C([CX3](=O)[NX3][CX3]=O)),$(C(C#N)),$(C([NX3+](=O)[O-])),$(C(S(=O)=O))]'
    );
    michaelQueryCache.set(rdkit, q || null);
    return q || null;
  } catch {
    michaelQueryCache.set(rdkit, null);
    return null;
  }
}

function getUnmodeledReactiveQueries(rdkit: any): Array<{ label: string; qmol: any }> {
  let cached = unmodeledQueriesCache.get(rdkit);
  if (cached) return cached;
  const defs: Array<[string, string]> = [
    ['carbodiimide (N=C=N)', '[NX2]=[CX2]=[NX2]'],
    ['ketene (C=C=O)', '[CX3]=[CX2]=[OX1]'],
    ['aziridine (3-membered N-ring)', '[CX4]1[NX3][CX4]1'],
    ['diazonium salt ([N+]#N)', '[#6][NX2+]#[NX1]'],
    // Not "(requires Pd/Cu catalyst)" any more: Petasis borono-Mannich is modeled and needs no
    // metal. Whether it can run is a question about the well, which the two messages below answer.
    ['boronic acid/ester', '[#6][BX3]([OX2])[OX2]'],
    ['phosphorochloridate / P–Cl reagent', '[PX4,PX3]Cl'],
    ['organic peroxide (O–O)', '[OX2][OX2]'],
  ];
  cached = [];
  for (const [label, sma] of defs) {
    try {
      const q = rdkit.get_qmol(sma);
      if (q) cached.push({ label, qmol: q });
    } catch {}
  }
  unmodeledQueriesCache.set(rdkit, cached);
  return cached;
}

/** Atom-index sets for every match of a query in a molecule. */
function substructAtomSets(mol: any, qmol: any): number[][] {
  try {
    const matches: Array<{ atoms?: number[] }> = JSON.parse(mol.get_substruct_matches(qmol) || '[]');
    return matches.filter((m) => m.atoms && m.atoms.length).map((m) => m.atoms!);
  } catch {
    return [];
  }
}

/**
 * Reactive groups on a substrate that end the run untouched, and why.
 *
 * "Is this group modeled" is a question about the rule set and "will anything here use it" is a
 * question about the well, and they have different answers and different fixes. Keeping one
 * hand-written list of "unmodeled" groups answered neither: the Petasis rule was added and boronic
 * acids went on being reported as not modeled by any rule, which was simply false.
 *
 *   no_rule     - no active rule's reactant template covers the group at all. Add a rule.
 *   no_partner  - a rule covers it, but no step in this well's network actually consumed it.
 *                 Nothing to fix in the code; the well lacks the partner that rule needs.
 *
 * Coverage needs at least half the group's atoms, so a rule brushing one shared atom - the ring
 * carbon a boronic acid hangs off, say - does not count as handling the group.
 */
interface UnmodeledGroupFinding {
  label: string;
  reason: 'no_rule' | 'no_partner';
}

function detectUnmodeledSubstrateGroups(
  rdkit: any,
  smi: string,
  activeRuleStates: Array<{ rule: ReactionRuleDef; entry: CompiledRuleEntry }>,
  firedRuleIds: Set<string>
): UnmodeledGroupFinding[] {
  const hits: UnmodeledGroupFinding[] = [];
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smi);
    if (!mol || !mol.is_valid()) return hits;

    const groups = getUnmodeledReactiveQueries(rdkit)
      .map(({ label, qmol }) => ({ label, occurrences: substructAtomSets(mol, qmol) }))
      .filter((g) => g.occurrences.length > 0);
    if (groups.length === 0) return hits;

    const anyRuleAtoms: Set<number>[] = [];
    const firedRuleAtoms: Set<number>[] = [];
    for (const { rule, entry } of activeRuleStates) {
      for (const q of entry.templates) {
        for (const atoms of substructAtomSets(mol, q)) {
          const s = new Set(atoms);
          anyRuleAtoms.push(s);
          if (firedRuleIds.has(rule.id)) firedRuleAtoms.push(s);
        }
      }
    }

    const coveredBy = (occurrences: number[][], sets: Set<number>[]): boolean =>
      occurrences.some((occ) => {
        const need = Math.ceil(occ.length / 2);
        return sets.some((rs) => occ.filter((a) => rs.has(a)).length >= need);
      });

    for (const { label, occurrences } of groups) {
      if (coveredBy(occurrences, firedRuleAtoms)) continue; // something here actually used it
      hits.push({ label, reason: coveredBy(occurrences, anyRuleAtoms) ? 'no_partner' : 'no_rule' });
    }
  } catch {
  } finally {
    try {
      mol?.delete?.();
    } catch {}
  }
  return hits;
}

interface MolMeta {
  smiles: string;
  formula: string;
  exactMass: number;
  amw: number;
  clogP: number;
  tpsa: number;
  numRings: number;
  numAromaticRings: number;
  numHeavyAtoms: number;
  ringSizes: number[];
  tautomerKey: string;
}

interface InternalSpecies {
  key: string;
  meta: MolMeta;
  inventory: number[];
  fragmentUses: number;
  isSubstrate: boolean;
  isSmallFragment: boolean;
  releasedFragmentName?: string;
  chain: StepEvent[];
  altChains: StepEvent[][];
  priorityScore: number; // greedy frontier priority before final sink/transient adjustment
  cumulativeThermo: number;
  expanded: boolean;
  uniExpanded: boolean;
  createdSeq: number;
  expandedAtSeq: number;
  tautomerHops: number;
  alerts: ChemicalAlert[];
  tplMatchMap: Map<string, boolean[]>; // rule.id -> [matchesTpl0, matchesTpl1?]
}

function computeSpeciesTemplateMatches(
  rdkit: any,
  smi: string,
  activeRuleStates: Array<{ rule: ReactionRuleDef; entry: CompiledRuleEntry }>
): Map<string, boolean[]> {
  const result = new Map<string, boolean[]>();
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smi);
    if (!mol || !mol.is_valid()) return result;
    for (const { rule, entry } of activeRuleStates) {
      const flags = entry.templates.map((q) => {
        try {
          const m = mol.get_substruct_match(q);
          return Boolean(m && m !== '{}');
        } catch {
          return true;
        }
      });
      result.set(rule.id, flags);
    }
  } catch {
  } finally {
    try {
      mol?.delete?.();
    } catch {}
  }
  return result;
}

/**
 * InChI without its stereo layers (/b, /t, /m, /s): mobile-H groups are folded together, so tautomers
 * of one connectivity share the same key.
 */
function tautomerKeyFromInchi(inchi: string): string {
  if (!inchi) return '';
  const layers = inchi.split('/');
  return layers.filter((l, i) => i === 0 || !/^[btms]/i.test(l)).join('/');
}

function inspectMol(rdkit: any, smi: string, cache: Map<string, MolMeta | null>): MolMeta | null {
  if (cache.has(smi)) return cache.get(smi) || null;
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smi);
    if (!mol || !mol.is_valid()) {
      cache.set(smi, null);
      return null;
    }
    const rawCan = mol.get_smiles();
    mol.delete();
    mol = null;

    const cleanSmi = stripStereoFromSmiles(rdkit, rawCan);
    if (cache.has(cleanSmi)) {
      const hit = cache.get(cleanSmi) || null;
      cache.set(smi, hit);
      return hit;
    }

    mol = rdkit.get_mol(cleanSmi);
    if (!mol || !mol.is_valid()) {
      cache.set(smi, null);
      return null;
    }
    const desc = JSON.parse(mol.get_descriptors());
    const inchi = mol.get_inchi();
    const formula = extractFormulaFromInchi(inchi);
    const ringSizes = computeRingSizesFromMol(mol);
    const meta: MolMeta = {
      smiles: cleanSmi,
      formula,
      exactMass: Number(desc.exactmw) || 0,
      amw: Number(desc.amw) || 0,
      clogP: Number(desc.CrippenClogP) || 0,
      tpsa: Number(desc.tpsa) || 0,
      numRings: Number(desc.NumRings) || 0,
      numAromaticRings: Number(desc.NumAromaticRings) || 0,
      numHeavyAtoms: Number(desc.NumHeavyAtoms) || 0,
      ringSizes,
      tautomerKey: tautomerKeyFromInchi(inchi),
    };
    cache.set(smi, meta);
    cache.set(cleanSmi, meta);
    return meta;
  } catch {
    cache.set(smi, null);
    return null;
  } finally {
    try {
      mol?.delete?.();
    } catch {}
  }
}

function detectMolAlerts(rdkit: any, smi: string): ChemicalAlert[] {
  const alerts: ChemicalAlert[] = [];
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smi);
    if (!mol || !mol.is_valid()) return alerts;
    for (const { label, qmol } of getChelatorQueries(rdkit)) {
      try {
        const m = mol.get_substruct_match(qmol);
        if (m && m !== '{}') {
          alerts.push({
            kind: 'chelator_motif',
            severity: 'info',
            message: `Chelator motif: ${label}`,
          });
          break;
        }
      } catch {}
    }
    const mq = getMichaelQuery(rdkit);
    if (mq) {
      try {
        const m = mol.get_substruct_match(mq);
        if (m && m !== '{}') {
          alerts.push({
            kind: 'michael_acceptor',
            severity: 'info',
            message: 'Contains electrophilic Michael acceptor',
          });
        }
      } catch {}
    }
  } catch {
  } finally {
    try {
      mol?.delete?.();
    } catch {}
  }
  return alerts;
}

function runRxnSingle(
  rdkit: any,
  rxn: any,
  reactantSmiles: string[],
  maxProducts = 16
): string[][] {
  const mols: any[] = [];
  let ml: any = null;
  let out: any = null;
  const results: string[][] = [];
  try {
    ml = new rdkit.MolList();
    for (const smi of reactantSmiles) {
      const m = rdkit.get_mol(smi);
      if (!m || !m.is_valid()) {
        m?.delete?.();
        return results;
      }
      mols.push(m);
      ml.append(m);
    }
    out = rxn.run_reactants(ml, maxProducts);
    if (!out) return results;
    const nSets = Math.min(maxProducts, out.size());
    for (let i = 0; i < nSets; i++) {
      const plist = out.get(i);
      if (!plist) continue;
      const pCount = plist.size();
      const setSmis: string[] = [];
      let ok = true;
      for (let j = 0; j < pCount; j++) {
        const p = plist.next();
        if (!p) {
          ok = false;
          continue;
        }
        try {
          const smi = p.get_smiles();
          if (smi) setSmis.push(smi);
          else ok = false;
        } catch {
          ok = false;
        } finally {
          try {
            p.delete();
          } catch {}
        }
      }
      try {
        plist.delete?.();
      } catch {}
      if (ok && setSmis.length > 0) results.push(setSmis);
    }
  } catch {
    return results;
  } finally {
    try {
      out?.delete?.();
    } catch {}
    try {
      ml?.delete?.();
    } catch {}
    for (const m of mols) {
      try {
        m.delete();
      } catch {}
    }
  }
  return results;
}

// Step families where a leaving group (halide, isobutene, CO2, tosylate ...) may shed without being mapped.
const LEAVING_GROUP_STEPS = new Set([
  'SN(N)',
  'SN(S)',
  'SN(O)',
  'SN(C)',
  'AR',
  'AS(N)',
  'AS(O)',
  'AS(S)',
  'EL',
  'DC',
  'OX',
  'RD', // hydride reagent leaves as borane/borate
  'PC',
  'AO',
  'EA',
]);

const H2O_MASS = 18.010565;
const C4H8_MASS = 56.0626;
const BOC_MASS = 100.052429; // C5H8O2 lost as [M+H-Boc]+ from a Boc carbamate

/** Fragments that commonly appear instead of (or next to) the molecular ion in ESI-LCMS. */
function inSourceLossIons(rdkit: any, smiles: string, exactMass: number): LossIon[] {
  const out: LossIon[] = [];
  const mh = exactMass + PROTON_MASS;
  const hasCarbinolamine = countSubstruct(rdkit, smiles, '[CX4]([OX2H])[NX3]') > 0;
  const hasAlcohol = countSubstruct(rdkit, smiles, '[CX4][OX2H]') > 0;
  if (hasAlcohol) {
    out.push({
      label: '[M+H-H2O]+',
      mz: Math.round((mh - H2O_MASS) * 10000) / 10000,
      note: hasCarbinolamine
        ? 'Carbinolamines dehydrate in the source and show up at the imine mass'
        : 'Aliphatic alcohols often lose water in the source',
    });
  }
  // Require carbonyl attached to carbon ([#6]) so N-Boc carbamates do not trigger tert-butyl ester alerts
  if (countSubstruct(rdkit, smiles, '[CX4;H0]([CH3])([CH3])([CH3])[OX2]C(=O)[#6]') > 0) {
    out.push({
      label: '[M+H-C4H8]+',
      mz: Math.round((mh - C4H8_MASS) * 10000) / 10000,
      note: 'tert-Butyl ester loses isobutene in the source (shows the free acid mass)',
    });
  }
  if (countSubstruct(rdkit, smiles, '[CX4;H0]([CH3])([CH3])([CH3])[OX2]C(=O)[NX3]') > 0) {
    out.push({
      label: '[M+H-Boc]+',
      mz: Math.round((mh - BOC_MASS) * 10000) / 10000,
      note: 'Boc carbamate loses Boc in the source (shows the free amine mass)',
    });
  }
  return out;
}

function classifyFragmentName(smi: string): string {
  const map: Record<string, string> = {
    N: 'NH₃',
    CO: 'MeOH',
    CCO: 'EtOH',
    'CC(C)O': 'i-PrOH',
    'CC(C)(C)O': 't-BuOH',
    O: 'H₂O',
    CS: 'MeSH',
    CCS: 'EtSH',
  };
  return map[smi] || smi;
}

const ACID_CATALYZED_AMINE_ADDITION_RULES = new Set([
  'NA_N_carbonyl',
  'NA_N_carbonyl_hydrazine',
  'NA_N_carbonyl_intra',
  'NA_N_imine_intra',
  'PC_paal_knorr',
]);

function estimateSubstrateFreeFraction(
  rule: ReactionRuleDef,
  substrateSites: Array<{ kind: string; label: string; freeFraction: number }>,
  effectiveMedium?: string,
  isFormaldehydeElectrophile = false
): number {
  if (!rule.reactiveSiteKind || rule.reactiveSiteKind === 'none' || rule.reactiveSiteKind === 'electrophile') {
    return 1.0;
  }
  if (rule.reactiveSiteKind === 'amine_nuc') {
    const baseSites = substrateSites.filter((s) => s.kind === 'base');
    if (baseSites.length === 0) return 1.0;
    // Use the highest free fraction among nucleophilic nitrogen bases (not pure pyridine if amine is also present)
    const nucBases = baseSites.filter((s) => !/Pyridine/i.test(s.label));
    const list = nucBases.length > 0 ? nucBases : baseSites;
    const maxFree = Math.max(...list.map((s) => s.freeFraction));
    // Carbonyl/imine condensations benefit from general-acid carbonyl activation (bell-shaped pH profile:
    // fast in buffered/mildly acidic media even when most amine is protonated, slower only in strong excess acid).
    if (ACID_CATALYZED_AMINE_ADDITION_RULES.has(rule.id)) {
      // Formaldehyde + amine·HCl rapidly equilibrates to carbinolamine / Eschenmoser iminium even in excess acid
      if (isFormaldehydeElectrophile && rule.id === 'NA_N_carbonyl') {
        const floor = effectiveMedium === 'free_acid' ? 0.72 : 0.78;
        const exp = effectiveMedium === 'free_acid' ? 0.14 : 0.1;
        return Math.max(floor, Math.min(1.0, Math.pow(Math.max(1e-6, maxFree), exp)));
      }
      const floor = effectiveMedium === 'free_acid' ? 0.34 : 0.56;
      const exp = effectiveMedium === 'free_acid' ? 0.22 : 0.14;
      return Math.max(floor, Math.min(1.0, Math.pow(Math.max(1e-6, maxFree), exp)));
    }
    // Even small free equilibrium fraction (e.g. 0.05) drives heated reactions slowly
    return Math.max(0.12, Math.min(1.0, Math.pow(maxFree, 0.4)));
  }
  if (rule.reactiveSiteKind === 'carbon_acid') {
    // Carbon acids work either neutrally (enolic) or via catalytic anion fraction
    const acidSites = substrateSites.filter((s) => s.kind === 'acid');
    if (acidSites.length === 0) return 1.0;
    const maxAnion = Math.max(...acidSites.map((s) => s.freeFraction));
    // Catalytic deprotonation (0.008 for diethyl malonate in DBU) is plenty for catalysis
    return Math.max(0.75, Math.min(1.05, 0.75 + 0.3 * Math.pow(maxAnion, 0.25)));
  }
  return 1.0;
}

function hasLowestClass(chain: StepEvent[], allRulesById: Map<string, ReactionRuleDef>): 'A' | 'B' | 'C' {
  let cls: 'A' | 'B' | 'C' = 'A';
  for (const st of chain) {
    const r = allRulesById.get(st.ruleId);
    if (!r) continue;
    if (r.confidenceClass === 'C') return 'C';
    if (r.confidenceClass === 'B') cls = 'B';
  }
  return cls;
}

/**
 * Predicts reaction network and ranked products for ANY 1..N substrates under the specified condition.
 */
export function predictWellReactions(
  rdkit: any,
  substrateInputs: PredictorSubstrateInput[],
  condition: WellConditionConfig,
  options: PredictionOptions = {}
): WellPredictionResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const maxDepth = options.maxDepth ?? 5;
  const maxExpansions = options.maxExpansions ?? 85;
  const maxSpecies = options.maxSpecies ?? 150;
  const minFrontierScore = options.minFrontierScore ?? 0.022;
  const maxMw = options.maxMw ?? 750;
  const includeTautomers = options.includeTautomers ?? true;

  // 1. Parse salts & ionizable sites
  const parsedSubs = substrateInputs.map((s) => parseSubstrateAndSalts(rdkit, s));
  const activeSubs = parsedSubs.filter((s) => s.valid && s.equivalents > 0);

  // Add any hydrate water (organic substrates + catalytic additives) into effective waterPct without double counting
  const baseWaterPct =
    condition.baseWaterPct != null && Number.isFinite(Number(condition.baseWaterPct))
      ? Math.max(0, Number(condition.baseWaterPct))
      : Math.max(0, Number(condition.waterPct) || 0);

  let subHydrateMm = 0;
  let subHydrateEquiv = 0;
  const subHydrateSources: string[] = [];
  for (const sub of activeSubs) {
    if (sub.hydrateWaterEquiv <= 0) continue;
    const perMol = sub.equivalents > 0 ? sub.hydrateWaterEquiv / sub.equivalents : 0;
    subHydrateMm += perMol * sub.concentrationMm;
    subHydrateEquiv += sub.hydrateWaterEquiv;
    subHydrateSources.push(
      `${sub.code} (${Math.round(perMol * 100) / 100} H₂O, ${Math.round(sub.concentrationMm * 10) / 10} mM)`
    );
  }

  const addHydrateMm = Math.max(0, Number(condition.additiveHydrateWaterMm) || 0);
  const addHydrateEquiv = Math.max(0, Number(condition.additiveHydrateWaterEquiv) || 0);
  const addHydrateSources = Array.isArray(condition.additiveHydrateSources)
    ? condition.additiveHydrateSources
    : [];

  const totalHydrateMm = Math.round((subHydrateMm + addHydrateMm) * 100) / 100;
  const totalHydrateEquiv = Math.round((subHydrateEquiv + addHydrateEquiv) * 1000) / 1000;
  const hydrateWaterPct = Math.round(totalHydrateMm * WATER_PCT_PER_MM * 1000) / 1000;
  const effectiveWaterPct = Math.round((baseWaterPct + hydrateWaterPct) * 1000) / 1000;
  const combinedHydrateSources = [...subHydrateSources, ...addHydrateSources];

  const effectiveCondition: WellConditionConfig = {
    ...condition,
    baseWaterPct,
    hydrateWaterPct,
    hydrateWaterMm: totalHydrateMm,
    hydrateWaterEquiv: totalHydrateEquiv,
    hydrateSources: combinedHydrateSources,
    waterPct: effectiveWaterPct,
  };

  // 2. Solve exact DMSO proton balance
  const acidBase = solveAcidBaseEquilibrium(activeSubs, effectiveCondition);

  // The limiting concentration and the water content are needed as soon as steps are built, since
  // each step's equilibrium position is worked out then, the way its rate is.
  const limitingConcMm = Math.max(
    1,
    Math.min(...activeSubs.map((s) => (Number(s.concentrationMm) > 0 ? Number(s.concentrationMm) : 50)), 200)
  );
  const scoreCtxForSteps = {
    concMm: limitingConcMm,
    waterPct: effectiveCondition.waterPct,
  };


  const allRules = includeTautomers ? [...REACTION_RULES, ...TAUTOMER_RULES] : [...REACTION_RULES];
  const rulesById = new Map(allRules.map((r) => [r.id, r]));

  // Pre-filter active rules by condition & temperature gates BEFORE building species applicability index.
  // Order unimolecular rules first and descending by intrinsic rate (prior * cGate * tGate) so fast
  // dehydrations, oxidations, and cyclizations always run before speculative low-prior side-reactions.
  const activeRuleStates = allRules
    .map((rule) => {
      const cGate = conditionGate(rule, acidBase, effectiveCondition);
      const tGate = temperatureGate(rule, effectiveCondition.temperatureC);
      const entry = cGate * tGate >= 0.02 ? getCompiledRule(rdkit, rule) : null;
      return entry ? { rule, cGate, tGate, entry } : null;
    })
    .filter((x): x is { rule: ReactionRuleDef; cGate: number; tGate: number; entry: CompiledRuleEntry } => x !== null)
    .sort((a, b) => {
      if (a.rule.numReactants !== b.rule.numReactants) return a.rule.numReactants - b.rule.numReactants;
      return b.rule.prior * b.cGate * b.tGate - a.rule.prior * a.cGate * a.tGate;
    });

  const molCache = new Map<string, MolMeta | null>();
  const tplMatchMemo = new Map<string, Map<string, boolean[]>>();
  const getTplMatch = (smi: string) => {
    let hit = tplMatchMemo.get(smi);
    if (!hit) {
      hit = computeSpeciesTemplateMatches(rdkit, smi, activeRuleStates);
      tplMatchMemo.set(smi, hit);
    }
    return hit;
  };

  // Maximum stoichiometric copy limits per substrate
  // Single-substrate reactions (e.g. disulfide formation) allow 2 copies; otherwise floor(eq + 0.25)
  const maxCopies = activeSubs.map((s) => {
    if (activeSubs.length === 1) return Math.max(2, Math.round(s.equivalents));
    return Math.min(3, Math.max(1, Math.floor(s.equivalents + 0.25)));
  });

  // Deduplicate identical neutral starting substrates into inventory slots
  const speciesMap = new Map<string, InternalSpecies>();
  const siteInfoBySmiles = new Map<string, Array<{ kind: string; label: string; freeFraction: number }>>();

  let speciesSeq = 0;

  /**
   * Every step that made it into the network, with the species it consumes. This is the full
   * reaction graph, not just the winning path per species, which is what branching ratios need:
   * the question "what share of this intermediate goes my way" can only be answered by knowing
   * every channel draining it, including ones that lost.
   */
  const networkEdges: Array<{ step: StepEvent; parentKeys: string[] }> = [];

  /**
   * How much of each substrate there is, in units of the limiting substrate.
   *
   * The flux solver below used to start every substrate at 1, so a reagent at 2 eq pulled on its
   * partner exactly as hard as one at 1 eq and the predicted split did not move at all when the
   * equivalents were changed - the one knob a chemist turns first. Capped, because a reagent used
   * as a co-solvent should not be able to drive a channel arbitrarily hard.
   */
  const substrateAmountBySmiles = new Map<string, number>();
  const subEquivs = activeSubs.map((s) => (Number(s.equivalents) > 0 ? Number(s.equivalents) : 1));
  const minEquiv = Math.min(...subEquivs);

  activeSubs.forEach((sub, idx) => {
    const meta = inspectMol(rdkit, sub.neutralSmiles, molCache);
    if (!meta) return;
    substrateAmountBySmiles.set(
      meta.smiles,
      (substrateAmountBySmiles.get(meta.smiles) ?? 0) +
        Math.min(20, subEquivs[idx] / (minEquiv > 0 ? minEquiv : 1))
    );
    siteInfoBySmiles.set(
      meta.smiles,
      sub.sites.map((st) => ({ kind: st.kind, label: st.label, freeFraction: st.freeFraction }))
    );

    const existing = speciesMap.get(meta.smiles);
    if (existing) {
      existing.inventory[idx] = (existing.inventory[idx] || 0) + 1;
      maxCopies[idx] = Math.max(maxCopies[idx], existing.inventory[idx] + 1);
    } else {
      const inv = new Array(activeSubs.length).fill(0);
      inv[idx] = 1;
      speciesMap.set(meta.smiles, {
        key: meta.smiles,
        meta,
        inventory: inv,
        fragmentUses: 0,
        isSubstrate: true,
        isSmallFragment: false,
        chain: [],
        altChains: [],
        priorityScore: 1.0,
        cumulativeThermo: 0,
        expanded: false,
        uniExpanded: false,
        createdSeq: ++speciesSeq,
        expandedAtSeq: 0,
        tautomerHops: 0,
        alerts: [],
        tplMatchMap: getTplMatch(meta.smiles),
      });
    }
  });

  const releasedGases = new Set<string>();
  const releasedFragmentKeys = new Set<string>();

  const applyRuleToPairs = (
    rule: ReactionRuleDef,
    cGate: number,
    tGate: number,
    rxn: any,
    partnerLists: InternalSpecies[][],
    speciesCap: number
  ) => {
    for (const pair of partnerLists) {
      if (speciesMap.size >= speciesCap) break;

      // Re-check combined inventory for unimolecular vs bimolecular
      const combinedInv = new Array(activeSubs.length).fill(0);
      let overLimit = false;
      for (let k = 0; k < activeSubs.length; k++) {
        combinedInv[k] = pair.reduce((acc, p) => acc + p.inventory[k], 0);
        if (combinedInv[k] > maxCopies[k]) {
          overLimit = true;
          break;
        }
      }
      if (overLimit) continue;

      const combinedFragUses = pair.reduce(
        (acc, p) => acc + p.fragmentUses + (p.isSmallFragment ? 1 : 0),
        0
      );
      if (combinedFragUses > 1) continue;

      // Avoid repeating the exact same rule consecutively on tautomer / reversible steps
      const lastStep = pair[0].chain[pair[0].chain.length - 1];
      if (rule.stepLabel === 'Tautomer' && lastStep?.stepLabel === 'Tautomer') continue;

      const reactantSmis = pair.map((p) => p.meta.smiles);
      const prodSets = runRxnSingle(rdkit, rxn, reactantSmis, 10);
      if (prodSets.length === 0) continue;

      const stericFactor = estimateStericFactor(rule, reactantSmis, rdkit);
      const elecFactor = estimateElectronicFactor(rule, reactantSmis, rdkit);

      // Substrate free-fraction factor (when an original substrate is participating directly)
      let fFree = 1.0;
      const isFormaldehydeElec = reactantSmis[0] === 'C=O';
      for (const p of pair) {
        const sites = siteInfoBySmiles.get(p.meta.smiles);
        if (sites && sites.length > 0) {
          fFree = Math.min(
            fFree,
            estimateSubstrateFreeFraction(rule, sites, acidBase.effectiveMedium, isFormaldehydeElec)
          );
        }
      }

      const parentRings = pair.map((p) => p.meta.ringSizes);

      for (const prodSmis of prodSets) {
        // Product 0 is primary product; Product 1 (if present & releasesReactiveFragment) is released small fragment
        const mainRaw = prodSmis[0];
        const mainMeta = inspectMol(rdkit, mainRaw, molCache);
        if (!mainMeta) continue;
        if (mainMeta.amw > maxMw || mainMeta.numHeavyAtoms < 2) continue;

        // Atom bookkeeping: prevent SMARTS rules from silently creating or deleting heavy atoms
        {
          const prodFormulas = [mainMeta.formula];
          for (const extra of prodSmis.slice(1)) {
            const em = inspectMol(rdkit, extra, molCache);
            if (em) prodFormulas.push(em.formula);
          }
          if (
            !stepIsAtomBalanced(
              pair.map((p) => p.meta.formula),
              prodFormulas,
              LEAVING_GROUP_STEPS.has(rule.stepLabel),
              rule.allowedSolventGain
            )
          ) {
            continue;
          }
        }

        // Skip no-op where product equals one of its parents
        if (pair.some((p) => p.key === mainMeta.smiles)) continue;

        // Intramolecular cyclizations must form at least one new ring
        if (rule.intramolecular && mainMeta.numRings <= pair[0].meta.numRings) continue;

        // Guard against physically impossible anti-Bredt bridgehead double bonds, meta/para-bridged aromatic cages, and unintentional dearomatization
        if (mainMeta.numRings >= 2 && hasAntiBredtDoubleBond(rdkit, mainMeta.smiles)) continue;
        if (
          mainMeta.numRings >= 2 &&
          mainMeta.numAromaticRings >= 1 &&
          hasImpossibleBridgedAromaticRing(rdkit, mainMeta.smiles)
        ) {
          continue;
        }
        const parentAromSum = pair.reduce((acc, p) => acc + p.meta.numAromaticRings, 0);
        if (
          !LEAVING_GROUP_STEPS.has(rule.stepLabel) &&
          mainMeta.numAromaticRings < parentAromSum &&
          rule.stepLabel !== 'Tautomer'
        ) {
          continue;
        }

        // Ring-size / strain / effective-molarity check
        const ringEval = evaluateNewRingFactor(parentRings, mainMeta.ringSizes);
        if (ringEval.reject) continue;

        const baseWeight = rule.prior * cGate * tGate * stericFactor * elecFactor * fFree;
        const stepWeight = Math.max(0.01, Math.min(1.12, baseWeight * Math.min(1.28, ringEval.factor)));

        const releasedFragRaw = rule.releasesReactiveFragment && prodSmis[1] ? prodSmis[1] : null;
        let releasedFragMeta: MolMeta | null = null;
        if (releasedFragRaw) {
          releasedFragMeta = inspectMol(rdkit, releasedFragRaw, molCache);
        }

        if (rule.releasesGas) {
          releasedGases.add(rule.releasesGas);
        }

        const stepEvt: StepEvent = {
          ruleId: rule.id,
          stepLabel: rule.stepLabel,
          description: rule.name,
          reactantSmiles: reactantSmis,
          stepWeight: Math.round(stepWeight * 1000) / 1000,
          bottleneckFactor: Math.round(baseWeight * 1000) / 1000,
          conditionFactor: Math.round(cGate * 1000) / 1000,
          tempFactor: Math.round(tGate * 1000) / 1000,
          stericFactor: Math.round(stericFactor * 1000) / 1000,
          ringFactor: Math.round(ringEval.factor * 1000) / 1000,
          electronicFactor: Math.round(elecFactor * 1000) / 1000,
          reversible: rule.reversible,
          equilibriumRatio: estimateEquilibriumRatio(
            rule,
            reactantSmis,
            mainMeta.smiles,
            scoreCtxForSteps,
            rdkit
          ),
          releasedFragment: releasedFragMeta ? classifyFragmentName(releasedFragMeta.smiles) : null,
          releasedGas: rule.releasesGas || null,
          productSmiles: mainMeta.smiles,
        };

        // Merge both parents' upstream StepEvents (preserving order, deduplicating shared ancestors)
        const seenSteps = new Set<StepEvent>();
        const mergedParentChain: StepEvent[] = [];
        for (const p of pair) {
          for (const st of p.chain) {
            if (!seenSteps.has(st)) {
              seenSteps.add(st);
              mergedParentChain.push(st);
            }
          }
        }
        const newChain = [...mergedParentChain, stepEvt];
        if (newChain.length > maxDepth) continue;

        const extraRingThermo = ringEval.addedSizes.some((sz) => sz === 5 || sz === 6) ? 0.14 : 0;
        const extraAromThermo =
          mainMeta.numAromaticRings > Math.max(0, ...pair.map((p) => p.meta.numAromaticRings))
            ? 0.16
            : 0;
        const newCumThermo =
          pair.reduce((acc, p) => acc + p.cumulativeThermo, 0) +
          rule.thermoBonus +
          extraRingThermo +
          extraAromThermo;

        // Frontier priority (kept optimistic so multi-step cyclizations aren't pruned before completing!)
        const minStep = Math.min(...newChain.map((s) => s.stepWeight));
        const geom = Math.exp(
          newChain.reduce((acc, s) => acc + Math.log(Math.max(0.02, s.stepWeight)), 0) /
            newChain.length
        );
        const priority =
          Math.pow(minStep, 0.4) *
          Math.pow(geom, 0.6) *
          Math.pow(0.96, Math.max(0, newChain.length - 1)) *
          (0.9 + Math.min(0.25, newCumThermo * 0.35));

        if (priority < minFrontierScore) continue;

        // Record the edge whether or not this becomes the species' best chain: a losing route still
        // consumes its parents, which is exactly what the branching ratio has to account for.
        networkEdges.push({ step: stepEvt, parentKeys: pair.map((p) => p.key) });

        const existing = speciesMap.get(mainMeta.smiles);
        if (existing) {
          if (!existing.isSubstrate && priority > existing.priorityScore + 0.01) {
            existing.altChains.push(existing.chain);
            existing.chain = newChain;
            existing.priorityScore = priority;
            existing.cumulativeThermo = newCumThermo;
            existing.inventory = combinedInv;
            existing.fragmentUses = combinedFragUses;
            existing.expanded = false; // re-expand improved path
            existing.uniExpanded = false;
            existing.createdSeq = ++speciesSeq;
          } else if (!existing.isSubstrate && existing.altChains.length < 3) {
            existing.altChains.push(newChain);
          }
        } else {
          speciesMap.set(mainMeta.smiles, {
            key: mainMeta.smiles,
            meta: mainMeta,
            inventory: combinedInv,
            fragmentUses: combinedFragUses,
            isSubstrate: false,
            isSmallFragment: false,
            chain: newChain,
            altChains: [],
            priorityScore: priority,
            cumulativeThermo: newCumThermo,
            expanded: false,
            uniExpanded: false,
            createdSeq: ++speciesSeq,
            expandedAtSeq: 0,
            tautomerHops:
              Math.max(...pair.map((p) => p.tautomerHops)) + (rule.stepLabel === 'Tautomer' ? 1 : 0),
            alerts: [],
            tplMatchMap: getTplMatch(mainMeta.smiles),
          });
        }

        // Keep released small reactive fragment active in the well pool (e.g. MeOH, EtOH, NH3)
        if (
          releasedFragMeta &&
          releasedFragMeta.amw <= 130 &&
          releasedFragMeta.smiles !== 'O' && // water is tracked via waterPct
          !speciesMap.has(releasedFragMeta.smiles)
        ) {
          releasedFragmentKeys.add(releasedFragMeta.smiles);
          speciesMap.set(releasedFragMeta.smiles, {
            key: releasedFragMeta.smiles,
            meta: releasedFragMeta,
            inventory: new Array(activeSubs.length).fill(0),
            fragmentUses: 0,
            isSubstrate: false,
            isSmallFragment: true,
            releasedFragmentName: classifyFragmentName(releasedFragMeta.smiles),
            chain: [stepEvt],
            altChains: [],
            priorityScore: Math.max(0.28, priority * 0.72),
            cumulativeThermo: 0,
            expanded: false,
            uniExpanded: false,
            createdSeq: ++speciesSeq,
            expandedAtSeq: 0,
            tautomerHops: 0,
            alerts: [],
            tplMatchMap: getTplMatch(releasedFragMeta.smiles),
          });
        }
      }
    }
  };

  // 3. Best-First Priority Expansion Loop
  let expansions = 0;

  while (expansions < maxExpansions && speciesMap.size < maxSpecies) {
    // Pick highest-priority unexpanded species under maxDepth
    let bestCandidate: InternalSpecies | null = null;
    for (const sp of speciesMap.values()) {
      if (sp.expanded) continue;
      if (sp.chain.length >= maxDepth) continue;
      if (sp.priorityScore < minFrontierScore) continue;
      if (!bestCandidate || sp.priorityScore > bestCandidate.priorityScore) {
        bestCandidate = sp;
      }
    }
    if (!bestCandidate) break;

    bestCandidate.expanded = true;
    bestCandidate.uniExpanded = true;
    bestCandidate.expandedAtSeq = ++speciesSeq;
    expansions++;

    const currentPool = Array.from(speciesMap.values());
    const crowdedBimolecular = speciesMap.size >= Math.floor(maxSpecies * 0.55);

    for (const { rule, cGate, tGate, entry } of activeRuleStates) {
      const rxn = entry.rxn;
      if (rule.stepLabel === 'Tautomer' && bestCandidate.tautomerHops >= 1) continue;
      if (rule.requireSingleSub && bestCandidate.chain.length > 0) continue;
      // When the pool is filling up in dense multi-component wells, prevent low-prior
      // speculative bimolecular rules (e.g. uncatalyzed AR_het_broad) from starving real cascades.
      if (crowdedBimolecular && rule.numReactants === 2 && rule.prior * cGate * tGate < 0.18) {
        continue;
      }

      const candFlags = bestCandidate.tplMatchMap.get(rule.id) || [];

      let partnerLists: InternalSpecies[][] = [];
      if (rule.numReactants === 1) {
        // Unimolecular or intramolecular: candidate must match ALL templates inside the same molecule
        if (candFlags.length === 0 || candFlags.every(Boolean)) {
          partnerLists = [[bestCandidate]];
        }
      } else {
        const candIsT0 = Boolean(candFlags[0]);
        const candIsT1 = Boolean(candFlags[1]);
        if (!candIsT0 && !candIsT1) continue;

        for (const partner of currentPool) {
          if (bestCandidate.isSmallFragment && partner.isSmallFragment) continue;
          if (bestCandidate.fragmentUses + partner.fragmentUses > 1) continue;
          // Skip bimolecular pairs that were already evaluated when `partner` expanded earlier
          if (
            partner.key !== bestCandidate.key &&
            partner.expanded &&
            bestCandidate.createdSeq < partner.expandedAtSeq
          ) {
            continue;
          }
          if (crowdedBimolecular && !partner.isSubstrate && partner.priorityScore < 0.18) {
            continue;
          }

          // Stoichiometric pre-check
          let over = false;
          for (let k = 0; k < activeSubs.length; k++) {
            if (bestCandidate.inventory[k] + partner.inventory[k] > maxCopies[k]) {
              over = true;
              break;
            }
          }
          if (over) continue;

          const pFlags = partner.tplMatchMap.get(rule.id) || [];
          const pIsT0 = Boolean(pFlags[0]);
          const pIsT1 = Boolean(pFlags[1]);

          if (partner.key === bestCandidate.key) {
            if (candIsT0 && candIsT1) partnerLists.push([bestCandidate, partner]);
          } else {
            if (candIsT0 && pIsT1) partnerLists.push([bestCandidate, partner]);
            if (pIsT0 && candIsT1) partnerLists.push([partner, bestCandidate]);
          }
        }
      }

      if (partnerLists.length === 0) continue;
      applyRuleToPairs(rule, cGate, tGate, rxn, partnerLists, maxSpecies);
    }
  }

  let hasRemainingFrontier = false;
  for (const sp of speciesMap.values()) {
    if (!sp.expanded && sp.chain.length < maxDepth && sp.priorityScore >= minFrontierScore) {
      hasRemainingFrontier = true;
      break;
    }
  }
  const hitSpeciesCap = speciesMap.size >= maxSpecies;
  const hitExpansionCap = expansions >= maxExpansions && hasRemainingFrontier;
  const truncated = hitSpeciesCap || hitExpansionCap;
  const truncationReason: 'max_expansions' | 'max_species' | null = hitSpeciesCap
    ? 'max_species'
    : hitExpansionCap
    ? 'max_expansions'
    : null;

  // 3b. Unimolecular Cascade Maturation Pass:
  // Even when a dense multi-component well reaches maxSpecies/maxExpansions during bimolecular
  // exploration, finish fast O(1) unimolecular follow-ups (carbinolamine -> imine dehydration,
  // Pictet-Spengler & intramolecular ring closures, oxidative aromatizations, decarboxylations)
  // on the top unexpanded intermediates so reversible adducts never get stranded before dehydrating.
  const unimolecularRules = activeRuleStates.filter(
    ({ rule }) => rule.numReactants === 1 && rule.stepLabel !== 'Tautomer'
  );
  if (unimolecularRules.length > 0 && hasRemainingFrontier) {
    const uniSpeciesCap = maxSpecies + 60;
    let uniExpansions = 0;
    const maxUniExpansions = 45;

    while (uniExpansions < maxUniExpansions && speciesMap.size < uniSpeciesCap) {
      let bestUni: InternalSpecies | null = null;
      for (const sp of speciesMap.values()) {
        if (sp.uniExpanded) continue;
        if (sp.chain.length >= maxDepth) continue;
        if (sp.priorityScore < 0.12) continue;
        if (!bestUni || sp.priorityScore > bestUni.priorityScore) {
          bestUni = sp;
        }
      }
      if (!bestUni) break;

      bestUni.uniExpanded = true;
      uniExpansions++;

      for (const { rule, cGate, tGate, entry } of unimolecularRules) {
        if (rule.requireSingleSub && bestUni.chain.length > 0) continue;
        const candFlags = bestUni.tplMatchMap.get(rule.id) || [];
        if (candFlags.length === 0 || candFlags.every(Boolean)) {
          applyRuleToPairs(rule, cGate, tGate, entry.rxn, [[bestUni]], uniSpeciesCap);
        }
      }
    }
  }

  // 3c. Named-condensation closing pass.
  // Two-component PC rules are the terminal, ring-forming steps of a cascade (Hantzsch
  // dihydropyridine, Debus imidazole, Biginelli, GBB, Gewald ...). Both halves have to be built first,
  // so in a dense multi-component well the species cap is often reached while the two finished halves
  // are sitting in the pool having never been offered to each other. Give those rules one explicit
  // pass over the best intermediates. Cheap: a pair only reaches RDKit when both templates already
  // matched during indexing, which is a map lookup.
  const closingRules = activeRuleStates.filter(
    ({ rule }) => rule.numReactants === 2 && rule.stepLabel === 'PC'
  );
  if (closingRules.length > 0) {
    const closingSpeciesCap = maxSpecies + 90;
    const ranked = Array.from(speciesMap.values())
      .filter((s) => s.chain.length < maxDepth && s.priorityScore >= minFrontierScore)
      .sort((a, b) => b.priorityScore - a.priorityScore)
      .slice(0, 28);

    for (const { rule, cGate, tGate, entry } of closingRules) {
      const pairs: InternalSpecies[][] = [];
      for (const a of ranked) {
        if (!(a.tplMatchMap.get(rule.id) || [])[0]) continue;
        for (const b of ranked) {
          const bFlags = b.tplMatchMap.get(rule.id) || [];
          if (!bFlags[1]) continue;
          if (a === b && !bFlags[0]) continue;
          if (a.fragmentUses + b.fragmentUses > 1) continue;
          pairs.push([a, b]);
        }
      }
      if (pairs.length > 0) {
        applyRuleToPairs(rule, cGate, tGate, entry.rxn, pairs, closingSpeciesCap);
      }
    }
  }

  // 4. Final Classification (Sink vs Transient vs Byproduct) & Flux Partitioning
  const nonSubSpecies = Array.from(speciesMap.values()).filter((s) => !s.isSubstrate);

  const preliminaryStatus = new Map<string, 'sink' | 'transient' | 'byproduct'>();

  for (const sp of nonSubSpecies) {
    if (sp.isSmallFragment) {
      preliminaryStatus.set(sp.key, 'byproduct');
      continue;
    }
    const last = sp.chain[sp.chain.length - 1];
    // A ring closure or an aromatisation only holds a species together if nothing reversible comes
    // AFTER it. This used to scan the whole chain, so any lock anywhere made the species a sink -
    // and that is wrong in two ways. A later reversible addition can still unwind, whatever
    // happened before it; and when the earlier step released a small fragment, the lock belongs to
    // the fragment's SIBLING, not to what the fragment went on to form. That is how the ammonia a
    // Fischer indolisation expels came to sit on an aldehyde as a 14% hemiaminal: its chain carried
    // the Fischer step, the Fischer step was a ring closure, so the hemiaminal was declared a sink
    // and its equilibrium - correctly computed, at K = 0.018 - was thrown away.
    const lastReversibleIdx = sp.chain.reduce((acc, st, i) => (st.reversible ? i : acc), -1);
    const hasRingOrAromaticLock = sp.chain.some(
      (st, i) =>
        i > lastReversibleIdx &&
        ((!st.reversible && st.ringFactor > 1.15) || st.stepLabel === 'AO' || st.stepLabel === 'PC' || st.stepLabel === 'DC')
    );
    // If the terminal step is reversible AND hasn't reached an irreversible lock (e.g. hemiaminal, uncyclized imine, simple enamine, open aza-Michael), treat as transient
    const isTransient = Boolean(last && last.reversible && !hasRingOrAromaticLock && last.stepLabel !== 'DH');
    // Uncyclized imine (DH_imine) and simple unconjugated 2° amine enamine (DH_enamine) remain reversible equilibrium intermediates
    const isUncyclizedImineOrEnamine = Boolean(
      last && (last.ruleId === 'DH_imine' || last.ruleId === 'DH_enamine')
    );
    const finalTransient = isTransient || isUncyclizedImineOrEnamine;

    preliminaryStatus.set(sp.key, finalTransient ? 'transient' : 'sink');
  }

  // How long the well actually runs. The ELN already collects this and it used to be thrown away,
  // so a 1 h well and an overnight well scored identically.
  const rawHours =
    typeof effectiveCondition.reactionTimeHours === 'string'
      ? parseFloat(effectiveCondition.reactionTimeHours)
      : effectiveCondition.reactionTimeHours;
  const runHours =
    Number.isFinite(rawHours) && (rawHours as number) > 0
      ? Math.min(336, rawHours as number)
      : DEFAULT_HOURS;

  const scoreCtx = { concMm: limitingConcMm, waterPct: effectiveCondition.waterPct, hours: runHours };

  // Flux partitioning. At every species, the channels draining it compete in proportion to their
  // rates, and only the share that reacts within runHours moves on:
  //
  //   totalOut(p) = sum of k over the steps consuming p
  //   convert(p)  = 1 - exp(-totalOut(p) * runHours)      how much of p reacts at all
  //   flux(step)  = k(step) / totalOut(p) * convert(p)     the part that goes this way
  //
  // A step consuming two species is limited by whichever parent is shared out hardest, so the two
  // are combined with min(). The flux along a whole chain is the product of its steps, which makes
  // the final score a predicted fraction of the limiting substrate rather than a bare plausibility.
  //
  // Every arrow here points ONE WAY: material that goes down a reversible step is spent and does
  // not come back, and `REVERSIBLE_RATE_DISCOUNT` is a flat stand-in for the part that would. The
  // real thing was built and measured, and it is not in because of what it needs underneath it -
  // see the note on K_EQ_BY_RULE in scoring.ts and the write-up in the shared notes. In short: with
  // reverse edges the equilibrium constants stop being a display number and start deciding where
  // every step settles, and keyed by step type as they are they cannot say that formaldehyde adds
  // far more favourably than a ketone, or that a vinylogous amide beats an imine. Switching the
  // solver on without re-fitting them first gets the enaminone from a beta-ketoester and the
  // Mannich base from formaldehyde backwards, which is worse than the one-way flow it replaces.
  //
  // Edges are first grouped by (rule, reactants, product). The search reaches the same
  // transformation from several directions and the closing pass can re-find it, but one reaction
  // found four times is one channel, not four: counting it four times would quarter everyone's
  // share of the parent and make every dense well look like nothing happens.
  const groupKeyOf = (e: { step: StepEvent; parentKeys: string[] }): string =>
    `${e.step.ruleId}|${[...e.parentKeys].sort().join('+')}>>${e.step.productSmiles ?? ''}`;

  const groupRate = new Map<string, number>();
  const groupParents = new Map<string, string[]>();
  const groupProduct = new Map<string, string>();
  const groupOfStep = new Map<StepEvent, string>();
  const groupReversible = new Map<string, boolean>();
  for (const e of networkEdges) {
    const g = groupKeyOf(e);
    groupOfStep.set(e.step, g);
    if (!groupRate.has(g)) {
      groupRate.set(g, stepRateConstant(e.step, scoreCtx));
      groupParents.set(g, e.parentKeys);
      groupProduct.set(g, e.step.productSmiles ?? '');
      groupReversible.set(g, Boolean(e.step.reversible));
    }
  }

  // A bimolecular step goes at k[A][B], so a channel only competes for A as hard as there is B to
  // react with. Without this, a trace intermediate pulls on a starting material just as strongly as
  // the reagent actually in the flask, and the share of every real channel collapses.
  //
  // Abundance depends on flux and flux depends on abundance, so this is solved by iterating from
  // "substrates present, nothing else yet". Chains are at most maxDepth long, so it settles quickly.
  //
  // What is tracked is a flow, in units of "fraction of the limiting substrate", so the quantities
  // stay comparable: the flow down a channel is the share of a parent it takes, times how much of
  // that parent reacts in time, times how much of that parent there is. Two parents are combined
  // with min(), which is now meaningful - both terms are flows in the same units, and the scarcer
  // reactant caps the product.
  const startingAmount = (sp: InternalSpecies): number =>
    sp.isSubstrate ? (substrateAmountBySmiles.get(sp.key) ?? 1) : 0;
  let abundance = new Map<string, number>();
  for (const s of speciesMap.values()) abundance.set(s.key, startingAmount(s));
  const substrateKeys = new Set(
    Array.from(speciesMap.values()).filter((s) => s.isSubstrate).map((s) => s.key)
  );

  let flowByGroup = new Map<string, number>();
  /** How much actually LEFT each species down irreversible channels, kept from the last pass. */
  let irrevOutflow = new Map<string, number>();

  for (let iter = 0; iter < 8; iter++) {
    const totalOutRate = new Map<string, number>();
    const rateSeenByParent = new Map<string, number[]>();

    for (const [g, k] of groupRate) {
      const parents = groupParents.get(g)!;
      // What this channel looks like from each parent's point of view: its own rate scaled by how
      // much of every OTHER reactant is around. A parent's own amount is not folded in, because the
      // share it computes is a share of itself.
      const seen = parents.map((_, i) => {
        let r = k;
        parents.forEach((q, j) => {
          // No upper clamp: clamping this at 1 was the other half of the same fault, since it
          // threw away every excess before it could count. Amounts are already capped at seeding.
          if (j !== i) r *= Math.max(0, abundance.get(q) ?? 0);
        });
        return r;
      });
      rateSeenByParent.set(g, seen);
      parents.forEach((p, i) => totalOutRate.set(p, (totalOutRate.get(p) ?? 0) + seen[i]));
    }

    flowByGroup = new Map<string, number>();
    for (const [g] of groupRate) {
      const parents = groupParents.get(g)!;
      const seen = rateSeenByParent.get(g)!;
      let flow = Infinity;
      parents.forEach((p, i) => {
        const total = totalOutRate.get(p) ?? seen[i];
        const share = total > 0 ? seen[i] / total : 0;
        flow = Math.min(
          flow,
          share * nodeConversion(total, runHours) * Math.max(0, abundance.get(p) ?? 0)
        );
      });
      flowByGroup.set(g, Number.isFinite(flow) ? flow : 0);
    }

    // What actually left each species, as a flow rather than a rate. Only IRREVERSIBLE channels
    // take material away for good: a reversible one puts parent and product into equilibrium
    // instead, and `equilibriumPersistence` already decides how that splits, so charging it here
    // as well would spend the same material twice - left in, tautomerisation emptied its own
    // parent and the imine read 0.0% while its enamine sat at 42.6%.
    //
    // A flow, not a rate, because `flow` is already capped by the scarcest reactant. Draining the
    // parent by `conversion(rate)` instead let one fast but starved channel zero a real product:
    // the Pictet-Spengler product and the bis(indolyl)methane both vanished that way.
    irrevOutflow = new Map<string, number>();
    for (const [g, flow] of flowByGroup) {
      if (groupReversible.get(g)) continue;
      for (const p of groupParents.get(g)!) {
        irrevOutflow.set(p, (irrevOutflow.get(p) ?? 0) + flow);
      }
    }

    // Everything flowing into a species is what there is of it. A species reachable several ways
    // collects all of them, which is why this is a sum and not the best route alone.
    const next = new Map<string, number>();
    for (const s of speciesMap.values()) next.set(s.key, startingAmount(s));
    for (const [g, flow] of flowByGroup) {
      const prod = groupProduct.get(g);
      if (prod && next.has(prod) && !substrateKeys.has(prod)) {
        next.set(prod, Math.min(1, (next.get(prod) ?? 0) + flow));
      }
    }
    // A released small fragment is not any group's main product, so it takes the flow of the step
    // that let it go.
    for (const s of speciesMap.values()) {
      if (s.isSubstrate || (next.get(s.key) ?? 0) > 0) continue;
      const last = s.chain[s.chain.length - 1];
      const g = last ? groupOfStep.get(last) : undefined;
      if (g) next.set(s.key, flowByGroup.get(g) ?? 0);
    }
    abundance = next;
  }

  /**
   * What is LEFT of a species once the run is over, not how much ever passed through it.
   *
   * `abundance` is cumulative inflow, and using it directly meant a precursor kept its whole
   * inflow even after nearly all of it had moved on - parent and child each carrying the same
   * material. Summed over a dense well the predicted mixture then claimed about 1.7 equivalents
   * of a substrate that only had 1.0. It also let an imine and its enamine tautomer both report
   * the parent's flux whole instead of splitting it.
   *
   * Subtracting what drained away fixes both, because tautomerisation is itself one of the
   * channels draining the parent.
   */
  const fluxOfSpecies = (sp: InternalSpecies): number => {
    const inflow = Math.max(0, abundance.get(sp.key) ?? 0);
    if (inflow <= 0) return 0;
    return Math.max(0, Math.min(1, inflow - (irrevOutflow.get(sp.key) ?? 0)));
  };

  // Every form sitting in ONE reversible pool, sharing it out between them.
  //
  // `equilibriumPersistence` prices a species as x/(1+x) - this form against everything else -
  // which is right on its own and wrong the moment two forms of the same pool are listed side by
  // side: an imine at 0.607 and its own enamine tautomer at 0.481 came to 109% of a pool holding
  // one equivalent. A pool of forms with ratios x1..xn against unreacted starting material holds
  // them in the proportions xi / (1 + sum xj), and the leading 1 is the starting material still
  // sitting there - which is why these now add up to less than one rather than more.
  //
  // A pool is keyed by which substrates went into it and by the part of the chain BEFORE the last
  // irreversible step, since nothing can equilibrate back past that.
  const poolKeyOf = (sp: InternalSpecies): string => {
    let lastIrrev = -1;
    sp.chain.forEach((st, i) => {
      if (!st.reversible) lastIrrev = i;
    });
    const prefix = sp.chain
      .slice(0, lastIrrev + 1)
      .map((st) => `${st.ruleId}>${st.productSmiles ?? ''}`)
      .join('|');
    return `${(sp.inventory ?? []).join(',')}#${prefix}`;
  };

  const poolRatioSum = new Map<string, number>();
  const ratioOf = new Map<string, number>();
  for (const sp of nonSubSpecies) {
    if ((preliminaryStatus.get(sp.key) || 'sink') !== 'transient') continue;
    const x = equilibriumRatio(sp.chain, scoreCtx);
    if (x === null || !(x > 0)) continue;
    ratioOf.set(sp.key, x);
    const k = poolKeyOf(sp);
    poolRatioSum.set(k, (poolRatioSum.get(k) ?? 0) + x);
  }

  const poolShareOf = (sp: InternalSpecies): number | undefined => {
    const x = ratioOf.get(sp.key);
    const total = poolRatioSum.get(poolKeyOf(sp));
    // A species that ends irreversibly is the anchor of its own pool - the `1` in the sum. It
    // only gives anything up when something actually equilibrates with it, and then it keeps
    // 1/(1+sum): a pyrazolone and its enol are one spot on a plate, not two.
    // A much lower floor than the 0.02 a species gets when it is priced on its own. That floor
    // was there to keep a lone reversible intermediate visible; applied to a pool share it
    // INVENTS material, because a dense well enumerates dozens of minor reversible adducts and
    // 0.02 apiece adds up to more than the pool holds. Visibility no longer depends on it:
    // `throughput` says what passed through whatever the standing amount is.
    if (x === undefined) return total && total > 0 ? Math.max(0.002, 1 / (1 + total)) : undefined;
    return Math.max(0.002, Math.min(0.97, x / (1 + (total ?? x))));
  };

  const finalSpecies: PredictedSpecies[] = [];
  const finalFragments: PredictedSpecies[] = [];

  for (const sp of nonSubSpecies) {
    const status = preliminaryStatus.get(sp.key) || 'sink';
    const lowestCls = hasLowestClass(sp.chain, rulesById);

    const scored = scoreChain(
      sp.chain,
      sp.cumulativeThermo,
      status === 'transient',
      lowestCls,
      fluxOfSpecies(sp),
      scoreCtx,
      poolShareOf(sp)
    );

    const molAlerts = sp.isSmallFragment ? [] : detectMolAlerts(rdkit, sp.meta.smiles);
    const stepAlerts: ChemicalAlert[] = [];
    for (const st of sp.chain) {
      if (st.releasedGas) {
        stepAlerts.push({
          kind: 'gas_evolution',
          severity: 'warn',
          message: `Generates ${st.releasedGas} gas in sealed well`,
        });
      }
    }

    const mechanismSummary = sp.isSmallFragment
      ? `Released ${sp.releasedFragmentName || sp.meta.smiles} via ${sp.chain[0]?.stepLabel || 'cleavage'}`
      : sp.chain.map((st) => st.stepLabel).join(' → ');

    const item: PredictedSpecies = {
      key: sp.key,
      smiles: sp.meta.smiles,
      formula: sp.meta.formula,
      exactMass: Math.round(sp.meta.exactMass * 10000) / 10000,
      mhPlus: Math.round((sp.meta.exactMass + PROTON_MASS) * 10000) / 10000,
      mNaPlus: Math.round((sp.meta.exactMass + NA_MASS) * 10000) / 10000,
      mHMinus: Math.round((sp.meta.exactMass - PROTON_MASS) * 10000) / 10000,
      clogP: Math.round(sp.meta.clogP * 100) / 100,
      tpsa: Math.round(sp.meta.tpsa * 10) / 10,
      numRings: sp.meta.numRings,
      numAromaticRings: sp.meta.numAromaticRings,
      inventory: sp.inventory,
      fragmentUses: sp.fragmentUses,
      score: sp.isSmallFragment ? Math.min(0.6, scored.score) : scored.score,
      likelihood: scored.likelihood,
      persistence: scored.persistence,
      reversibleEnd: status === 'transient',
      tautomerKey: sp.meta.tautomerKey,
      tautomerForms: 1,
      lossIons: sp.isSmallFragment ? [] : inSourceLossIons(rdkit, sp.meta.smiles, sp.meta.exactMass),
      bottleneckScore: scored.bottleneckScore,
      thermoBonus: scored.thermoBoost,
      pathFlux: scored.pathFlux,
      throughput: Math.round(Math.max(0, Math.min(1, abundance.get(sp.key) ?? 0)) * 1000) / 1000,
      runHours,
      tier: scored.tier,
      status,
      isSubstrate: false,
      isSmallFragment: sp.isSmallFragment,
      releasedFragmentName: sp.releasedFragmentName,
      stepsCount: sp.chain.length,
      bestChain: sp.chain,
      alternativeChains: sp.altChains,
      mechanismSummary,
      tlcVisibility: sp.isSmallFragment ? undefined : analyzeTlcVisibility(rdkit, sp.meta.smiles),
      alerts: [...stepAlerts, ...molAlerts],
    };

    if (sp.isSmallFragment) finalFragments.push(item);
    else finalSpecies.push(item);
  }

  finalSpecies.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.stepsCount - b.stepsCount;
  });

  // Count mobile-H / tautomer forms sharing one connectivity key
  const formsByKey = new Map<string, number>();
  for (const sp of finalSpecies) {
    if (sp.tautomerKey) formsByKey.set(sp.tautomerKey, (formsByKey.get(sp.tautomerKey) || 0) + 1);
  }
  for (const sp of finalSpecies) {
    sp.tautomerForms = formsByKey.get(sp.tautomerKey) || 1;
  }

  // Aggregate well-level alerts
  const wellAlerts: ChemicalAlert[] = [];
  if (acidBase.effectiveMedium === 'buffered' && acidBase.totalAddedAcidEq > 0) {
    wellAlerts.push({
      kind: 'buffered_well',
      severity: 'info',
      message: 'Added acid consumed by basic substrate(s) — well runs buffered.',
    });
  }
  const salts = parsedSubs.filter((s) => s.saltDetected);
  if (salts.length > 0) {
    wellAlerts.push({
      kind: 'salt_effect',
      severity: 'info',
      message: `Salt/form detected: ${salts.map((s) => `${s.code} (${s.saltDetected})`).join(', ')}`,
    });
  }
  if ((effectiveCondition.hydrateWaterMm || 0) > 0) {
    const pctStr = (effectiveCondition.hydrateWaterPct || 0).toFixed(2);
    const eqStr = (effectiveCondition.hydrateWaterEquiv || 0).toFixed(2);
    wellAlerts.push({
      kind: 'hydrate_water',
      severity: 'info',
      message: `Hydrate reagents contribute +${pctStr}% v/v H₂O (${effectiveCondition.hydrateWaterMm} mM, ${eqStr} eq): ${(effectiveCondition.hydrateSources || []).join(', ')}`,
    });
  }
  if (releasedGases.size > 0) {
    wellAlerts.push({
      kind: 'gas_evolution',
      severity: 'warn',
      message: `Gas evolution predicted: ${Array.from(releasedGases).join(', ')}`,
    });
  }
  const isDmsoSolvent =
    !effectiveCondition.solvent || /dmso|dimethyl\s*sulfoxide/i.test(effectiveCondition.solvent);
  // Which rules actually fired on each starting material, so the alert below can tell "no rule
  // covers this group" apart from "a rule covers it but this well has no partner for it".
  const firedRulesByParent = new Map<string, Set<string>>();
  for (const e of networkEdges) {
    for (const pk of e.parentKeys) {
      let s = firedRulesByParent.get(pk);
      if (!s) {
        s = new Set<string>();
        firedRulesByParent.set(pk, s);
      }
      s.add(e.step.ruleId);
    }
  }

  for (const sub of activeSubs) {
    const subKey = inspectMol(rdkit, sub.neutralSmiles, molCache)?.smiles ?? sub.neutralSmiles;
    const unmodeled = detectUnmodeledSubstrateGroups(
      rdkit,
      sub.neutralSmiles,
      activeRuleStates,
      firedRulesByParent.get(subKey) ?? new Set<string>()
    );
    const noRule = unmodeled.filter((u) => u.reason === 'no_rule').map((u) => u.label);
    const noPartner = unmodeled.filter((u) => u.reason === 'no_partner').map((u) => u.label);
    if (noRule.length > 0) {
      wellAlerts.push({
        kind: 'unmodeled_reactive_group',
        severity: 'warn',
        message: `${sub.code} contains reactive group(s) not modeled by rules: ${noRule.join(', ')}`,
      });
    }
    if (noPartner.length > 0) {
      wellAlerts.push({
        kind: 'unmodeled_reactive_group',
        severity: 'info',
        message: `${sub.code}: ${noPartner.join(', ')} is modeled, but nothing in this well reacts with it — expect it to stay unchanged`,
      });
    }
    if (isDmsoSolvent) {
      const hasAcylHalide = countSubstruct(rdkit, sub.neutralSmiles, '[CX3](=[OX1])[Cl,Br]') > 0;
      const hasSulfonylHalide = countSubstruct(rdkit, sub.neutralSmiles, '[SX4](=[OX1])(=[OX1])[Cl,Br]') > 0;
      if (hasAcylHalide || hasSulfonylHalide) {
        const grp =
          hasAcylHalide && hasSulfonylHalide
            ? 'acyl/sulfonyl halide'
            : hasAcylHalide
            ? 'acyl halide / chloroformate'
            : 'sulfonyl halide';
        wellAlerts.push({
          kind: 'dmso_reactivity',
          severity: 'warn',
          message: `DMSO incompatibility: ${sub.code} (${grp}) reacts rapidly with DMSO itself (Swern/Pummerer activation → Me₂S⁺–Cl / DMS + HX), which can consume the reagent or oxidize alcohols.`,
        });
      }
    }
  }
  if (truncated) {
    wellAlerts.push({
      kind: 'search_truncated',
      severity: 'info',
      message:
        truncationReason === 'max_species'
          ? `Search reached the ${maxSpecies}-species cap; lower-ranked pathways may be omitted.`
          : `Search reached the ${maxExpansions}-expansion cap; lower-ranked pathways may be omitted.`,
    });
  }
  const uvInvisibleMajor = finalSpecies.filter(
    (s) => (s.tier === 'High' || s.tier === 'Medium') && s.tlcVisibility?.uv254 === 'none'
  );
  if (uvInvisibleMajor.length > 0) {
    const stains = Array.from(
      new Set(
        uvInvisibleMajor
          .flatMap((s) => s.tlcVisibility?.stains.slice(0, 2).map((st) => st.stain) || [])
      )
    ).slice(0, 3);
    wellAlerts.push({
      kind: 'uv_invisible_product',
      severity: 'warn',
      message: `${uvInvisibleMajor.length} expected product${uvInvisibleMajor.length > 1 ? 's are' : ' is'} not UV-254 active — stain TLC with ${stains.join(' or ') || 'KMnO₄ / I₂'} to see ${uvInvisibleMajor.length > 1 ? 'them' : 'it'}.`,
    });
  }
  const hasHighOrMed = finalSpecies.some((s) => s.score >= 0.12);
  if (activeSubs.length > 0 && !hasHighOrMed) {
    wellAlerts.push({
      kind: 'blank_likely',
      severity: 'warn',
      message: 'No High/Medium product predicted under these conditions (possible blank / unreacted SM well).',
    });
  }

  // ---------------------------------------------------------------------------------------
  // What would make a minor product bigger?
  //
  // A Trace row says "this is real chemistry, there is just not much of it here". The obvious
  // next question is what to change, and the engine already knows: it only has to be asked the
  // same well under a different condition. So that is what this does - it RE-RUNS the prediction
  // rather than estimating, because an estimate could disagree with the engine's own answer and
  // the hint would then be worse than nothing.
  //
  // Only on request: two extra predictions is right for the one well on screen and wrong inside a
  // loop over a plate. The probes pass conditionHints: false, so this never recurses.
  // ---------------------------------------------------------------------------------------
  if (options.conditionHints) {
    const baseTemp = effectiveCondition.temperatureC;
    const probes: Array<{ lever: string; detail: string; cond: WellConditionConfig }> = [];
    if ((effectiveCondition.waterPct ?? 0) > 0.5) {
      probes.push({
        lever: 'dry solvent',
        detail: 'dry the solvent or add molecular sieves - water is holding this back',
        // Built from the ORIGINAL condition, never from effectiveCondition: the latter carries
        // baseWaterPct, which the engine re-reads in preference to waterPct, so a probe spread
        // from it silently reinstated the well's own water and every hint came back "no change".
        // baseWaterPct is set as well as waterPct so this holds whatever the caller passed.
        // Water from hydrate reagents is deliberately still added on top - you cannot dry away
        // water that a reagent brings with it, and the hint should not pretend otherwise.
        cond: { ...condition, waterPct: 0.1, baseWaterPct: 0.1 },
      });
    }
    if (baseTemp <= 140) {
      const hotter = Math.min(160, baseTemp + 40);
      probes.push({
        lever: `${hotter} \u00b0C`,
        detail: `run hotter - ${hotter} \u00b0C instead of ${baseTemp} \u00b0C`,
        cond: { ...condition, temperatureC: hotter },
      });
    }

    const probeOpts: PredictionOptions = { ...options, conditionHints: false, includeSpeculative: true };
    for (const probe of probes) {
      let probed: WellPredictionResult;
      try {
        probed = predictWellReactions(rdkit, substrateInputs, probe.cond, probeOpts);
      } catch {
        continue;
      }
      const byKey = new Map<string, number>();
      for (const sp of probed.species) {
        byKey.set(sp.tautomerKey, Math.max(byKey.get(sp.tautomerKey) ?? 0, sp.score));
      }
      for (const sp of finalSpecies) {
        // Only for things that are currently too small to plan around. A product that is already
        // High does not need advice, and saying "it would be higher still" is just noise.
        if (sp.tier === 'High' || sp.tier === 'Medium') continue;
        const wouldBe = byKey.get(sp.tautomerKey) ?? 0;
        // Has to clear the visible-spot line AND be a real change, not rounding.
        if (wouldBe < 0.05 || wouldBe < sp.score * 1.5) continue;
        (sp.conditionHints ||= []).push({
          lever: probe.lever,
          detail: probe.detail,
          wouldBe: Math.round(wouldBe * 1000) / 1000,
        });
      }
    }
    for (const sp of finalSpecies) {
      if (sp.conditionHints) sp.conditionHints.sort((a, b) => b.wouldBe - a.wouldBe);
    }
  }

  const highCount = finalSpecies.filter((s) => s.tier === 'High').length;
  const mediumCount = finalSpecies.filter((s) => s.tier === 'Medium').length;
  const lowCount = finalSpecies.filter((s) => s.tier === 'Low').length;
  const traceCount = finalSpecies.filter((s) => s.tier === 'Trace').length;
  const speculativeCount = finalSpecies.filter((s) => s.tier === 'Speculative').length;
  const sinkCount = finalSpecies.filter((s) => s.status === 'sink').length;
  const transientCount = finalSpecies.filter((s) => s.status === 'transient').length;

  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return {
    condition: effectiveCondition,
    substrates: parsedSubs,
    acidBase,
    // The default view hides noise, not minor products. The score is a share of material, so the
    // only thing that decides whether a spot could be on the plate is how much of it there is -
    // NOT what tier it carries. A 2% spot is often visible, Speculative or not. So the cut is the
    // share alone, and the tier is left to say what it is for: whether to believe the route.
    species: options.includeSpeculative
      ? finalSpecies
      : finalSpecies.filter((s) => s.score >= VIEW_FLOOR || finalSpecies.length <= 8),
    releasedFragments: finalFragments,
    releasedGases: Array.from(releasedGases),
    alerts: wellAlerts,
    stats: {
      highCount,
      mediumCount,
      lowCount,
      traceCount,
      speculativeCount,
      sinkCount,
      transientCount,
      expansionsRun: expansions,
      totalSpeciesExplored: speciesMap.size,
      truncated,
      truncationReason,
      elapsedMs: Math.round(t1 - t0),
    },
  };
}

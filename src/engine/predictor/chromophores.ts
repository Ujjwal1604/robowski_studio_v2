// Robowski Studio - Structure to electronic absorption bands
//
// Where the numbers come from. Each band is built from a published parent value plus the classical
// empirical increments, not from one flat number per compound class:
//
//   Woodward-Fieser   conjugated dienes and alpha,beta-unsaturated carbonyls
//   Scott             aryl aldehydes, ketones, acids and esters, by substituent POSITION
//   Fieser-Kuhn       long polyenes (5 or more conjugated double bonds)
//   measured parents  benzene and its monosubstituted derivatives, nitroarenes, azobenzene,
//                     the polyacenes, the quinones, indole, pyridine
//
// Two things follow from using increments rather than class averages, and both were wrong before:
//
//   Position matters. A donor and an acceptor only talk to each other through the ring when they
//   are ortho or para. 4-nitroaniline absorbs near 380 nm and 3-nitroaniline near 360 with a tenth
//   of the intensity, because the meta pair is cross-conjugated and has no charge-transfer band at
//   all. Adding up substituent strengths without looking at where they sit cannot tell those apart.
//
//   Chromophores add. A molecule is not one chromophore. An isolated ketone hanging off an indole
//   still has its own n->pi* band, and a second aromatic ring still absorbs. The dominant conjugated
//   system is chosen first, then whatever it did not consume contributes its own bands.
//
// Everything here is empirical and meant for deciding a monitoring wavelength and a dilution, not
// for publishing a spectrum. Expect 10-20 nm on a well-covered class and worse on a crowded or
// twisted one; a measured reference always beats it.

import type { SmartsCounter } from './molQueries';

export type UvTransition = 'pi-pi*' | 'n-pi*' | 'ct';

export interface UvBand {
  lambdaMaxNm: number;
  epsilonMax: number; // M^-1 cm^-1
  fwhmNm: number;
  transition: UvTransition;
  label: string;
}

export type ChromophoreMedium = 'acid' | 'base' | 'neutral' | 'auto';
export type SolventPolarity = 'protic' | 'aprotic-polar' | 'nonpolar';

export interface ChromophoreOptions {
  /** Normalized solvent name, as the UV cutoff table reports it (e.g. "Ethanol", "Hexane"). */
  solventName?: string;
  polarity?: SolventPolarity;
  medium?: ChromophoreMedium;
}

export interface ChromophoreResult {
  chromophoreClass: string;
  bands: UvBand[];
  notes: string[];
}

// ---------------------------------------------------------------------------
// Solvent
// ---------------------------------------------------------------------------

/**
 * Woodward-Fieser solvent corrections, in nm, relative to ethanol. Only the tabulated solvents are
 * listed; anything else falls back to a small shift from polarity alone, which is the qualitative
 * rule that a pi->pi* band moves red in a more polar solvent.
 */
const ENONE_SOLVENT_CORRECTION: Array<[RegExp, number]> = [
  [/\b(water|h2o|aqueous|buffer)\b/i, 8],
  // DMSO and DMF are not in the classical table, which stops at water. They stabilise the excited
  // state at least as well as ethanol, so the shift is to the red; +5 is an estimate placed between
  // ethanol and water, not a tabulated value. Leaving them to the polarity fallback had them moving
  // BLUE, which is the wrong direction for the solvent most of this lab's plates run in.
  [/\b(dmso|dimethyl\s*sulfoxide|dmf|dmac|nmp|dimethylformamide)\b/i, 5],
  [/\b(etoh|ethanol|meoh|methanol|ipa|isopropanol|2-propanol)\b/i, 0],
  [/\b(mecn|acn|acetonitrile)\b/i, 0],
  [/\b(chcl3|chloroform)\b/i, -1],
  [/\b(dcm|dichloromethane)\b/i, -2],
  [/\b(etoac|ethyl\s*acetate)\b/i, -5],
  [/\b(dioxane)\b/i, -5],
  [/\b(thf|tetrahydrofuran|ether|et2o)\b/i, -7],
  [/\b(toluene|benzene|xylene)\b/i, -7],
  [/\b(hexane|hexanes|heptane|cyclohexane)\b/i, -11],
];

function enoneSolventCorrection(solventName: string | undefined, polarity: SolventPolarity): number {
  const name = (solventName || '').trim();
  for (const [re, nm] of ENONE_SOLVENT_CORRECTION) {
    if (re.test(name)) return nm;
  }
  return polarity === 'protic' ? 0 : polarity === 'aprotic-polar' ? 0 : -8;
}

// ---------------------------------------------------------------------------
// Substituent catalogue
// ---------------------------------------------------------------------------

/**
 * A ring substituent, written as the SMARTS of the atom (or small group) bonded to the ring.
 *
 * `donor` and `acceptor` are the conjugative strengths used when no tabulated increment covers a
 * pair, on a scale where an amine is 1.0 and a nitro group is 1.0.
 */
interface SubstituentDef {
  key: string;
  label: string;
  smarts: string;
  donor: number;
  acceptor: number;
}

const AMINE_SMARTS = '[NX3;H2,H1,H0;!$(N=O);!$(N-C=O);!$(N-S=O);!$(N-S(=O)=O);!$([N+]);!$(n)]';

const DONORS: SubstituentDef[] = [
  { key: 'NR2', label: 'NR2', smarts: `[NX3;H0;!$(N=O);!$(N-C=O);!$(N-S(=O)=O);!$([N+]);!$(n)]`, donor: 1.15, acceptor: 0 },
  { key: 'NH2', label: 'NH2', smarts: '[NX3;H2,H1;!$(N-C=O);!$(N-S(=O)=O);!$([N+])]', donor: 1.0, acceptor: 0 },
  { key: 'O-', label: 'O-', smarts: '[OX1-]', donor: 1.3, acceptor: 0 },
  { key: 'OH', label: 'OH', smarts: '[OX2H1]', donor: 0.62, acceptor: 0 },
  { key: 'OR', label: 'OR', smarts: '[OX2;H0]([#6;!$([CX3]=O)])', donor: 0.5, acceptor: 0 },
  { key: 'SR', label: 'SR', smarts: '[SX2;!$(S=O)]', donor: 0.55, acceptor: 0 },
  { key: 'NHAc', label: 'NHC(=O)R', smarts: '[NX3;H1,H0]([CX3]=O)', donor: 0.42, acceptor: 0 },
  { key: 'alkyl', label: 'alkyl', smarts: '[CX4;!$(C=O);!$(C[F,Cl,Br,I])]', donor: 0.12, acceptor: 0 },
];

const ACCEPTORS: SubstituentDef[] = [
  { key: 'NO2', label: 'NO2', smarts: '[NX3+](=O)([O-])', donor: 0, acceptor: 1.0 },
  { key: 'N=N', label: 'N=N', smarts: '[NX2](=[NX2])', donor: 0, acceptor: 0.85 },
  { key: 'CHO', label: 'CHO', smarts: '[CX3H1](=O)', donor: 0, acceptor: 0.72 },
  { key: 'COR', label: 'C(=O)R', smarts: '[CX3](=O)([#6])', donor: 0, acceptor: 0.68 },
  { key: 'CN', label: 'C#N', smarts: '[CX2](#[NX1])', donor: 0, acceptor: 0.58 },
  { key: 'CO2R', label: 'CO2R', smarts: '[CX3](=O)([OX2])', donor: 0, acceptor: 0.5 },
  { key: 'SO2R', label: 'SO2R', smarts: '[SX4](=O)(=O)', donor: 0, acceptor: 0.55 },
  { key: 'CF3', label: 'CF3', smarts: '[CX4](F)(F)(F)', donor: 0, acceptor: 0.3 },
];

type RingRelation = 'ortho' | 'meta' | 'para';

/**
 * Whether two substituents sit ortho, meta or para on one benzene ring.
 *
 * Written as three explicit ring patterns rather than worked out from atom indices, because the
 * question only ever concerns a six-membered carbocycle, which is where the increment tables apply.
 *
 * Both substituents go in a branch off the ring atom. Writing one as a prefix instead would silently
 * hang it off the wrong atom: `[OX2]([CX4])c1...` is an anisole oxygen on the ring, while
 * `[OX2][CX4]c1...` is a benzyl ether one atom further out, and it matches nothing you meant.
 *
 * The ring atoms that carry no substituent are `[c,n]`, not `c`, so a pyridine, pyrimidine or
 * pyrazine ring counts too. With an all-carbon template these rules were silently dead on every
 * N-heterocycle: 4-aminopyridine-3-carboxaldehyde is a textbook push-pull pair and scored zero
 * increments. The two atoms that bear the substituents stay `c`, since an aromatic N with two ring
 * bonds has nothing left to substitute.
 *
 * Counts are per distinct atom set - RDKit uniquifies matches - so a ring traversed in both
 * directions counts once, while two different ortho substituents count twice. That is what lets the
 * caller add an increment per occurrence.
 */
function ringRelations(count: SmartsCounter, a: string, b: string): Record<RingRelation, number> {
  return {
    ortho: count(`c1(${a})c(${b})[c,n][c,n][c,n][c,n]1`),
    meta: count(`c1(${a})[c,n]c(${b})[c,n][c,n][c,n]1`),
    para: count(`c1(${a})[c,n][c,n]c(${b})[c,n][c,n]1`),
  };
}

/**
 * The donors present on the molecule, after the medium has had its say.
 *
 * Protonation is handled here, once, instead of in each branch: in base a phenol IS a phenolate and
 * in acid an arylamine IS an anilinium, and both then flow through the same increment tables. That
 * is why 4-nitrophenol moves to roughly 400 nm in base without a special case for nitrophenols.
 */
function activeDonors(count: SmartsCounter, medium: ChromophoreMedium): SubstituentDef[] {
  const out: SubstituentDef[] = [];
  for (const d of DONORS) {
    if (medium === 'base' && d.key === 'OH') {
      // Phenols are deprotonated; the stronger O- donor takes their place.
      if (count(d.smarts) > 0) out.push({ ...DONORS.find((x) => x.key === 'O-')!, smarts: d.smarts, key: 'O-' });
      continue;
    }
    if (medium === 'acid' && (d.key === 'NH2' || d.key === 'NR2')) {
      // The nitrogen lone pair is tied up as the ammonium salt and no longer conjugates.
      continue;
    }
    if (count(d.smarts) > 0) out.push(d);
  }
  return out;
}

function presentAcceptors(count: SmartsCounter): SubstituentDef[] {
  return ACCEPTORS.filter((a) => count(a.smarts) > 0);
}

export interface PushPullInfo {
  /** Strongest conjugated (ortho or para) donor-acceptor pair, if any. */
  donor: SubstituentDef | null;
  acceptor: SubstituentDef | null;
  relation: RingRelation | null;
  strength: number;
  /** A donor and acceptor that are only meta to each other: no charge-transfer band. */
  crossConjugatedOnly: boolean;
}

function findPushPull(
  count: SmartsCounter,
  donors: SubstituentDef[],
  acceptors: SubstituentDef[]
): PushPullInfo {
  let best: PushPullInfo = {
    donor: null,
    acceptor: null,
    relation: null,
    strength: 0,
    crossConjugatedOnly: false,
  };
  let sawMetaPair = false;

  for (const d of donors) {
    for (const a of acceptors) {
      const rel = ringRelations(count, d.smarts, a.smarts);
      if (rel.para > 0 || rel.ortho > 0) {
        // Ortho pairs twist out of plane and lose some overlap.
        const relation: RingRelation = rel.para > 0 ? 'para' : 'ortho';
        const strength = d.donor * a.acceptor * (relation === 'para' ? 1 : 0.8);
        if (strength > best.strength) {
          best = { donor: d, acceptor: a, relation, strength, crossConjugatedOnly: false };
        }
      } else if (rel.meta > 0) {
        sawMetaPair = true;
      }
    }
  }

  if (!best.donor && sawMetaPair) best.crossConjugatedOnly = true;
  return best;
}

// ---------------------------------------------------------------------------
// Scott's rules: aryl aldehydes, ketones, acids and esters
// ---------------------------------------------------------------------------

interface ScottRow {
  key: string;
  smarts: string;
  ortho: number;
  meta: number;
  para: number;
}

/** Scott increments in nm, added to the parent value for the aryl carbonyl K-band. */
const SCOTT_ROWS: ScottRow[] = [
  { key: 'alkyl', smarts: '[CX4;!$(C=O)]', ortho: 3, meta: 3, para: 10 },
  { key: 'OH', smarts: '[OX2H1]', ortho: 7, meta: 7, para: 25 },
  { key: 'OR', smarts: '[OX2;H0]([#6;!$([CX3]=O)])', ortho: 7, meta: 7, para: 25 },
  { key: 'O-', smarts: '[OX1-]', ortho: 11, meta: 20, para: 78 },
  { key: 'Cl', smarts: '[Cl]', ortho: 0, meta: 0, para: 10 },
  { key: 'Br', smarts: '[Br]', ortho: 2, meta: 2, para: 15 },
  { key: 'NHAc', smarts: '[NX3;H1]([CX3]=O)', ortho: 20, meta: 20, para: 45 },
  { key: 'NH2', smarts: '[NX3;H2;!$(N-C=O);!$([N+])]', ortho: 13, meta: 13, para: 58 },
  { key: 'NR2', smarts: '[NX3;H1,H0;!$(N-C=O);!$(N=O);!$([N+]);!$(n)]', ortho: 20, meta: 20, para: 85 },
];

// A second carbon is required, so benzaldehyde falls through to the aldehyde parent while
// benzophenone - where both of the carbonyl's neighbours are aryl - is read as the ketone it is.
const ACYL_KETONE = '[CX3](=O)([#6])';
const ACYL_ALDEHYDE = '[CX3H1](=O)';
const ACYL_ESTER_ACID = '[CX3](=O)([OX2])';

/** Scott's parent values in ethanol: ArCOR 246, ArCHO 250, ArCO2H / ArCO2R 230. */
function scottAryLCarbonyl(
  count: SmartsCounter,
  medium: ChromophoreMedium
): { lambdaNm: number; appliedKeys: string[] } | null {
  let acyl: string;
  let kind: 'ketone' | 'aldehyde' | 'ester';
  if (count(`c${ACYL_KETONE}`) > 0) {
    acyl = ACYL_KETONE;
    kind = 'ketone';
  } else if (count(`c${ACYL_ALDEHYDE}`) > 0) {
    acyl = ACYL_ALDEHYDE;
    kind = 'aldehyde';
  } else if (count(`c${ACYL_ESTER_ACID}`) > 0) {
    acyl = ACYL_ESTER_ACID;
    kind = 'ester';
  } else {
    return null;
  }

  // Scott tabulated benzene. A carbonyl on a five-membered heteroarene sits far to the red of it -
  // thiophene-2-carboxaldehyde is 290 nm and furfural 277, against benzaldehyde's 250 - and on an
  // azine slightly to the red. Using the benzene parent everywhere put 5-formyl-2-thiophene at
  // 248 nm, under the 268 nm DMSO cutoff, so the well reported nothing worth monitoring.
  const onFiveRing = count(`[c;r5]${acyl}`) > 0 && count('[o,s,n;r5]') > 0;
  const onAzine = !onFiveRing && count(`[c;r6]${acyl}`) > 0 && count('[nX2;r6]') > 0;
  const PARENTS = {
    fiveRing: { ketone: 270, aldehyde: 285, ester: 250 },
    azine: { ketone: 258, aldehyde: 262, ester: 240 },
    benzene: { ketone: 246, aldehyde: 250, ester: 230 },
  };
  const base = (onFiveRing ? PARENTS.fiveRing : onAzine ? PARENTS.azine : PARENTS.benzene)[kind];

  let lambdaNm = base;
  const appliedKeys: string[] = [];
  for (const row of SCOTT_ROWS) {
    // The medium decides which row a hydroxyl or an amine belongs to, the same way it does for donors.
    if (medium === 'base' && row.key === 'OH') continue;
    if (medium !== 'base' && row.key === 'O-') continue;
    if (medium === 'acid' && (row.key === 'NH2' || row.key === 'NR2')) continue;
    const smarts = medium === 'base' && row.key === 'O-' ? '[OX2H1]' : row.smarts;
    const rel = ringRelations(count, smarts, acyl);
    // Every substituent contributes, not just the first one found. Scott's rules are additive, so
    // 2',4',6'-trihydroxyacetophenone is 246 + 7 + 7 + 25 = 285, not 246 + 25. Taking only the
    // best-placed one under-shifted every polysubstituted ring.
    const applied = rel.para * row.para + rel.ortho * row.ortho + rel.meta * row.meta;
    if (applied !== 0) {
      lambdaNm += applied;
      const where = [
        rel.para ? `${rel.para}x para` : '',
        rel.ortho ? `${rel.ortho}x ortho` : '',
        rel.meta ? `${rel.meta}x meta` : '',
      ]
        .filter(Boolean)
        .join(' + ');
      appliedKeys.push(`${row.key} ${where} +${applied}`);
    }
  }

  // A phenol read as a phenolate in base uses the O- row against the OH pattern.
  if (medium === 'base' && count('[OX2H1]') > 0) {
    const rel = ringRelations(count, '[OX2H1]', acyl);
    const row = SCOTT_ROWS.find((r) => r.key === 'O-')!;
    const applied = rel.para > 0 ? row.para : rel.ortho > 0 ? row.ortho : rel.meta > 0 ? row.meta : 0;
    if (applied) {
      lambdaNm += applied;
      appliedKeys.push(`phenolate +${applied}`);
    }
  }

  return { lambdaNm, appliedKeys };
}

// ---------------------------------------------------------------------------
// Nitroarenes
// ---------------------------------------------------------------------------

/**
 * Para-donor increments for the nitroarene charge-transfer band, read off the measured parents:
 * nitrobenzene 269, 4-nitrotoluene 285, 4-nitroanisole 302, 4-nitrophenol 317, 4-nitroaniline 380,
 * 4-nitro-N,N-dimethylaniline and 4-nitrophenolate near 400 (all in ethanol or water).
 *
 * Ortho pairs are taken at 0.75 of the para shift: the same donation, less of it, because the two
 * groups twist. Meta pairs get nothing here - they are cross-conjugated and keep the parent band.
 */
const NITRO_DONOR_SHIFT: Record<string, number> = {
  alkyl: 16,
  SR: 30,
  NHAc: 32,
  OR: 33,
  OH: 48,
  NH2: 111,
  NR2: 131,
  'O-': 131,
};

// ---------------------------------------------------------------------------
// Woodward-Fieser
// ---------------------------------------------------------------------------

/**
 * Longest run of conjugated C=C, counted by asking for ever longer alternating chains.
 * Returns 1 for an isolated alkene and 0 when there is none.
 */
function conjugatedAlkeneRun(count: SmartsCounter, max = 11): number {
  let n = 0;
  for (let k = 1; k <= max; k++) {
    const pattern = Array.from({ length: k }, () => '[CX3]=[CX3]').join('-');
    if (count(pattern) > 0) n = k;
    else break;
  }
  return n;
}

interface WfEnone {
  lambdaNm: number;
  epsilon: number;
  parts: string[];
}

/**
 * Woodward-Fieser for an alpha,beta-unsaturated carbonyl.
 *
 * Parent: 215 for an acyclic or six-ring enone, 202 for a five-ring enone, 210 for an enal, 195 for
 * an acid or ester. Then +10 alpha, +12 beta and +18 gamma or further for each carbon substituent,
 * +30 for each double bond extending the conjugation, +39 for a homoannular diene, +5 exocyclic,
 * and the oxygen, halogen, sulfur and nitrogen increments below.
 *
 * Only substituents OUTSIDE the ring are counted as carbon substituents, which is what the textbook
 * calculation does: cyclohex-2-enone is 215, not 227, even though its beta carbon has a ring
 * neighbour.
 */
function woodwardFieserEnone(count: SmartsCounter, solventCorrNm: number): WfEnone | null {
  const core = '[CX3]=[CX3]-[CX3]=O';
  if (count(core) === 0) return null;

  const isAldehyde = count('[CX3]=[CX3]-[CX3H1]=O') > 0;
  const isAcidEster = count('[CX3]=[CX3]-[CX3](=O)[OX2]') > 0;
  const inFiveRing = count('[CX3;R]1=[CX3;R][CX3;R](=O)[CX4;R][CX4;R]1') > 0;

  let lambdaNm = isAcidEster ? 195 : isAldehyde ? 210 : inFiveRing ? 202 : 215;
  const parts: string[] = [`parent ${lambdaNm}`];

  const alphaAlkyl = count('[CX4;!R;!$(C=O)]-[CX3](=[CX3])-[CX3]=O');
  const betaAlkyl = count('[CX4;!R;!$(C=O)]-[CX3]=[CX3]-[CX3]=O');
  if (alphaAlkyl > 0) {
    lambdaNm += 10 * alphaAlkyl;
    parts.push(`alpha alkyl +${10 * alphaAlkyl}`);
  }
  if (betaAlkyl > 0) {
    lambdaNm += 12 * betaAlkyl;
    parts.push(`beta alkyl +${12 * betaAlkyl}`);
  }

  const betaOR = count('[OX2;H0][#6]-[CX3]=[CX3]-[CX3]=O') + count('[OX2H1]-[CX3]=[CX3]-[CX3]=O');
  if (betaOR > 0) {
    lambdaNm += 30;
    parts.push('beta OR/OH +30');
  }
  const betaNR2 = count(`${AMINE_SMARTS}-[CX3]=[CX3]-[CX3]=O`);
  if (betaNR2 > 0) {
    lambdaNm += 95;
    parts.push('beta NR2 +95');
  }
  const betaSR = count('[SX2;!$(S=O)]-[CX3]=[CX3]-[CX3]=O');
  if (betaSR > 0) {
    lambdaNm += 85;
    parts.push('beta SR +85');
  }
  const betaHalide = count('[Cl]-[CX3]=[CX3]-[CX3]=O');
  if (betaHalide > 0) {
    lambdaNm += 12;
    parts.push('beta Cl +12');
  }

  // Each further conjugated double bond past the enone's own.
  const extendedDb = Math.max(0, conjugatedAlkeneRun(count) - 1);
  if (extendedDb > 0) {
    lambdaNm += 30 * extendedDb;
    parts.push(`extended conjugation +${30 * extendedDb}`);
  }

  const homoannular = count('[#6;R]1=[#6;R][#6;R]=[#6;R][#6;R][#6;R]1');
  if (homoannular > 0) {
    lambdaNm += 39;
    parts.push('homoannular diene +39');
  }

  const exocyclic = count('[CX3;R]=[CX3;!R]-[CX3]=O') + count('[CX3;!R]=[CX3;R]-[CX3]=O');
  if (exocyclic > 0) {
    lambdaNm += 5;
    parts.push('exocyclic C=C +5');
  }

  if (solventCorrNm !== 0) {
    lambdaNm += solventCorrNm;
    parts.push(`solvent ${solventCorrNm > 0 ? '+' : ''}${solventCorrNm}`);
  }

  // Intensity grows with the length of the conjugated system.
  const epsilon = Math.round(11000 + 5500 * extendedDb + (betaNR2 ? 6000 : 0));
  return { lambdaNm, epsilon, parts };
}

interface WfDiene {
  lambdaNm: number;
  epsilon: number;
  parts: string[];
  conjugatedDoubleBonds: number;
}

/**
 * Woodward-Fieser for a conjugated diene, and Fieser-Kuhn once the chain reaches five double bonds,
 * where the diene increments stop working:
 *
 *   lambda = 114 + 5M + n(48 - 1.7n) - 16.5 Rendo - 10 Rexo,  epsilon = 17400 n
 *
 * with n conjugated double bonds and M alkyl substituents on them. That is the formula that puts
 * beta-carotene at 453 nm.
 */
function woodwardFieserDiene(count: SmartsCounter): WfDiene | null {
  const n = conjugatedAlkeneRun(count);
  if (n < 2) return null;

  // Alkyl groups on the diene, at a terminal carbon and at an internal one. Both patterns are
  // needed: 2,3-dimethylbutadiene carries its methyls on the inner carbons, where a pattern that
  // only looks along the chain finds nothing.
  const alkylOnChain =
    count('[CX4;!$(C=O)]-[CX3]=[CX3]-[CX3]=[CX3]') +
    count('[CX4;!$(C=O)]-[CX3](=[CX3])-[CX3]=[CX3]');

  if (n >= 5) {
    // Fieser-Kuhn's M is every alkyl substituent on the conjugated system, which for a carotenoid
    // includes the gem-dimethyls one bond off the ring's own double bond. Rendo is the count of
    // rings whose double bond is part of the chain, Rexo the count of exocyclic ones.
    // Only acyclic carbons count: a ring CH2 is part of the ring system, not a substituent on it.
    const m =
      count('[CX4;!R;!$(C=O)]-[CX3]=[CX3]') + count('[CX4;!R;!$(C=O)]-[CX4;R]-[CX3;R]=[CX3;R]');
    const ringsEndo = count('[#6;R]=[#6;R]');
    const ringsExo = count('[CX3;R]=[CX3;!R]');
    const lambdaNm = Math.round(114 + 5 * m + n * (48 - 1.7 * n) - 16.5 * ringsEndo - 10 * ringsExo);
    return {
      lambdaNm,
      epsilon: Math.round(17400 * n),
      parts: [`Fieser-Kuhn n=${n}`, `M=${m}`, `Rendo=${ringsEndo}`, `Rexo=${ringsExo}`],
      conjugatedDoubleBonds: n,
    };
  }

  const homoannular = count('[#6;R]1=[#6;R][#6;R]=[#6;R][#6;R][#6;R]1') > 0;
  let lambdaNm = homoannular ? 253 : 217;
  const parts: string[] = [`parent ${lambdaNm}`];

  if (alkylOnChain > 0) {
    lambdaNm += 5 * alkylOnChain;
    parts.push(`alkyl +${5 * alkylOnChain}`);
  }
  const extending = Math.max(0, n - 2);
  if (extending > 0) {
    lambdaNm += 30 * extending;
    parts.push(`extended conjugation +${30 * extending}`);
  }
  const exocyclic = count('[CX3;R]=[CX3;!R]');
  if (exocyclic > 0) {
    lambdaNm += 5;
    parts.push('exocyclic C=C +5');
  }
  const etherOnChain = count('[OX2;H0][#6]-[CX3]=[CX3]-[CX3]=[CX3]');
  if (etherOnChain > 0) {
    lambdaNm += 6;
    parts.push('OR +6');
  }
  const amineOnChain = count(`${AMINE_SMARTS}-[CX3]=[CX3]-[CX3]=[CX3]`);
  if (amineOnChain > 0) {
    lambdaNm += 60;
    parts.push('NR2 +60');
  }

  return {
    lambdaNm,
    epsilon: Math.round(18500 + 7000 * extending),
    parts,
    conjugatedDoubleBonds: n,
  };
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

const band = (
  lambdaMaxNm: number,
  epsilonMax: number,
  fwhmNm: number,
  transition: UvTransition,
  label: string
): UvBand => ({ lambdaMaxNm, epsilonMax, fwhmNm, transition, label });

/**
 * Picks the dominant conjugated system, adds the bands of whatever else is in the molecule, and
 * returns the lot. `count` runs SMARTS against one already-parsed molecule.
 */
export function analyzeChromophores(
  count: SmartsCounter,
  options?: ChromophoreOptions
): ChromophoreResult {
  const medium: ChromophoreMedium = options?.medium || 'neutral';
  const polarity: SolventPolarity = options?.polarity || 'protic';
  const solventCorrNm = enoneSolventCorrection(options?.solventName, polarity);

  // Qualitative solvent shifts for everything the Woodward-Fieser table does not cover. These are
  // relative to ethanol, NOT absolute, because every parent value below was measured in ethanol or
  // water: a pi->pi* band moves blue on the way to a nonpolar solvent and an n->pi* band moves red.
  // Adding an absolute protic shift on top of an ethanol parent would just bias the whole table.
  const piShift = polarity === 'protic' ? 0 : polarity === 'aprotic-polar' ? -2 : -6;
  const nShift = polarity === 'protic' ? 0 : polarity === 'aprotic-polar' ? 5 : 11;

  const bands: UvBand[] = [];
  const notes: string[] = [];
  const used = new Set<string>();
  let chromophoreClass = 'Aliphatic / UV-silent';

  const aromaticAtoms = count('[a]');
  const hasArom = aromaticAtoms >= 5;
  const donors = activeDonors(count, medium);
  const acceptors = presentAcceptors(count);
  const pushPull = hasArom ? findPushPull(count, donors, acceptors) : null;

  if (medium === 'acid' && count(AMINE_SMARTS) > 0 && hasArom) {
    notes.push('Acidic medium protonates the amine, which breaks its conjugation with the ring.');
  }
  if (pushPull?.crossConjugatedOnly) {
    notes.push(
      'Donor and acceptor are meta to each other, so they are cross-conjugated: no charge-transfer band.'
    );
  }

  const donorKey = pushPull?.donor?.key;
  const strongestDonor = donors.reduce((best, d) => (d.donor > (best?.donor ?? 0) ? d : best), null as SubstituentDef | null);

  // --- Structural features, gathered once -----------------------------------
  const porphyrin = count('[nX2]1[cX3][cX3][cX3][cX3]1');
  const porphyrinCore = count('c1cc2cc3ccc(cc4ccc(cc5ccc(cc1n2)[nH]5)n4)[nH]3');
  const arylAzo = count('c-[NX2]=[NX2]-c');
  const aliphAzo = count('[#6]-[NX2]=[NX2]-[#6]');
  const azoxy = count('c-[NX2]=[NX3+]([O-])-c');
  const anthraquinone = count('O=[CX3]1c2ccccc2[CX3](=O)c2ccccc21');
  const naphthoquinone = count('O=[CX3]1[CX3]=[CX3][CX3](=O)c2ccccc21');
  const benzoquinone = count('O=[CX3]1[CX3]=[CX3][CX3](=O)[CX3]=[CX3]1');
  const nitrosoAryl = count('c-[NX2]=O');
  const nitrosoAlkyl = count('[CX4]-[NX2]=O');
  const nitrone = count('[CX3]=[NX3+][O-]');
  const arylAzide = count('c-[NX2]=[NX2+]=[NX1-]');
  const diazonium = count('c-[NX2+]#[NX1]');
  const diazo = count('[CX3]=[NX2+]=[NX1-]');
  const nOxide = count('[nX3+][O-]') + count('[NX4+][O-]');
  const pyrene = count('c1cc2ccc3cccc4ccc(c1)c2c34');
  const linearAcene3 = count('[c,n]1[c,n][c,n][c,n]2[c,n][c,n]3[c,n][c,n][c,n][c,n][c,n]3[c,n][c,n]2[c,n]1');
  const angularAcene3 = count('c1ccc2c(c1)ccc1ccccc12');
  const fusedBicyclic = count('[a]1[a][a][a]2[a]([a]1)[a][a][a][a]2');
  const fused56 = count('[a]1[a][a][a]2[a]([a]1)[n,o,s,c][a][a]2');
  const carbazole = count('c1ccc2c(c1)[nH]c1ccccc12');
  const biaryl = count('[a]1[a][a][a][a][a]1-[a]2[a][a][a][a][a]2');
  const stilbene = count('c-[CX3]=[CX3]-c');
  const chalcone = count('c-[CX3]=[CX3]-[CX3](=O)-c');
  const cinnamoyl = count('c-[CX3]=[CX3]-[CX3]=O');
  const arylideneDicyano = count('c-[CX3]=[CX3](-[CX2]#[NX1])-[CX2]#[NX1]');
  const arylVinylCn = count('c-[CX3]=[CX3]-[CX2]#[NX1]');
  const arylVinylNitro = count('c-[CX3]=[CX3]-[NX3+](=O)[O-]');
  const arylImineAryl = count('c-[CX3]=[NX2]-c');
  const arylHydrazone = count('c-[CX3]=[NX2]-[NX3]');
  const arylImine = count('c-[CX3]=[NX2]-[#6]');
  const flavone = count('O=c1cc(-c2ccccc2)oc2ccccc12');
  const chromone = count('O=c1ccoc2ccccc12');
  const coumarin = count('O=c1ccc2ccccc2o1') + count('O=C1C=Cc2ccccc2O1');
  const arylKetoneAld = count(`c${ACYL_KETONE}`) + count(`c${ACYL_ALDEHYDE}`);
  const arylEsterAcid = count(`c${ACYL_ESTER_ACID}`);
  const arylAmide = count('c-[CX3](=O)[NX3]');
  const arylNitro = count('c-[NX3+](=O)[O-]');
  const arylCyano = count('c-[CX2]#[NX1]');
  const arylSulfone = count('c-[SX4](=O)(=O)');
  const arylVinyl = count('c-[CX3]=[CX3]');
  const arylAlkyne = count('c-[CX2]#[CX2]');
  const arylAmine = count(`c${AMINE_SMARTS}`);
  const arylAmideN = count('c-[NX3][CX3]=O');
  const arylPhenol = count('c[OX2H1]');
  const arylEther = count('c[OX2;H0][#6]');
  const arylHalo = count('c[F,Cl,Br,I]');
  const pyridineN = count('[nX2]1[c,n][c,n][c,n][c,n][c,n]1');
  const hetero5 = count('[n,o,s]1[a][a][a][a]1');

  // Which heteroatoms the five-membered ring actually holds, and how many nitrogens the fused
  // six-ring holds. Both branches below used to hand every member of a family one parent value,
  // which is where the worst errors in this model were: a benzimidazole is not an indole and a
  // quinoline is not a naphthalene, but they were priced as if they were.
  // The other ring members are `[a]`, not `[c,n]`. A mixed ring would otherwise go unrecognised:
  // walking a furazan (c-n-o-n-c) or a thiazole (n-c-c-s-c) from its nitrogen runs straight into
  // the oxygen or sulfur, so both were being read as a plain furan or thiophene.
  const ringN2 = count('[nX2]'); // pyridine-type N (two ring bonds)
  const fiveRingNH = count('[nX3]1[a][a][a][a]1'); // pyrrole-type N
  const fiveRingN = count('[nX2]1[a][a][a][a]1'); // imine-type N in a five-ring
  const fiveRingO = count('[o]1[a][a][a][a]1');
  const fiveRingS = count('[s]1[a][a][a][a]1');
  // A carbonyl hung straight off an aromatic ring, which extends the ring's conjugation.
  const acylOnRing = count('c[CX3](=O)');
  // Aromatic lactams and thiolactams: pyridones, uracils, quinolones, thiouracils.
  const aromLactam = count('[OX1]=[c]');
  const aromThione = count('[SX1]=[c]');
  // Vicinal di- and tricarbonyls: glyoxals, alloxan, ninhydrin.
  const vicinalDicarbonyl = count('[CX3](=O)[CX3]=O');
  const anyAmideEster = count('[CX3](=O)[OX2,NX3]');
  const bithiophene = count('c1ccsc1-c1cccs1');
  const enaminone = count(`${AMINE_SMARTS}-[CX3]=[CX3]-[CX3]=O`);
  const thiocarbonyl = count('[CX3]=[SX1]');
  const aliphImine = count('[#6]-[CX3]=[NX2]-[#6]');
  const aliphAldKet = count('[CX4]-[CX3H1]=O') + count('[CX4]-[CX3](=O)-[CX4]');
  const aliphNitro = count('[CX4]-[NX3+](=O)[O-]');
  const aliphAcidEster = count('[CX4]-[CX3](=O)[OX2,NX3]');
  const isolatedCarbonyl = count('[CX3]=O');

  const wfEnone = woodwardFieserEnone(count, solventCorrNm);
  const wfDiene = woodwardFieserDiene(count);

  /**
   * Red shift of a conjugated band from the donor on the far end, when one is tabulated.
   *
   * A meta pair is not literally zero - the donor still perturbs the ring inductively - but it is a
   * small fraction of the para shift and carries none of the extra intensity, which is what sets
   * 3-nitroaniline apart from 4-nitroaniline.
   */
  const metaOnlyPair = (() => {
    if (pushPull?.donor || !donors.length || !acceptors.length) return null;
    for (const d of donors) {
      for (const a of acceptors) {
        if (ringRelations(count, d.smarts, a.smarts).meta > 0) return { donor: d, acceptor: a };
      }
    }
    return null;
  })();

  const nitroDonorShift = (): number => {
    if (metaOnlyPair && metaOnlyPair.acceptor.key === 'NO2') {
      return Math.round((NITRO_DONOR_SHIFT[metaOnlyPair.donor.key] ?? 0) * 0.2);
    }
    if (!pushPull?.donor || pushPull.acceptor?.key !== 'NO2') return 0;
    const tabulated = NITRO_DONOR_SHIFT[pushPull.donor.key] ?? 0;
    return Math.round(tabulated * (pushPull.relation === 'para' ? 1 : 0.75));
  };

  /** Generic conjugated shift for pairs no table covers, scaled off the nitro series. */
  const genericCtShift = (scale: number): number => {
    if (!pushPull?.donor || !pushPull.acceptor) return 0;
    const donorTabulated = NITRO_DONOR_SHIFT[pushPull.donor.key] ?? 20;
    return Math.round(donorTabulated * pushPull.acceptor.acceptor * scale);
  };

  // --- The dominant chromophore ---------------------------------------------
  if (porphyrinCore > 0 || porphyrin >= 4) {
    chromophoreClass = 'Porphyrin macrocycle';
    bands.push(band(412 + piShift, 450000, 18, 'pi-pi*', 'Soret band'));
    bands.push(band(515, 15000, 24, 'pi-pi*', 'Q band IV'));
    bands.push(band(550, 9000, 24, 'pi-pi*', 'Q band III'));
    bands.push(band(595, 6000, 26, 'pi-pi*', 'Q band II'));
    bands.push(band(650, 5000, 28, 'pi-pi*', 'Q band I'));
    used.add('aromatic');
    notes.push('The Soret band is intense enough that a porphyrin needs heavy dilution to read at all.');
  } else if (arylAzo > 0) {
    const shift = nitroDonorShift() || genericCtShift(0.9);
    const isPushPull = Boolean(pushPull?.donor);
    chromophoreClass = isPushPull ? 'Push-pull azobenzene dye' : 'Azobenzene / aryl azo';
    // Azobenzene itself: 320 (21000) pi->pi* and 443 (500) n->pi*.
    bands.push(
      band(
        320 + shift + piShift,
        Math.round(21000 + (pushPull?.strength ?? 0) * 8000),
        isPushPull ? 58 : 48,
        isPushPull ? 'ct' : 'pi-pi*',
        isPushPull ? 'Azo charge transfer' : 'Azo pi->pi*'
      )
    );
    bands.push(band(443 + nShift, 500, 62, 'n-pi*', 'Azo n->pi*'));
    bands.push(band(230, 11000, 28, 'pi-pi*', 'Phenyl E2'));
    used.add('aromatic');
    used.add('azo');
    if (donorKey) used.add(donorKey);
    if (pushPull?.acceptor) used.add(pushPull.acceptor.key);
  } else if (azoxy > 0) {
    chromophoreClass = 'Azoxybenzene';
    bands.push(band(323 + piShift, 15000, 50, 'pi-pi*', 'Azoxy pi->pi*'));
    bands.push(band(240, 10000, 28, 'pi-pi*', 'Phenyl E2'));
    used.add('aromatic');
  } else if (anthraquinone > 0) {
    chromophoreClass = 'Anthraquinone';
    bands.push(band(252, 45000, 24, 'pi-pi*', 'Anthraquinone S2'));
    bands.push(band(272, 18000, 26, 'pi-pi*', 'Anthraquinone S1'));
    bands.push(band(325 + piShift + genericCtShift(0.5), 4700, 46, 'pi-pi*', 'Quinonoid band'));
    used.add('aromatic');
    used.add('carbonyl');
  } else if (naphthoquinone > 0) {
    chromophoreClass = 'Naphthoquinone';
    bands.push(band(245, 19000, 24, 'pi-pi*', 'Naphthoquinone pi->pi*'));
    bands.push(band(257, 16000, 24, 'pi-pi*', 'Naphthoquinone pi->pi*'));
    bands.push(band(335 + piShift + genericCtShift(0.5), 3000, 48, 'pi-pi*', 'Quinonoid band'));
    used.add('aromatic');
    used.add('carbonyl');
  } else if (benzoquinone > 0) {
    chromophoreClass = 'Quinone (benzoquinone-type)';
    bands.push(band(242, 24000, 24, 'pi-pi*', 'Quinone pi->pi*'));
    bands.push(band(285, 300, 32, 'pi-pi*', 'Quinone pi->pi*'));
    bands.push(band(435 + nShift, 20, 60, 'n-pi*', 'Quinone n->pi*'));
    used.add('carbonyl');
    notes.push('The weak n->pi* band near 435 nm is what makes a quinone yellow.');
  } else if (nitrosoAryl > 0 || nitrosoAlkyl > 0) {
    chromophoreClass = nitrosoAryl > 0 ? 'Nitrosoarene' : 'Nitrosoalkane';
    if (nitrosoAryl > 0) bands.push(band(305 + piShift, 6000, 40, 'pi-pi*', 'Nitroso pi->pi*'));
    // The n->pi* of a nitroso group sits in the red, which is why these are green or blue.
    bands.push(band(nitrosoAryl > 0 ? 750 : 665, nitrosoAryl > 0 ? 45 : 20, 70, 'n-pi*', 'Nitroso n->pi*'));
    used.add('aromatic');
    notes.push('Nitroso compounds absorb in the red, so they look green or blue to the eye.');
  } else if (wfDiene && wfDiene.conjugatedDoubleBonds >= 5) {
    chromophoreClass = `Polyene (${wfDiene.conjugatedDoubleBonds} conjugated C=C)`;
    bands.push(band(wfDiene.lambdaNm, wfDiene.epsilon, 46, 'pi-pi*', 'Polyene pi->pi*'));
    notes.push(`Fieser-Kuhn: ${wfDiene.parts.join(', ')}.`);
    used.add('alkene');
  } else if (arylideneDicyano > 0) {
    // Knoevenagel adducts of malononitrile: two acceptors on one alkene carbon.
    chromophoreClass = 'Arylidene malononitrile (Knoevenagel adduct)';
    const shift = genericCtShift(1.1);
    bands.push(band(310 + shift + piShift, 24000, 46, pushPull?.donor ? 'ct' : 'pi-pi*', 'Arylidene CT band'));
    bands.push(band(228, 10000, 26, 'pi-pi*', 'Aryl E2'));
    used.add('aromatic');
    used.add('nitrile');
    if (donorKey) used.add(donorKey);
  } else if (chalcone > 0) {
    chromophoreClass = pushPull?.donor ? 'Push-pull chalcone' : 'Chalcone (Ar-CH=CH-CO-Ar)';
    bands.push(band(232, 11000, 30, 'pi-pi*', 'Aryl pi->pi*'));
    bands.push(
      band(
        308 + genericCtShift(0.85) + piShift + (medium === 'acid' ? 18 : 0),
        22000,
        50,
        pushPull?.donor ? 'ct' : 'pi-pi*',
        'Chalcone conjugated band'
      )
    );
    used.add('aromatic');
    used.add('carbonyl');
    used.add('alkene');
    if (donorKey) used.add(donorKey);
  } else if (arylVinylNitro > 0) {
    chromophoreClass = 'beta-Nitrostyrene';
    bands.push(band(230, 9500, 28, 'pi-pi*', 'Aryl pi->pi*'));
    bands.push(band(312 + genericCtShift(0.8) + piShift, 17500, 48, 'ct', 'Nitrostyrene CT band'));
    used.add('aromatic');
    used.add('alkene');
    used.add('NO2');
  } else if (cinnamoyl > 0 || arylVinylCn > 0) {
    chromophoreClass = cinnamoyl > 0 ? 'Cinnamoyl / aryl enone' : 'Cinnamonitrile';
    bands.push(band(222, 11000, 26, 'pi-pi*', 'Aryl E2'));
    bands.push(
      band(
        286 + genericCtShift(0.8) + piShift,
        21000,
        44,
        pushPull?.donor ? 'ct' : 'pi-pi*',
        'Conjugated pi->pi*'
      )
    );
    used.add('aromatic');
    used.add('alkene');
    used.add('carbonyl');
    if (donorKey) used.add(donorKey);
  } else if (stilbene > 0) {
    chromophoreClass = pushPull?.donor ? 'Push-pull stilbene' : 'Stilbene / diaryl alkene';
    bands.push(band(228, 14000, 28, 'pi-pi*', 'Aryl E2'));
    // trans-Stilbene: 295 and 308 nm in ethanol.
    bands.push(
      band(
        300 + genericCtShift(0.8) + piShift,
        25000,
        46,
        pushPull?.donor ? 'ct' : 'pi-pi*',
        'Stilbene pi->pi*'
      )
    );
    used.add('aromatic');
    used.add('alkene');
    if (donorKey) used.add(donorKey);
  } else if (nitrone > 0) {
    chromophoreClass = 'Nitrone (C=N+-O-)';
    bands.push(band(294 + piShift, 17000, 42, 'pi-pi*', 'Nitrone pi->pi*'));
    used.add('aromatic');
  } else if (arylImineAryl > 0 || arylHydrazone > 0) {
    chromophoreClass = arylHydrazone > 0 ? 'Aryl hydrazone' : 'Diaryl Schiff base (Ar-CH=N-Ar)';
    const acidShift = medium === 'acid' ? 24 : 0;
    bands.push(band(248, 13500, 34, 'pi-pi*', 'Imine K-band'));
    bands.push(
      band(
        315 + genericCtShift(0.7) + acidShift + piShift,
        14500,
        48,
        pushPull?.donor || acidShift ? 'ct' : 'pi-pi*',
        acidShift ? 'Protonated iminium band' : 'Conjugated C=N pi->pi*'
      )
    );
    if (acidShift) notes.push('Acid protonates the C=N, which moves the main band to the red.');
    used.add('aromatic');
    used.add('imine');
    if (donorKey) used.add(donorKey);
  } else if (arylImine > 0) {
    chromophoreClass = 'Aryl imine (Ar-CH=N-R)';
    const acidShift = medium === 'acid' ? 18 : 0;
    bands.push(band(248 + genericCtShift(0.5) + acidShift + piShift, 15000, 34, 'pi-pi*', 'Aryl imine pi->pi*'));
    bands.push(band(286, 2800, 36, 'pi-pi*', 'B-band'));
    used.add('aromatic');
    used.add('imine');
  } else if (flavone > 0) {
    chromophoreClass = 'Flavone';
    bands.push(band(250, 20000, 26, 'pi-pi*', 'Flavone band II'));
    bands.push(band(305 + genericCtShift(0.6) + piShift, 16000, 44, 'pi-pi*', 'Flavone band I'));
    used.add('aromatic');
    used.add('carbonyl');
  } else if (chromone > 0 || coumarin > 0) {
    chromophoreClass = chromone > 0 ? 'Chromone' : 'Coumarin';
    bands.push(band(276, 11000, 30, 'pi-pi*', 'Benzopyrone pi->pi*'));
    bands.push(
      band(
        310 + genericCtShift(0.75) + piShift,
        10500,
        44,
        pushPull?.donor ? 'ct' : 'pi-pi*',
        'Benzopyrone S1'
      )
    );
    used.add('aromatic');
    used.add('carbonyl');
    if (donorKey) used.add(donorKey);
  } else if (pyrene > 0) {
    chromophoreClass = 'Pyrene (peri-fused polyaromatic)';
    bands.push(band(240, 88000, 20, 'pi-pi*', 'Pyrene S3'));
    bands.push(band(272, 54000, 22, 'pi-pi*', 'Pyrene S2'));
    bands.push(band(334 + piShift, 55000, 26, 'pi-pi*', 'Pyrene S1'));
    used.add('aromatic');
  } else if (linearAcene3 > 0) {
    // Linear three-ring acenes run much redder than the angular isomers: anthracene 356 / 375,
    // phenanthrene 293. Keeping them apart is the whole reason both patterns are here.
    chromophoreClass = 'Linear polyacene (anthracene / acridine-type)';
    const shift = genericCtShift(0.5);
    bands.push(band(252, 180000, 22, 'pi-pi*', 'Acene S2'));
    bands.push(band(356 + shift + piShift, 8000, 24, 'pi-pi*', 'Acene S1'));
    bands.push(band(375 + shift + piShift, 7000, 24, 'pi-pi*', 'Acene S1 vibronic'));
    used.add('aromatic');
  } else if (angularAcene3 > 0 || carbazole > 0) {
    chromophoreClass = carbazole > 0 ? 'Carbazole' : 'Angular polyaromatic (phenanthrene-type)';
    if (carbazole > 0) {
      bands.push(band(293, 18000, 22, 'pi-pi*', 'Carbazole S2'));
      bands.push(band(323 + piShift, 3500, 22, 'pi-pi*', 'Carbazole S1'));
      bands.push(band(337 + piShift, 3400, 20, 'pi-pi*', 'Carbazole S1 vibronic'));
    } else {
      bands.push(band(251, 65000, 20, 'pi-pi*', 'Phenanthrene S2'));
      bands.push(band(293 + piShift, 13000, 24, 'pi-pi*', 'Phenanthrene S1'));
      bands.push(band(330 + piShift, 250, 26, 'pi-pi*', 'Phenanthrene Lb'));
    }
    used.add('aromatic');
  } else if (fusedBicyclic > 0) {
    // One parent per ring system, because they are not interchangeable:
    //   naphthalene  221 (133000), 275 (5600), 286 (9300), 312 (280)
    //   quinoline    226 (35500),  270 (3500), 299 (3900), 313 (2750)
    //   quinoxaline  238 (38000),  315 (6500)
    // Quinoline's main band is about a quarter of naphthalene's. Pricing every fused bicyclic at
    // naphthalene's 133000 made a quinoline read four times too strong and sent the dilution with it.
    const shift = genericCtShift(0.6);
    const sh = (f: number) => Math.round(shift * f);
    if (ringN2 >= 2) {
      chromophoreClass = 'Quinoxaline / diazanaphthalene';
      bands.push(band(238 + sh(0.3), 38000, 24, 'pi-pi*', 'Diazine Bb band'));
      bands.push(band(315 + shift + piShift, 6500, 36, 'pi-pi*', 'Diazine Lb band'));
    } else if (ringN2 === 1) {
      chromophoreClass = 'Quinoline / bicyclic N-heterocycle';
      bands.push(band(226 + sh(0.3), 35500, 24, 'pi-pi*', 'Quinoline Bb band'));
      bands.push(band(270 + sh(0.5) + piShift, 3500, 30, 'pi-pi*', 'Quinoline La band'));
      bands.push(band(299 + sh(0.8) + piShift, 3900, 32, 'pi-pi*', 'Quinoline Lb band'));
      bands.push(band(313 + shift + piShift, 2750, 34, 'pi-pi*', 'Quinoline Lb vibronic'));
    } else {
      chromophoreClass = 'Naphthalene / fused bicyclic';
      bands.push(band(221 + sh(0.3), 133000, 22, 'pi-pi*', 'Naphthalene Bb band'));
      bands.push(band(286 + sh(0.6) + piShift, 9300, 32, 'pi-pi*', 'Naphthalene La band'));
      bands.push(band(312 + shift + piShift, 280, 36, 'pi-pi*', 'Naphthalene Lb band'));
    }
    if (acylOnRing > 0) {
      // A carbonyl on the ring extends the conjugation and adds a band well to the red.
      bands.push(band(330 + shift + piShift, 9000, 42, 'pi-pi*', 'Aroyl conjugation band'));
      used.add('carbonyl');
    }
    used.add('aromatic');
    if (donorKey) used.add(donorKey);
  } else if (bithiophene > 0) {
    chromophoreClass = 'Oligothiophene';
    bands.push(band(302 + piShift, 12600, 40, 'pi-pi*', 'Thiophene-thiophene pi->pi*'));
    used.add('aromatic');
  } else if (fused56 > 0) {
    // Again, one parent per ring system:
    //   indole         220 (35000), 280 (5600)
    //   benzimidazole  244 (6300),  274 (5200)   - and indazole, benzotriazole, imidazopyridazine
    //   benzofuran     244 (11000), 277 (2900)
    //   benzothiazole  252 (8000),  285 (2000)   - and benzothiophene
    //   purine         263 (8000)                - adenine and guanine sit near here
    // Indole was the only one of these the old single parent described. A benzimidazole priced at
    // indole's 35000 is about five times too strong.
    const shift = genericCtShift(0.4);
    if (pyridineN > 0) {
      // Nitrogen in the six-ring as well: a purine or an azaindolizine, not a benzazole.
      chromophoreClass = 'Purine / azafused bicyclic';
      bands.push(band(263 + shift + piShift, 8000, 30, 'pi-pi*', 'Purine pi->pi*'));
      bands.push(band(205, 20000, 22, 'pi-pi*', 'Purine far-UV band'));
    } else if (fiveRingS > 0) {
      chromophoreClass = 'Benzothiazole / benzothiophene';
      bands.push(band(252, 8000, 26, 'pi-pi*', 'Benzothiazole S2'));
      bands.push(band(285 + shift + piShift, 2000, 32, 'pi-pi*', 'Benzothiazole S1'));
    } else if (fiveRingO > 0) {
      chromophoreClass = 'Benzofuran';
      bands.push(band(244, 11000, 24, 'pi-pi*', 'Benzofuran S2'));
      bands.push(band(277 + shift + piShift, 2900, 30, 'pi-pi*', 'Benzofuran S1'));
    } else if (fiveRingN > 0) {
      // Two or more nitrogens in the five-ring: benzimidazole, indazole, benzotriazole.
      chromophoreClass = 'Benzimidazole / indazole / benzotriazole';
      bands.push(band(250, 6300, 26, 'pi-pi*', 'Benzazole S2'));
      bands.push(band(277 + shift + piShift, 5200, 30, 'pi-pi*', 'Benzazole S1'));
    } else {
      chromophoreClass = 'Indole';
      bands.push(band(220, 35000, 24, 'pi-pi*', 'Indole S2'));
      bands.push(band(280 + shift + piShift, 5600, 32, 'pi-pi*', 'Indole S1'));
    }
    if (acylOnRing > 0) {
      // An acyl group on the ring is conjugated into it. A 3-acylindole, or a tetrahydrocarbazolone,
      // carries a band past 300 nm that the bare-ring parent knows nothing about - and in DMSO that
      // is the only band above the solvent cutoff, so losing it loses the whole well.
      chromophoreClass = `Acyl ${chromophoreClass.toLowerCase()}`;
      bands.push(band(245 + shift, 12000, 30, 'pi-pi*', 'Acyl heteroarene K-band'));
      bands.push(band(318 + shift + piShift, 9000, 44, 'pi-pi*', 'Acyl conjugation band'));
      used.add('carbonyl');
    }
    used.add('aromatic');
    if (donorKey) used.add(donorKey);
  } else if (arylNitro > 0) {
    // Nitrobenzene 269; the donor increments are read off the measured 4-substituted parents.
    const shift = nitroDonorShift();
    const isCt = shift >= 30;
    chromophoreClass = isCt
      ? `Push-pull nitroarene (${pushPull?.donor?.label} ${pushPull?.relation})`
      : 'Nitroarene';
    bands.push(band(228, 8500, 28, 'pi-pi*', 'Aryl E2'));
    bands.push(
      band(
        269 + shift + piShift,
        Math.round(7800 + (isCt ? 6000 : 0)),
        isCt ? 54 : 40,
        isCt ? 'ct' : 'pi-pi*',
        isCt ? 'Nitro charge transfer' : 'Nitroarene pi->pi*'
      )
    );
    used.add('aromatic');
    used.add('NO2');
    if (donorKey) used.add(donorKey);
    if (medium === 'base' && arylPhenol > 0) {
      notes.push('Base deprotonates the nitrophenol, which is what turns the solution bright yellow.');
    }
  } else if (arylKetoneAld > 0 || arylEsterAcid > 0) {
    const scott = scottAryLCarbonyl(count, medium);
    const isAldehyde = count(`c${ACYL_ALDEHYDE}`) > 0 && count(`c${ACYL_KETONE}`) === 0;
    chromophoreClass = pushPull?.donor
      ? 'Donor-substituted aryl carbonyl'
      : arylEsterAcid > 0 && arylKetoneAld === 0
      ? 'Benzoate / benzoic acid'
      : isAldehyde
      ? 'Aryl aldehyde'
      : 'Aryl ketone';
    const kBand = scott ? scott.lambdaNm + piShift : 246 + piShift;
    bands.push(band(kBand, Math.round(13000 + (pushPull?.strength ?? 0) * 6000), 32, pushPull?.donor ? 'ct' : 'pi-pi*', 'Aryl C=O K-band'));
    bands.push(band(Math.max(kBand + 12, 278), 1600, 34, 'pi-pi*', 'B-band'));
    bands.push(band(325 + nShift, 65, 40, 'n-pi*', 'Carbonyl n->pi*'));
    if (scott && scott.appliedKeys.length) {
      notes.push(`Scott's rules: ${scott.appliedKeys.join(', ')}.`);
    }
    used.add('aromatic');
    used.add('carbonyl');
    if (donorKey) used.add(donorKey);
  } else if (arylAmide > 0 || arylCyano > 0) {
    chromophoreClass = arylAmide > 0 ? 'Benzamide' : 'Benzonitrile';
    const shift = genericCtShift(0.75);
    bands.push(band(224 + shift + piShift, 12000, 28, 'pi-pi*', 'Aryl K-band'));
    bands.push(band(271 + Math.round(shift * 0.6), 1200, 30, 'pi-pi*', 'Aryl B-band'));
    used.add('aromatic');
    used.add('nitrile');
    if (donorKey) used.add(donorKey);
  } else if (biaryl > 0) {
    chromophoreClass = 'Biaryl / biphenyl';
    const shift = genericCtShift(0.6);
    bands.push(band(250 + shift + piShift, 16500, 38, pushPull?.donor ? 'ct' : 'pi-pi*', 'Biaryl conjugation band'));
    used.add('aromatic');
  } else if (arylVinyl > 0 || arylAlkyne > 0) {
    chromophoreClass = arylAlkyne > 0 ? 'Aryl alkyne' : 'Styrene / aryl alkene';
    const shift = genericCtShift(0.6);
    bands.push(band(248 + shift + piShift, 14500, 32, 'pi-pi*', 'Conjugated aryl pi->pi*'));
    bands.push(band(282, 1100, 30, 'pi-pi*', 'B-band'));
    used.add('aromatic');
    used.add('alkene');
  } else if (arylSulfone > 0 || arylAzide > 0 || diazonium > 0 || (nOxide > 0 && hasArom)) {
    if (arylAzide > 0) {
      chromophoreClass = 'Aryl azide';
      bands.push(band(250 + piShift, 15000, 30, 'pi-pi*', 'Azide pi->pi*'));
      bands.push(band(290, 1200, 34, 'n-pi*', 'Azide n->pi*'));
    } else if (diazonium > 0) {
      chromophoreClass = 'Aryl diazonium';
      bands.push(band(262 + genericCtShift(0.9) + piShift, 11000, 34, 'ct', 'Diazonium band'));
      bands.push(band(370, 400, 46, 'n-pi*', 'Diazonium n->pi*'));
    } else if (nOxide > 0) {
      chromophoreClass = 'Aromatic N-oxide';
      bands.push(band(255 + piShift, 10000, 30, 'pi-pi*', 'N-oxide pi->pi*'));
      bands.push(band(280, 2000, 32, 'pi-pi*', 'N-oxide B-band'));
    } else {
      chromophoreClass = 'Aryl sulfone';
      bands.push(band(217 + genericCtShift(0.7) + piShift, 9000, 26, 'pi-pi*', 'Aryl sulfone E2'));
      bands.push(band(264, 800, 28, 'pi-pi*', 'B-band'));
    }
    used.add('aromatic');
  } else if (aromThione > 0) {
    // An aromatic thione absorbs far to the red of the oxo compound it is drawn like: the C=S
    // n->pi* and pi->pi* both drop. 2-Thiouracil is 275 (15900) and 2-mercaptobenzothiazole 325.
    // These used to fall through to whichever ring branch matched and were reported 80-100 nm too
    // blue - bismuthiol came back as a plain azole at 230 nm.
    chromophoreClass = aromThione >= 2 ? 'Aromatic dithione' : 'Aromatic thione / thiolactam';
    bands.push(band(aromThione >= 2 ? 335 : 300, aromThione >= 2 ? 18000 : 15000, 40, 'pi-pi*', 'Thione pi->pi*'));
    bands.push(band(400 + nShift, 300, 56, 'n-pi*', 'Thione n->pi*'));
    used.add('aromatic');
    notes.push('Thiones absorb much further to the red than the corresponding carbonyl.');
  } else if (aromLactam > 0) {
    // Aromatic lactams: 2-pyridone 226 (6300) / 293 (5900), uracil 258 (8200), 2-quinolone 270/325.
    // Written as `O=c1...`, the carbonyl carbon is aromatic, so none of the aliphatic or aryl
    // carbonyl patterns see it. A uracil was coming back as "Benzene / alkylarene" at 204 nm.
    const shift = genericCtShift(0.6);
    const fused = fusedBicyclic > 0 || fused56 > 0;
    if (fused) {
      chromophoreClass = 'Quinolone / benzolactam';
      bands.push(band(270 + Math.round(shift * 0.5), 9000, 30, 'pi-pi*', 'Lactam K-band'));
      bands.push(band(325 + shift + piShift, 6000, 40, 'pi-pi*', 'Lactam S1'));
    } else if (aromLactam >= 2) {
      chromophoreClass = 'Uracil / cyclic diimide';
      bands.push(band(258 + shift + piShift, 8200, 30, 'pi-pi*', 'Uracil pi->pi*'));
    } else {
      chromophoreClass = 'Pyridone / aromatic lactam';
      bands.push(band(226 + Math.round(shift * 0.4), 6300, 26, 'pi-pi*', 'Pyridone K-band'));
      bands.push(band(293 + shift + piShift, 5900, 36, 'pi-pi*', 'Pyridone S1'));
    }
    used.add('aromatic');
    used.add('carbonyl');
    if (donorKey) used.add(donorKey);
  } else if (hasArom && thiocarbonyl > 0) {
    // Aryl thioketones and dithioesters are coloured: thiobenzophenone is blue, aryl dithioesters
    // red to pink. The thiocarbonyl branch sat below the aromatic ones, so these were reported as
    // plain benzene and came out colourless.
    chromophoreClass = 'Aryl thiocarbonyl / dithioester';
    bands.push(band(302 + piShift, 9500, 40, 'pi-pi*', 'Aryl C=S pi->pi*'));
    bands.push(band(480 + nShift, 90, 70, 'n-pi*', 'C=S n->pi*'));
    used.add('aromatic');
    used.add('carbonyl');
    notes.push('Aryl thiocarbonyls absorb in the visible, which is why they are coloured.');
  } else if (hasArom && pyridineN > 0) {
    // Pyridine: 251 (2000) and a weak n->pi* near 270 that protonation removes.
    chromophoreClass = 'Pyridine / N-heteroarene';
    const shift = genericCtShift(0.6) + (medium === 'acid' ? 6 : 0);
    bands.push(band(251 + shift + piShift, Math.round(2000 + (pushPull?.strength ?? 0) * 6000), 28, 'pi-pi*', 'Heteroarene pi->pi*'));
    used.add('aromatic');
  } else if (hasArom && hetero5 > 0) {
    // Measured parents, which differ by 30 nm and a factor of four across the family:
    //   pyrrole   210 (15000)    furan     200 (10000)    thiophene 231 (7100)
    //   imidazole 206 (5500)     pyrazole  210 (3500)     thiazole  233 (3900)
    //   oxazole / isoxazole / furazan ~211 (4000)
    // One number for all of them put pyrrole 20 nm too red at a third of its intensity.
    const shift = genericCtShift(0.5);
    if (fiveRingS > 0) {
      if (fiveRingN > 0) {
        chromophoreClass = 'Thiazole / isothiazole';
        bands.push(band(233 + shift + piShift, 3900, 28, 'pi-pi*', 'Thiazole pi->pi*'));
      } else {
        chromophoreClass = 'Thiophene';
        bands.push(band(231 + shift + piShift, 7100, 28, 'pi-pi*', 'Thiophene pi->pi*'));
      }
    } else if (fiveRingO > 0) {
      if (fiveRingN > 0) {
        chromophoreClass = 'Oxazole / isoxazole / furazan';
        bands.push(band(211 + shift + piShift, 4000, 26, 'pi-pi*', 'Azole pi->pi*'));
      } else {
        chromophoreClass = 'Furan';
        bands.push(band(200 + shift + piShift, 10000, 24, 'pi-pi*', 'Furan pi->pi*'));
      }
    } else if (fiveRingN > 0) {
      // Two or more ring nitrogens: imidazole, pyrazole, triazole, tetrazole.
      chromophoreClass = 'Imidazole / pyrazole / triazole';
      bands.push(band(208 + shift + piShift, 4500, 26, 'pi-pi*', 'Azole pi->pi*'));
    } else {
      chromophoreClass = 'Pyrrole';
      bands.push(band(210 + shift + piShift, 15000, 26, 'pi-pi*', 'Pyrrole pi->pi*'));
    }
    if (acylOnRing > 0) {
      bands.push(band(285 + shift + piShift, 11000, 36, 'pi-pi*', 'Acyl heteroarene band'));
      used.add('carbonyl');
    }
    used.add('aromatic');
    if (donorKey) used.add(donorKey);
  } else if (hasArom) {
    // Monosubstituted benzene parents, measured: PhH 204/254, PhMe 207/261, PhOH 211/270,
    // PhO- 235/287, PhNH2 230/280, PhNH3+ 203/254, PhOMe 217/269.
    const protonatedAmine = medium === 'acid' && count(AMINE_SMARTS) > 0;
    if (strongestDonor?.key === 'NR2' || strongestDonor?.key === 'NH2') {
      chromophoreClass = 'Aniline / arylamine';
      bands.push(band(230 + piShift, 8600, 26, 'pi-pi*', 'Aniline E2'));
      bands.push(band(280 + piShift, 1430, 30, 'pi-pi*', 'Aniline B-band'));
      used.add(strongestDonor.key);
    } else if (strongestDonor?.key === 'O-') {
      chromophoreClass = 'Phenolate anion';
      bands.push(band(235 + piShift, 9400, 24, 'pi-pi*', 'Phenolate E2'));
      bands.push(band(287 + piShift, 2600, 28, 'pi-pi*', 'Phenolate B-band'));
      notes.push('Base deprotonates the phenol, moving the B-band from about 270 to 287 nm.');
      used.add('O-');
    } else if (protonatedAmine && arylAmine > 0) {
      chromophoreClass = 'Anilinium (protonated)';
      bands.push(band(203, 7400, 22, 'pi-pi*', 'Anilinium E2'));
      bands.push(band(254, 240, 24, 'pi-pi*', 'Anilinium B-band'));
    } else if (arylPhenol > 0) {
      chromophoreClass = 'Phenol';
      bands.push(band(211 + piShift, 6200, 24, 'pi-pi*', 'Phenol E2'));
      bands.push(band(270 + piShift, 1450, 28, 'pi-pi*', 'Phenol B-band'));
      used.add('OH');
    } else if (arylEther > 0) {
      chromophoreClass = 'Anisole / aryl ether';
      bands.push(band(217 + piShift, 6400, 24, 'pi-pi*', 'Anisole E2'));
      bands.push(band(269 + piShift, 1500, 28, 'pi-pi*', 'Anisole B-band'));
      used.add('OR');
    } else if (arylAmideN > 0) {
      chromophoreClass = 'Acetanilide / N-aryl amide';
      bands.push(band(242 + piShift, 13500, 28, 'pi-pi*', 'Acetanilide pi->pi*'));
      bands.push(band(280, 750, 26, 'pi-pi*', 'B-band'));
      used.add('NHAc');
    } else {
      chromophoreClass = 'Benzene / alkylarene';
      const haloShift = Math.min(12, arylHalo * 4);
      const alkylShift = count('c[CX4]') > 0 ? 3 : 0;
      bands.push(band(204 + haloShift + alkylShift, 7400, 22, 'pi-pi*', 'Benzene E2'));
      bands.push(band(254 + haloShift + alkylShift * 2, 220, 24, 'pi-pi*', 'Benzene B-band'));
    }
    used.add('aromatic');
  } else if (enaminone > 0) {
    chromophoreClass = 'Enaminone (N-C=C-C=O)';
    bands.push(band(292 + piShift, 18000, 42, 'ct', 'Enaminone push-pull'));
    used.add('carbonyl');
    used.add('alkene');
  } else if (wfEnone) {
    chromophoreClass = 'Conjugated enone / enal';
    bands.push(band(wfEnone.lambdaNm, wfEnone.epsilon, 32, 'pi-pi*', 'Enone pi->pi*'));
    bands.push(band(320 + nShift, 70, 42, 'n-pi*', 'Enone n->pi*'));
    notes.push(`Woodward-Fieser: ${wfEnone.parts.join(', ')}.`);
    used.add('carbonyl');
    used.add('alkene');
  } else if (wfDiene) {
    chromophoreClass = wfDiene.conjugatedDoubleBonds >= 3 ? 'Conjugated polyene' : 'Conjugated diene';
    bands.push(band(wfDiene.lambdaNm + piShift, wfDiene.epsilon, 30, 'pi-pi*', 'Diene pi->pi*'));
    notes.push(`Woodward-Fieser: ${wfDiene.parts.join(', ')}.`);
    used.add('alkene');
  } else if (thiocarbonyl > 0) {
    chromophoreClass = 'Thiocarbonyl (C=S)';
    bands.push(band(245, 11000, 30, 'pi-pi*', 'C=S pi->pi*'));
    bands.push(band(335 + nShift, 120, 44, 'n-pi*', 'C=S n->pi*'));
    used.add('carbonyl');
  } else if (aliphAzo > 0) {
    chromophoreClass = 'Aliphatic azo';
    bands.push(band(350 + nShift, 25, 45, 'n-pi*', 'Azo n->pi*'));
  } else if (diazo > 0) {
    chromophoreClass = 'Diazo compound';
    bands.push(band(250, 8000, 30, 'pi-pi*', 'Diazo pi->pi*'));
    bands.push(band(410 + nShift, 15, 56, 'n-pi*', 'Diazo n->pi*'));
    notes.push('The weak band past 400 nm is why diazo compounds are yellow.');
  } else if (vicinalDicarbonyl > 0) {
    // Vicinal di- and tricarbonyls: biacetyl is yellow from an n->pi* near 417 nm, glyoxal likewise.
    // Alloxan has no sp3 carbon at all, so every aliphatic carbonyl pattern (each of which demanded
    // a [CX4] neighbour) missed it and a tricarbonyl was reported as UV-silent.
    chromophoreClass = vicinalDicarbonyl >= 2 ? 'Vicinal polycarbonyl' : 'Vicinal dicarbonyl';
    bands.push(band(255 + piShift, 5000, 30, 'pi-pi*', 'Dicarbonyl pi->pi*'));
    bands.push(band(420 + nShift, 20, 60, 'n-pi*', 'Dicarbonyl n->pi*'));
    used.add('carbonyl');
    notes.push('The weak band past 400 nm is why vicinal dicarbonyls look yellow.');
  } else if (aliphImine > 0) {
    chromophoreClass = 'Aliphatic imine';
    bands.push(band(235, 160, 30, 'n-pi*', 'C=N n->pi*'));
    used.add('imine');
  } else if (aliphAldKet > 0) {
    chromophoreClass = 'Aliphatic aldehyde / ketone';
    bands.push(band(278 + nShift, 22, 38, 'n-pi*', 'Carbonyl n->pi*'));
    notes.push('Very weak absorption (epsilon about 20), so this is effectively UV-transparent.');
    used.add('carbonyl');
  } else if (aliphNitro > 0) {
    chromophoreClass = 'Nitroalkane';
    bands.push(band(275, 25, 38, 'n-pi*', 'Nitro n->pi*'));
    used.add('NO2');
  } else if (nOxide > 0) {
    chromophoreClass = 'Amine N-oxide';
    bands.push(band(240, 3500, 28, 'n-pi*', 'N-oxide n->pi*'));
  } else if (aliphAcidEster > 0 || anyAmideEster > 0) {
    // anyAmideEster drops the [CX4] neighbour the narrower pattern insisted on, so imides and ureas
    // whose carbonyls touch only nitrogen are no longer mistaken for transparent.
    chromophoreClass = 'Aliphatic acid / ester / amide';
    bands.push(band(208, 65, 22, 'n-pi*', 'Carboxyl n->pi*'));
    notes.push('No useful chromophore above 225 nm.');
    used.add('carbonyl');
  } else {
    notes.push('No conjugated chromophore above 210 nm (UV-silent).');
  }

  // --- What the dominant chromophore did not account for ---------------------
  //
  // A molecule is not one chromophore. Anything independent that is still unclaimed adds its own
  // bands, which is the difference between a ketone on an indole being invisible and being the
  // 280 nm shoulder it really is.

  if (!used.has('carbonyl') && isolatedCarbonyl > 0 && bands.length > 0) {
    bands.push(band(280 + nShift, 25, 38, 'n-pi*', 'Isolated carbonyl n->pi*'));
    notes.push('A carbonyl outside the main conjugated system adds its own weak n->pi* band.');
  }

  if (vicinalDicarbonyl > 0 && chromophoreClass.indexOf('icarbonyl') < 0 && bands.length > 0) {
    // Phenylglyoxal is an aryl ketone by the dominant chromophore and still yellow, because the
    // second carbonyl next door carries its own n->pi* into the visible.
    bands.push(band(420 + nShift, 20, 60, 'n-pi*', 'Vicinal dicarbonyl n->pi*'));
    notes.push('An adjacent second carbonyl adds a weak visible band, so this looks yellow.');
  }

  if (!used.has('NO2') && arylNitro > 0 && bands.length > 0) {
    bands.push(band(269 + piShift, 7800, 40, 'pi-pi*', 'Nitroarene pi->pi*'));
    notes.push('A nitro group outside the main conjugated system absorbs on its own near 270 nm.');
  }

  if (!used.has('aromatic') && hasArom && bands.length > 0) {
    bands.push(band(204, 7400, 22, 'pi-pi*', 'Benzene E2'));
    bands.push(band(254, 220, 24, 'pi-pi*', 'Benzene B-band'));
  }

  if (!used.has('nitrile') && !used.has('aromatic') && count('[CX4][CX2]#[NX1]') > 0 && bands.length > 0) {
    // Alkyl nitriles are transparent above 200 nm; nothing to add, kept as a reminder of why.
    notes.push('The alkyl nitrile is transparent above 200 nm.');
  }

  return { chromophoreClass, bands, notes };
}

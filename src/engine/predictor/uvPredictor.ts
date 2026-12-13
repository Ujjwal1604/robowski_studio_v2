// Robowski Studio - RDKit Chromophore & Beer-Lambert Plate UV-Vis Prediction Engine
import { RunResult, RunRow, RunState } from '../../types';
import { countSubstruct } from './molQueries';
import { extractWellForPrediction } from './plateBridge';
import { MediumMode, WellPredictionResult } from './types';

export interface UvBand {
  lambdaMaxNm: number;
  epsilonMax: number; // M^-1 cm^-1
  fwhmNm: number;
  transition: 'pi-pi*' | 'n-pi*' | 'ct';
  label: string;
}

export interface PredictedUvProfile {
  smiles: string;
  chromophoreClass: string;
  uvActive: boolean;
  bands: UvBand[];
  primaryLambdaNm: number | null;
  primaryEpsilon: number;
  visibleColorHint: string | null;
  notes: string[];
  /** True when estimated via empirical chromophore rules (false if backed by a measured reference). */
  isEmpirical: boolean;
}

export interface SolventUvCutoff {
  solvent: string;
  cutoffNm: number;
  polarity: 'protic' | 'aprotic-polar' | 'nonpolar';
  note: string;
}

export const UV_PRED_MIN_NM = 200;
export const UV_PRED_MAX_NM = 700;
export const UV_PRED_STEP_NM = 2;

export const UV_PRED_WAVELENGTHS: number[] = (() => {
  const arr: number[] = [];
  for (let wl = UV_PRED_MIN_NM; wl <= UV_PRED_MAX_NM; wl += UV_PRED_STEP_NM) {
    arr.push(wl);
  }
  return arr;
})();

const SOLVENT_CUTOFF_TABLE: Array<{ match: RegExp; info: SolventUvCutoff }> = [
  { match: /\b(water|h2o|aqueous|buffer)\b/i, info: { solvent: 'Water', cutoffNm: 190, polarity: 'protic', note: 'Transparent across full UV-Vis (≥ 190 nm)' } },
  { match: /\b(mecn|acn|acetonitrile)\b/i, info: { solvent: 'Acetonitrile', cutoffNm: 190, polarity: 'aprotic-polar', note: 'Excellent far-UV transparency (≥ 190 nm)' } },
  { match: /\b(hexane|hexanes|heptane|cyclohexane)\b/i, info: { solvent: 'Hexane', cutoffNm: 195, polarity: 'nonpolar', note: 'Nonpolar far-UV transparent (≥ 195 nm)' } },
  { match: /\b(etoh|ethanol)\b/i, info: { solvent: 'Ethanol', cutoffNm: 205, polarity: 'protic', note: 'Clean UV window above 205 nm' } },
  { match: /\b(meoh|methanol)\b/i, info: { solvent: 'Methanol', cutoffNm: 205, polarity: 'protic', note: 'Clean UV window above 205 nm' } },
  { match: /\b(ipa|isopropanol|2-propanol)\b/i, info: { solvent: 'Isopropanol', cutoffNm: 205, polarity: 'protic', note: 'Clean UV window above 205 nm' } },
  { match: /\b(thf|tetrahydrofuran)\b/i, info: { solvent: 'THF', cutoffNm: 212, polarity: 'aprotic-polar', note: 'UV cutoff at 212 nm (watch BHT stabilizer at 278 nm)' } },
  { match: /\b(dioxane|1,4-dioxane)\b/i, info: { solvent: '1,4-Dioxane', cutoffNm: 215, polarity: 'nonpolar', note: 'UV cutoff at 215 nm' } },
  { match: /\b(dcm|ch2cl2|dichloromethane)\b/i, info: { solvent: 'DCM', cutoffNm: 233, polarity: 'aprotic-polar', note: 'Opaque below 233 nm' } },
  { match: /\b(chcl3|chloroform)\b/i, info: { solvent: 'Chloroform', cutoffNm: 245, polarity: 'nonpolar', note: 'Opaque below 245 nm' } },
  { match: /\b(etoac|ethyl\s*acetate)\b/i, info: { solvent: 'Ethyl Acetate', cutoffNm: 256, polarity: 'aprotic-polar', note: 'Carbonyl cutoff blocks < 256 nm' } },
  { match: /\b(dmso|dimethyl\s*sulfoxide)\b/i, info: { solvent: 'DMSO', cutoffNm: 268, polarity: 'aprotic-polar', note: 'Strong UV cutoff below 268 nm — monitor ≥ 280 nm' } },
  { match: /\b(dmf|dimethylformamide|dmac|nmp)\b/i, info: { solvent: 'DMF / DMAc', cutoffNm: 270, polarity: 'aprotic-polar', note: 'Amide cutoff blocks < 270 nm — monitor ≥ 285 nm' } },
  { match: /\b(toluene|benzene|xylene)\b/i, info: { solvent: 'Toluene', cutoffNm: 284, polarity: 'nonpolar', note: 'Aromatic solvent blocks < 284 nm' } },
  { match: /\b(pyridine)\b/i, info: { solvent: 'Pyridine', cutoffNm: 305, polarity: 'aprotic-polar', note: 'Strong aromatic cutoff < 305 nm' } },
  { match: /\b(acetone)\b/i, info: { solvent: 'Acetone', cutoffNm: 330, polarity: 'aprotic-polar', note: 'Ketone n→π* cutoff blocks < 330 nm' } },
];

export function getSolventUvCutoff(solventName?: string): SolventUvCutoff {
  const raw = (solventName || '').trim();
  for (const row of SOLVENT_CUTOFF_TABLE) {
    if (row.match.test(raw)) return row.info;
  }
  return {
    solvent: raw || 'Ethanol',
    cutoffNm: 210,
    polarity: 'protic',
    note: 'Default organic solvent UV cutoff (~210 nm)',
  };
}

/**
 * Evaluates a realistic slightly asymmetric log-normal / Gaussian electronic absorption band.
 * Electronic transitions skew slightly toward shorter wavelengths (higher energy vibronic tail).
 */
export function evalElectronicBand(
  wlNm: number,
  lambdaMaxNm: number,
  epsilonMax: number,
  fwhmNm: number
): number {
  if (!(epsilonMax > 0) || !(fwhmNm > 0)) return 0;
  // Slightly narrower on red edge, broader vibronic tail on blue edge
  const sigmaBlue = (fwhmNm * 0.56) / 1.17741;
  const sigmaRed = (fwhmNm * 0.44) / 1.17741;
  const diff = wlNm - lambdaMaxNm;
  const sigma = diff < 0 ? sigmaBlue : sigmaRed;
  const z = diff / Math.max(sigma, 4);
  if (Math.abs(z) > 5.5) return 0;
  return epsilonMax * Math.exp(-0.5 * z * z);
}

/** Evaluates total molar absorptivity ε(λ) [M^-1 cm^-1] across a wavelength grid. */
export function synthesizeEpsilonSpectrum(
  bands: UvBand[],
  wavelengths: number[] = UV_PRED_WAVELENGTHS
): number[] {
  const out = new Array<number>(wavelengths.length).fill(0);
  if (!bands.length) return out;
  for (let i = 0; i < wavelengths.length; i++) {
    const wl = wavelengths[i];
    let sum = 0;
    for (let b = 0; b < bands.length; b++) {
      const band = bands[b];
      sum += evalElectronicBand(wl, band.lambdaMaxNm, band.epsilonMax, band.fwhmNm);
    }
    out[i] = sum;
  }
  return out;
}

/** Approximate complementary visible color cue for bands absorbing above 395 nm. */
function visibleColorFromLambda(lambdaNm: number | null, eps: number): string | null {
  if (lambdaNm == null || eps < 150 || lambdaNm < 395) return null;
  if (lambdaNm < 435) return 'Pale yellow / yellow';
  if (lambdaNm < 480) return 'Yellow–orange';
  if (lambdaNm < 520) return 'Orange–red';
  if (lambdaNm < 570) return 'Red / magenta';
  if (lambdaNm < 620) return 'Violet / blue';
  return 'Blue–green';
}

const profileCache = new WeakMap<object, Map<string, PredictedUvProfile>>();

function fallbackHeuristicProfile(smiles: string, solventInfo: SolventUvCutoff): PredictedUvProfile {
  const s = (smiles || '').trim();
  const hasArom = /[cnos]/.test(s) && /c1|n1/.test(s);
  const hasNitro = /\[N\+\]\(=O\)\[O-\]|N\(=O\)=O/.test(s);
  const hasAzo = /N=N/.test(s);
  const hasConjEnone = /C=CC=O|C=C\(.*\)C=O/.test(s);
  const hasCarbonyl = /C=O/.test(s);

  const bands: UvBand[] = [];
  let chromophoreClass = 'Aliphatic / UV-weak';
  const notes: string[] = ['Estimated from SMILES heuristic (RDKit initializing)'];

  if (hasAzo && hasArom) {
    chromophoreClass = 'Aromatic azo chromophore';
    bands.push({ lambdaMaxNm: 335, epsilonMax: 18000, fwhmNm: 55, transition: 'pi-pi*', label: 'Azo π→π*' });
    bands.push({ lambdaMaxNm: 445, epsilonMax: 900, fwhmNm: 65, transition: 'n-pi*', label: 'Azo n→π*' });
  } else if (hasArom && hasNitro) {
    chromophoreClass = 'Nitroarene';
    bands.push({ lambdaMaxNm: 268, epsilonMax: 8500, fwhmNm: 42, transition: 'pi-pi*', label: 'Nitroarene π→π*' });
    if (/N|O/.test(s.replace(/\[N\+\]\(=O\)\[O-\]/g, ''))) {
      bands.push({ lambdaMaxNm: 345, epsilonMax: 11000, fwhmNm: 56, transition: 'ct', label: 'Push–pull CT' });
    }
  } else if (hasArom) {
    chromophoreClass = 'Aromatic chromophore';
    const shift = solventInfo.polarity === 'protic' ? 2 : 0;
    bands.push({ lambdaMaxNm: 215 + shift, epsilonMax: 8500, fwhmNm: 26, transition: 'pi-pi*', label: 'Aromatic E2' });
    bands.push({ lambdaMaxNm: 262 + shift, epsilonMax: 1400, fwhmNm: 30, transition: 'pi-pi*', label: 'Aromatic B-band' });
  } else if (hasConjEnone) {
    chromophoreClass = 'Conjugated enone';
    bands.push({ lambdaMaxNm: 228, epsilonMax: 11500, fwhmNm: 32, transition: 'pi-pi*', label: 'Enone π→π*' });
    bands.push({ lambdaMaxNm: 315, epsilonMax: 75, fwhmNm: 44, transition: 'n-pi*', label: 'Enone n→π*' });
  } else if (hasCarbonyl) {
    chromophoreClass = 'Isolated carbonyl';
    bands.push({ lambdaMaxNm: 278, epsilonMax: 25, fwhmNm: 38, transition: 'n-pi*', label: 'Carbonyl n→π*' });
  }

  const longest = bands.length
    ? [...bands].sort((a, b) => (b.epsilonMax >= 500 ? b.lambdaMaxNm : 0) - (a.epsilonMax >= 500 ? a.lambdaMaxNm : 0))[0]
    : null;

  return {
    smiles: s,
    chromophoreClass,
    uvActive: bands.some((b) => b.epsilonMax >= 200 && b.lambdaMaxNm >= 215),
    bands,
    primaryLambdaNm: longest ? Math.round(longest.lambdaMaxNm) : null,
    primaryEpsilon: longest ? Math.round(longest.epsilonMax) : 0,
    visibleColorHint: longest ? visibleColorFromLambda(longest.lambdaMaxNm, longest.epsilonMax) : null,
    notes,
    isEmpirical: true,
  };
}

/**
 * Predicts electronic absorption bands (λ_max, ε, FWHM) for a molecule using RDKit SMARTS
 * chromophore classification + Woodward-Fieser / Scott / push-pull substituent shift rules.
 */
export function predictMoleculeUvProfile(
  rdkit: any,
  smiles: string,
  options?: { solvent?: string; medium?: MediumMode }
): PredictedUvProfile {
  const clean = (smiles || '').trim();
  const solventInfo = getSolventUvCutoff(options?.solvent);
  const medium: MediumMode = options?.medium || 'neutral';

  if (!clean) {
    return {
      smiles: '',
      chromophoreClass: 'No SMILES provided',
      uvActive: false,
      bands: [],
      primaryLambdaNm: null,
      primaryEpsilon: 0,
      visibleColorHint: null,
      notes: ['Add a SMILES string in Setup to predict UV-Vis absorption.'],
      isEmpirical: true,
    };
  }

  if (!rdkit || typeof rdkit.get_mol !== 'function') {
    return fallbackHeuristicProfile(clean, solventInfo);
  }

  const cacheKey = `${clean}|${solventInfo.polarity}|${medium}`;
  let map = profileCache.get(rdkit);
  if (!map) {
    map = new Map();
    profileCache.set(rdkit, map);
  }
  const hit = map.get(cacheKey);
  if (hit) return hit;

  const q = (sma: string) => countSubstruct(rdkit, clean, sma);

  const aromAtoms = q('[a]');
  const hasArom = aromAtoms >= 5;
  const fusedBicyclic = q('[a]1[a][a][a]2[a]([a]1)[a][a][a][a]2'); // naphthalene/quinoline/quinoxaline
  const fusedTricyclic = q('[a]1[a][a][a]2[a]([a]1)[a][a]3[a][a][a][a][a]3[a]2'); // anthracene/acridine/phenazine
  const fused56 = q('[a]1[a][a][a]2[a]([a]1)[n,o,s,c][a][a]2'); // indole/benzimidazole/benzothiazole/benzofuran
  const biaryl = q('[a]1[a][a][a][a][a]1-[a]2[a][a][a][a][a]2');

  // Conjugated extended systems
  const arylAzo = q('c-[NX2]=[NX2]-c');
  const aliphAzo = q('[#6]-[NX2]=[NX2]-[#6]');
  const stilbene = q('c-[CX3]=[CX3]-c');
  const chalcone = q('c-[CX3]=[CX3]-[CX3](=O)-c');
  const cinnamoyl = q('c-[CX3]=[CX3]-[CX3]=O');
  const arylVinylCn = q('c-[CX3]=[CX3]-C#N');
  const arylVinylNitro = q('c-[CX3]=[CX3]-[NX3+](=O)[O-]');
  const arylImineAryl = q('c-[CX3]=[NX2]-c');
  const arylHydrazone = q('c-[CX3]=[NX2]-[NX3]');
  const arylImine = q('c-[CX3]=[NX2]-[#6]');
  const arylKetoneAld = q('c-[CX3H1]=O') + q('c-[CX3](=O)-[#6]');
  const arylEsterAcid = q('c-[CX3](=O)[OX2]');
  const arylAmide = q('c-[CX3](=O)[NX3]');
  const arylNitro = q('c-[NX3+](=O)[O-]');
  const arylCyano = q('c-C#N');
  const arylVinyl = q('c-[CX3]=[CX3]');
  const arylAlkyne = q('c-[CX2]#[CX2]');

  // Auxochromes on aromatic rings (EDGs)
  const arylAmine = q('c-[NX3;H2,H1,H0;!$(N=O);!$(N-C=O);!$(N-S=O)]');
  const arylAmideN = q('c-[NX3]-[CX3]=O'); // acetanilide-type
  const arylPhenol = q('c-[OX2H1]');
  const arylEther = q('c-[OX2][#6]');
  const arylThio = q('c-[SX2]');
  const arylHalo = q('c-[F,Cl,Br,I]');
  const pyridineN = q('[nX2]1[c,n][c,n][c,n][c,n][c,n]1');
  const hetero5 = q('[n,o,s]1[a][a][a][a]1');
  const coumarinLike = q('O=c1ccc2ccccc2o1') + q('O=c1cc[nH,o]c2ccccc12');

  // Non-aromatic conjugated & isolated chromophores
  const conjEnone = q('[CX3]=[CX3]-[CX3]=O');
  const conjDiene = q('[CX3]=[CX3]-[CX3]=[CX3]');
  const conjTriene = q('[CX3]=[CX3]-[CX3]=[CX3]-[CX3]=[CX3]');
  const enamineOrEnaminone = q('[NX3]-[CX3]=[CX3]-[CX3]=O');
  const aliphImine = q('[#6]-[CX3]=[NX2]-[#6]');
  const aliphAldKet = q('[CX4]-[CX3H1]=O') + q('[CX4]-[CX3](=O)-[CX4]');
  const aliphNitro = q('[CX4]-[NX3+](=O)[O-]');
  const aliphAcidEster = q('[CX4]-[CX3](=O)[OX2,NX3]');
  const thiocarbonyl = q('[CX3]=[SX1]');

  const edgStrength =
    (arylAmine > 0 ? (medium === 'acid' ? 0.15 : 1.0) : 0) +
    (arylPhenol > 0 ? (medium === 'base' ? 1.15 : 0.65) : 0) +
    (arylEther > 0 ? 0.45 : 0) +
    (arylAmideN > 0 ? 0.4 : 0) +
    (arylThio > 0 ? 0.5 : 0);

  const ewgStrength =
    (arylNitro > 0 ? 1.0 : 0) +
    (arylKetoneAld > 0 ? 0.7 : 0) +
    (arylCyano > 0 ? 0.55 : 0) +
    (arylEsterAcid > 0 ? 0.5 : 0) +
    (arylImine > 0 || arylImineAryl > 0 ? 0.65 : 0);

  const isPushPull = hasArom && edgStrength >= 0.45 && ewgStrength >= 0.5;
  const solvPiShift = solventInfo.polarity === 'protic' ? 4 : solventInfo.polarity === 'aprotic-polar' ? 2 : -2;
  const solvNShift = solventInfo.polarity === 'protic' ? -8 : solventInfo.polarity === 'aprotic-polar' ? -3 : 3;

  const bands: UvBand[] = [];
  const notes: string[] = [];
  let chromophoreClass = 'Aliphatic / UV-silent';

  // Priority classification of primary π-system + additive auxochrome/push-pull shifts
  if (arylAzo > 0) {
    chromophoreClass = isPushPull ? 'Push–pull azobenzene dye' : 'Azobenzene / aryl azo';
    const ctShift = Math.round(edgStrength * 65 + ewgStrength * 22);
    bands.push({
      lambdaMaxNm: 320 + ctShift + solvPiShift,
      epsilonMax: Math.round(19000 + edgStrength * 9000),
      fwhmNm: 58,
      transition: isPushPull ? 'ct' : 'pi-pi*',
      label: isPushPull ? 'Azo CT π→π*' : 'Azo π→π*',
    });
    bands.push({
      lambdaMaxNm: 440 + Math.round(edgStrength * 20) + solvNShift,
      epsilonMax: 900,
      fwhmNm: 62,
      transition: 'n-pi*',
      label: 'Azo n→π*',
    });
    bands.push({ lambdaMaxNm: 230, epsilonMax: 11000, fwhmNm: 28, transition: 'pi-pi*', label: 'Phenyl E2' });
  } else if (fusedTricyclic > 0) {
    chromophoreClass = 'Fused tricyclic polyaromatic (anthracene/acridine-type)';
    const shift = Math.round(edgStrength * 22 + ewgStrength * 18);
    bands.push({ lambdaMaxNm: 254 + Math.round(shift * 0.4), epsilonMax: 45000, fwhmNm: 26, transition: 'pi-pi*', label: 'Polyaromatic S2' });
    bands.push({ lambdaMaxNm: 368 + shift + solvPiShift, epsilonMax: 8500, fwhmNm: 46, transition: 'pi-pi*', label: 'Polyaromatic S1' });
  } else if (chalcone > 0) {
    chromophoreClass = isPushPull ? 'Push–pull chalcone / diaryl enone' : 'Chalcone (Ar–CH=CH–CO–Ar)';
    const shift = Math.round(edgStrength * 45 + (medium === 'acid' ? 18 : 0));
    bands.push({ lambdaMaxNm: 232, epsilonMax: 11000, fwhmNm: 30, transition: 'pi-pi*', label: 'Aryl π→π*' });
    bands.push({
      lambdaMaxNm: 312 + shift + solvPiShift,
      epsilonMax: 22000,
      fwhmNm: 50,
      transition: isPushPull ? 'ct' : 'pi-pi*',
      label: 'Chalcone conjugated band',
    });
  } else if (arylVinylNitro > 0) {
    chromophoreClass = 'β-Nitrostyrene / conjugated nitroalkene';
    const shift = Math.round(edgStrength * 52);
    bands.push({ lambdaMaxNm: 230, epsilonMax: 9500, fwhmNm: 28, transition: 'pi-pi*', label: 'Aryl π→π*' });
    bands.push({
      lambdaMaxNm: 312 + shift + solvPiShift,
      epsilonMax: 17500,
      fwhmNm: 48,
      transition: 'ct',
      label: 'Nitrostyrene CT band',
    });
  } else if (cinnamoyl > 0 || arylVinylCn > 0) {
    chromophoreClass = cinnamoyl > 0 ? 'Cinnamoyl / aryl enone' : 'Cinnamonitrile / aryl vinyl nitrile';
    const shift = Math.round(edgStrength * 42);
    bands.push({ lambdaMaxNm: 222, epsilonMax: 11000, fwhmNm: 26, transition: 'pi-pi*', label: 'Aryl E2' });
    bands.push({
      lambdaMaxNm: 286 + shift + solvPiShift,
      epsilonMax: 21000,
      fwhmNm: 44,
      transition: isPushPull ? 'ct' : 'pi-pi*',
      label: 'Conjugated π→π*',
    });
  } else if (stilbene > 0) {
    chromophoreClass = isPushPull ? 'Push–pull stilbene' : 'Stilbene / diaryl alkene';
    const shift = Math.round(edgStrength * 38 + ewgStrength * 30);
    bands.push({ lambdaMaxNm: 228, epsilonMax: 14000, fwhmNm: 28, transition: 'pi-pi*', label: 'Aryl E2' });
    bands.push({
      lambdaMaxNm: 305 + shift + solvPiShift,
      epsilonMax: 25000,
      fwhmNm: 46,
      transition: isPushPull ? 'ct' : 'pi-pi*',
      label: 'Stilbene π→π*',
    });
  } else if (arylImineAryl > 0 || arylHydrazone > 0) {
    chromophoreClass =
      arylHydrazone > 0 ? 'Aryl hydrazone (Ar–CH=N–N)' : 'Diaryl Schiff base / imine (Ar–CH=N–Ar)';
    const acidShift = medium === 'acid' ? 24 : 0;
    const shift = Math.round(edgStrength * 36 + ewgStrength * 20 + acidShift);
    bands.push({ lambdaMaxNm: 248 + Math.round(shift * 0.25), epsilonMax: 13500, fwhmNm: 34, transition: 'pi-pi*', label: 'Imine K-band' });
    bands.push({
      lambdaMaxNm: 315 + shift + solvPiShift,
      epsilonMax: 14500,
      fwhmNm: 48,
      transition: isPushPull || acidShift > 0 ? 'ct' : 'pi-pi*',
      label: acidShift > 0 ? 'Protonated iminium band' : 'Conjugated C=N π→π*',
    });
    if (acidShift > 0) notes.push('Acidic medium protonates C=N, red-shifting the main absorption band.');
  } else if (arylImine > 0) {
    chromophoreClass = 'Aryl imine (Ar–CH=N–R)';
    const acidShift = medium === 'acid' ? 18 : 0;
    const shift = Math.round(edgStrength * 30 + acidShift);
    bands.push({ lambdaMaxNm: 248 + shift + solvPiShift, epsilonMax: 15000, fwhmNm: 34, transition: 'pi-pi*', label: 'Aryl imine π→π*' });
    bands.push({ lambdaMaxNm: 286 + Math.round(shift * 0.8), epsilonMax: 2800, fwhmNm: 36, transition: 'pi-pi*', label: 'B-band' });
  } else if (coumarinLike > 0) {
    chromophoreClass = 'Coumarin / quinolone heterocycle';
    const shift = Math.round(edgStrength * 45);
    bands.push({ lambdaMaxNm: 276, epsilonMax: 11000, fwhmNm: 30, transition: 'pi-pi*', label: 'Benzopyrone π→π*' });
    bands.push({ lambdaMaxNm: 318 + shift + solvPiShift, epsilonMax: 10500, fwhmNm: 44, transition: isPushPull ? 'ct' : 'pi-pi*', label: 'Coumarin S1' });
  } else if (fusedBicyclic > 0) {
    chromophoreClass = pyridineN > 0 ? 'Quinoline / bicyclic N-heterocycle' : 'Naphthalene / fused bicyclic aromatic';
    const shift = Math.round(edgStrength * 28 + ewgStrength * 24);
    bands.push({ lambdaMaxNm: 224 + Math.round(shift * 0.3), epsilonMax: 42000, fwhmNm: 22, transition: 'pi-pi*', label: 'Bicyclic Bb band' });
    bands.push({ lambdaMaxNm: 282 + Math.round(shift * 0.6) + solvPiShift, epsilonMax: 6800, fwhmNm: 36, transition: 'pi-pi*', label: 'Bicyclic La band' });
    bands.push({ lambdaMaxNm: 314 + shift + solvPiShift, epsilonMax: 3200, fwhmNm: 38, transition: 'pi-pi*', label: 'Bicyclic Lb band' });
  } else if (fused56 > 0) {
    chromophoreClass = 'Indole / benzazole (5,6-fused heterocycle)';
    const shift = Math.round(edgStrength * 18 + ewgStrength * 22);
    bands.push({ lambdaMaxNm: 222 + Math.round(shift * 0.3), epsilonMax: 28000, fwhmNm: 24, transition: 'pi-pi*', label: 'Indole/benzazole S2' });
    bands.push({ lambdaMaxNm: 280 + shift + solvPiShift, epsilonMax: 6500, fwhmNm: 34, transition: 'pi-pi*', label: 'Indole/benzazole S1' });
  } else if (arylNitro > 0) {
    chromophoreClass = isPushPull
      ? medium === 'base' && arylPhenol > 0
        ? 'Nitrophenolate (base-shifted push–pull)'
        : 'Push–pull nitroarene (nitroaniline / nitrophenol)'
      : 'Nitroarene';
    const basePhenolShift = medium === 'base' && arylPhenol > 0 ? 55 : 0;
    const ctShift = Math.round(edgStrength * 62 + basePhenolShift);
    bands.push({ lambdaMaxNm: 228, epsilonMax: 8500, fwhmNm: 28, transition: 'pi-pi*', label: 'Aryl E2' });
    bands.push({
      lambdaMaxNm: 266 + ctShift + solvPiShift,
      epsilonMax: Math.round(8800 + (isPushPull ? 5500 : 0) + (basePhenolShift > 0 ? 4500 : 0)),
      fwhmNm: isPushPull ? 54 : 40,
      transition: isPushPull ? 'ct' : 'pi-pi*',
      label: isPushPull ? 'Nitro push–pull CT' : 'Nitroarene π→π*',
    });
    if (basePhenolShift > 0) notes.push('Basic medium deprotonates nitrophenol, strongly red-shifting to ~395–405 nm (bright yellow).');
  } else if (biaryl > 0) {
    chromophoreClass = 'Biaryl / biphenyl system';
    const shift = Math.round(edgStrength * 26 + ewgStrength * 24);
    bands.push({ lambdaMaxNm: 254 + shift + solvPiShift, epsilonMax: 16500, fwhmNm: 38, transition: isPushPull ? 'ct' : 'pi-pi*', label: 'Biaryl conjugation band' });
    if (isPushPull) {
      bands.push({ lambdaMaxNm: 312 + Math.round(shift * 0.5) + solvPiShift, epsilonMax: 9000, fwhmNm: 46, transition: 'ct', label: 'Biaryl CT band' });
    }
  } else if (arylKetoneAld > 0) {
    // Scott's empirical rules for aryl carbonyls
    chromophoreClass = isPushPull ? 'Donor-substituted aryl carbonyl' : 'Aryl aldehyde / ketone';
    const shift = Math.round(edgStrength * 44 + arylHalo * 6);
    bands.push({
      lambdaMaxNm: 246 + shift + solvPiShift,
      epsilonMax: Math.round(13000 + edgStrength * 4500),
      fwhmNm: 32,
      transition: isPushPull ? 'ct' : 'pi-pi*',
      label: 'Aryl C=O K-band',
    });
    bands.push({ lambdaMaxNm: 282 + Math.round(shift * 0.65), epsilonMax: 1600, fwhmNm: 34, transition: 'pi-pi*', label: 'B-band' });
    bands.push({ lambdaMaxNm: 325 + solvNShift, epsilonMax: 65, fwhmNm: 40, transition: 'n-pi*', label: 'Carbonyl n→π*' });
  } else if (arylEsterAcid > 0 || arylAmide > 0 || arylCyano > 0) {
    chromophoreClass =
      arylAmide > 0 ? 'Benzamide / aryl amide' : arylCyano > 0 ? 'Benzonitrile' : 'Benzoate / benzoic acid';
    const shift = Math.round(edgStrength * 34 + arylHalo * 5);
    bands.push({ lambdaMaxNm: 228 + shift + solvPiShift, epsilonMax: 12000, fwhmNm: 28, transition: 'pi-pi*', label: 'Aryl K-band' });
    bands.push({ lambdaMaxNm: 274 + Math.round(shift * 0.6), epsilonMax: 1200, fwhmNm: 30, transition: 'pi-pi*', label: 'Aryl B-band' });
  } else if (arylVinyl > 0 || arylAlkyne > 0) {
    chromophoreClass = arylAlkyne > 0 ? 'Aryl alkyne' : 'Styrene / aryl alkene';
    const shift = Math.round(edgStrength * 26);
    bands.push({ lambdaMaxNm: 248 + shift + solvPiShift, epsilonMax: 14500, fwhmNm: 32, transition: 'pi-pi*', label: 'Conjugated aryl π→π*' });
    bands.push({ lambdaMaxNm: 286 + Math.round(shift * 0.5), epsilonMax: 1100, fwhmNm: 30, transition: 'pi-pi*', label: 'B-band' });
  } else if (hasArom && pyridineN > 0) {
    chromophoreClass = 'Pyridine / 6-membered N-heteroarene';
    const shift = Math.round(edgStrength * 28 + (medium === 'acid' ? 6 : 0));
    bands.push({ lambdaMaxNm: 256 + shift + solvPiShift, epsilonMax: 3600 + Math.round(edgStrength * 4500), fwhmNm: 28, transition: 'pi-pi*', label: 'Heteroarene π→π*' });
  } else if (hasArom && hetero5 > 0) {
    chromophoreClass = '5-membered heteroaromatic (thiophene/furan/pyrrole/azole)';
    const shift = Math.round(edgStrength * 20);
    bands.push({ lambdaMaxNm: 232 + shift + solvPiShift, epsilonMax: 6500, fwhmNm: 28, transition: 'pi-pi*', label: 'Heteroarene π→π*' });
  } else if (hasArom) {
    // Substituted benzene (aniline / phenol / ether / simple arene)
    if (arylAmine > 0 && medium !== 'acid') {
      chromophoreClass = 'Aniline / arylamine';
      bands.push({ lambdaMaxNm: 236 + solvPiShift, epsilonMax: 8800, fwhmNm: 26, transition: 'pi-pi*', label: 'Aniline E2' });
      bands.push({ lambdaMaxNm: 286 + solvPiShift, epsilonMax: 1850, fwhmNm: 30, transition: 'pi-pi*', label: 'Aniline B-band' });
    } else if (arylAmine > 0 && medium === 'acid') {
      chromophoreClass = 'Anilinium (protonated in acid)';
      bands.push({ lambdaMaxNm: 206, epsilonMax: 7200, fwhmNm: 22, transition: 'pi-pi*', label: 'Anilinium E2' });
      bands.push({ lambdaMaxNm: 254, epsilonMax: 240, fwhmNm: 24, transition: 'pi-pi*', label: 'Anilinium B-band' });
      notes.push('Protonation of aniline lone pair removes conjugation (blue-shifts from ~286 nm to ~254 nm).');
    } else if (arylPhenol > 0 || arylEther > 0) {
      const phenolate = medium === 'base' && arylPhenol > 0;
      chromophoreClass = phenolate ? 'Phenolate anion (base-shifted)' : arylPhenol > 0 ? 'Phenol' : 'Anisole / aryl ether';
      bands.push({ lambdaMaxNm: (phenolate ? 235 : 218) + solvPiShift, epsilonMax: phenolate ? 9400 : 6500, fwhmNm: 24, transition: 'pi-pi*', label: 'Phenol E2' });
      bands.push({ lambdaMaxNm: (phenolate ? 288 : 272) + solvPiShift, epsilonMax: phenolate ? 2600 : 1650, fwhmNm: 28, transition: 'pi-pi*', label: 'Phenol B-band' });
      if (phenolate) notes.push('Basic medium forms phenolate anion, red-shifting B-band from ~272 nm to ~288 nm.');
    } else if (arylAmideN > 0) {
      chromophoreClass = 'Acetanilide / N-aryl amide';
      bands.push({ lambdaMaxNm: 242 + solvPiShift, epsilonMax: 13500, fwhmNm: 28, transition: 'pi-pi*', label: 'Acetanilide π→π*' });
      bands.push({ lambdaMaxNm: 280, epsilonMax: 750, fwhmNm: 26, transition: 'pi-pi*', label: 'B-band' });
    } else {
      chromophoreClass = 'Simple benzene / alkylarene';
      const haloShift = Math.min(12, arylHalo * 4);
      bands.push({ lambdaMaxNm: 208 + haloShift, epsilonMax: 7400, fwhmNm: 22, transition: 'pi-pi*', label: 'Benzene E2' });
      bands.push({ lambdaMaxNm: 256 + haloShift, epsilonMax: 260, fwhmNm: 24, transition: 'pi-pi*', label: 'Benzene B-band' });
    }
  } else if (enamineOrEnaminone > 0) {
    chromophoreClass = 'Enaminone (N–C=C–C=O)';
    bands.push({ lambdaMaxNm: 292 + solvPiShift, epsilonMax: 18000, fwhmNm: 42, transition: 'ct', label: 'Enaminone push–pull' });
  } else if (conjEnone > 0) {
    chromophoreClass = 'Conjugated enone / enal';
    const extraDb = Math.max(0, conjDiene - 1) * 30;
    bands.push({ lambdaMaxNm: 224 + extraDb + solvPiShift, epsilonMax: 12000 + extraDb * 120, fwhmNm: 32, transition: 'pi-pi*', label: 'Enone π→π*' });
    bands.push({ lambdaMaxNm: 315 + Math.round(extraDb * 0.5) + solvNShift, epsilonMax: 70, fwhmNm: 42, transition: 'n-pi*', label: 'Enone n→π*' });
  } else if (conjTriene > 0) {
    chromophoreClass = 'Conjugated triene / polyene';
    bands.push({ lambdaMaxNm: 268 + solvPiShift, epsilonMax: 32000, fwhmNm: 36, transition: 'pi-pi*', label: 'Triene π→π*' });
  } else if (conjDiene > 0) {
    chromophoreClass = 'Conjugated diene';
    bands.push({ lambdaMaxNm: 226 + solvPiShift, epsilonMax: 18500, fwhmNm: 28, transition: 'pi-pi*', label: 'Diene π→π*' });
  } else if (thiocarbonyl > 0) {
    chromophoreClass = 'Thiocarbonyl (C=S)';
    bands.push({ lambdaMaxNm: 245, epsilonMax: 11000, fwhmNm: 30, transition: 'pi-pi*', label: 'C=S π→π*' });
    bands.push({ lambdaMaxNm: 335 + solvNShift, epsilonMax: 120, fwhmNm: 44, transition: 'n-pi*', label: 'C=S n→π*' });
  } else if (aliphAzo > 0) {
    chromophoreClass = 'Aliphatic azo';
    bands.push({ lambdaMaxNm: 350 + solvNShift, epsilonMax: 25, fwhmNm: 45, transition: 'n-pi*', label: 'Azo n→π*' });
  } else if (aliphImine > 0) {
    chromophoreClass = 'Aliphatic imine';
    bands.push({ lambdaMaxNm: 235, epsilonMax: 160, fwhmNm: 30, transition: 'n-pi*', label: 'C=N n→π*' });
  } else if (aliphAldKet > 0) {
    chromophoreClass = 'Aliphatic aldehyde / ketone (weak n→π*)';
    bands.push({ lambdaMaxNm: 278 + solvNShift, epsilonMax: 22, fwhmNm: 38, transition: 'n-pi*', label: 'Carbonyl n→π*' });
    notes.push('Very weak UV absorption (ε ≈ 20 M⁻¹cm⁻¹) — mostly UV-transparent unless high concentration.');
  } else if (aliphNitro > 0) {
    chromophoreClass = 'Nitroalkane (weak)';
    bands.push({ lambdaMaxNm: 275, epsilonMax: 25, fwhmNm: 38, transition: 'n-pi*', label: 'Nitro n→π*' });
  } else if (aliphAcidEster > 0) {
    chromophoreClass = 'Aliphatic acid / ester / amide (far-UV only)';
    bands.push({ lambdaMaxNm: 208, epsilonMax: 65, fwhmNm: 22, transition: 'n-pi*', label: 'Carboxyl n→π*' });
    notes.push('No useful UV chromophore above 225 nm.');
  } else {
    notes.push('No conjugated UV-Vis chromophore above 210 nm (UV-silent).');
  }

  // Clamp wavelengths sensibly
  const cleanBands = bands.map((b) => ({
    ...b,
    lambdaMaxNm: Math.max(195, Math.min(680, Math.round(b.lambdaMaxNm))),
    epsilonMax: Math.max(0, Math.round(b.epsilonMax)),
  }));

  // Pick the most diagnostically prominent band (prefer longest-wavelength band with ε >= 400, else strongest)
  const significant = cleanBands.filter((b) => b.epsilonMax >= 400);
  const primary = significant.length
    ? [...significant].sort((a, b) => b.lambdaMaxNm - a.lambdaMaxNm)[0]
    : cleanBands.length
    ? [...cleanBands].sort((a, b) => b.epsilonMax - a.epsilonMax)[0]
    : null;

  const profile: PredictedUvProfile = {
    smiles: clean,
    chromophoreClass,
    uvActive: cleanBands.some((b) => b.epsilonMax >= 200 && b.lambdaMaxNm >= 215),
    bands: cleanBands,
    primaryLambdaNm: primary ? primary.lambdaMaxNm : null,
    primaryEpsilon: primary ? primary.epsilonMax : 0,
    visibleColorHint: primary ? visibleColorFromLambda(primary.lambdaMaxNm, primary.epsilonMax) : null,
    notes,
    isEmpirical: true,
  };

  map.set(cacheKey, profile);
  return profile;
}

export interface MeasuredReferenceSpec {
  spectrumId: string;
  sampleName: string;
  wavelengths: number[];
  values: number[];
  refConcMm: number;
  pathlengthCm: number;
}

export interface WellSpeciesUvSummary {
  id: string;
  code: string;
  name: string;
  role: 'reagent' | 'product';
  smiles: string;
  concMm: number; // at 0% conv for reagents, at 100% conv for products
  profile: PredictedUvProfile;
  epsilonSpectrum: number[]; // on UV_PRED_WAVELENGTHS
  usedMeasuredRef?: string;
}

export interface WellUvPrediction {
  wellIndex: number;
  wellLabel: string;
  plateNumber: number;
  containerId: number;
  excluded: boolean;
  solvent: SolventUvCutoff;
  medium: MediumMode;
  species: WellSpeciesUvSummary[];
  /** Absorbance spectrum at 0% conversion (all starting materials, pathlengthCm) */
  reactantAbs: number[];
  /** Absorbance spectrum at 100% conversion (limiting reagent converted to top predicted products) */
  productMixAbs: number[];
  /** Absorbance of newly formed predicted product(s) alone at 100% conversion */
  productOnlyAbs: number[];
  /** Best monitoring wavelength strictly above solvent cutoff + 10 nm */
  diagnosticWlNm: number | null;
  diagnosticDeltaAu: number; // productMix - reactant at diagnosticWlNm
  diagnosticReactantAu: number;
  diagnosticProductAu: number;
  diagnosticCue: 'new-peak' | 'red-shift' | 'loss' | 'overlap' | 'uv-silent';
  diagnosticSummary: string;
  /** Peak wavelength & peak absorbance (at 50% conversion) above solvent cutoff */
  peakWlNm: number | null;
  peakAbs50Au: number;
  peakAbsReactantAu: number;
  peakAbsProductAu: number;
  /** Pre-run dilution factor recommended to land target absorbance in [targetMinAu, targetMaxAu] */
  sizingRefAu: number;
  sizingWlNm: number | null;
  recommendedDilution: number;
  projectedAbsAfterDilution: number;
  solventCutoffConflict: boolean;
  hasReactionPrediction: boolean;
}

const WELL_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
export function formatPlate54WellLabel(plateNumber: number, containerId: number, multiPlate = false): string {
  const row = Math.floor(containerId / 9);
  const col = (containerId % 9) + 1;
  const rc = `${WELL_LETTERS[row] || 'A'}${col}`;
  return multiPlate ? `P${plateNumber + 1}_${rc}` : rc;
}

const NICE_DILUTION_STEPS = [1, 2, 2.5, 4, 5, 8, 10, 15, 20, 25, 40, 50, 75, 100, 150, 200, 250, 400, 500, 1000, 2000, 5000];

export function snapBenchDilution(rawFactor: number, targetMinAu: number, targetMaxAu: number, peakAu: number): number {
  if (!(rawFactor > 1) || !(peakAu > targetMaxAu)) return 1;
  const targetMid = 0.5 * (targetMinAu + targetMaxAu);
  // Find nice factor that lands strictly inside [targetMinAu, targetMaxAu], closest to midpoint
  let bestInRange: number | null = null;
  let bestDist = Infinity;
  for (const f of NICE_DILUTION_STEPS) {
    const proj = peakAu / f;
    if (proj >= targetMinAu && proj <= targetMaxAu) {
      const d = Math.abs(proj - targetMid);
      if (d < bestDist) {
        bestDist = d;
        bestInRange = f;
      }
    }
  }
  if (bestInRange != null) return bestInRange;
  return Math.max(1, Math.round(rawFactor * 10) / 10);
}

/** Linearly interpolate an external measured spectrum onto UV_PRED_WAVELENGTHS and convert to ε(λ) [M^-1 cm^-1]. */
function measuredToEpsilon(ref: MeasuredReferenceSpec): number[] {
  const { wavelengths, values, refConcMm, pathlengthCm } = ref;
  const denom = Math.max(1e-9, (refConcMm / 1000) * Math.max(0.001, pathlengthCm));
  const n = wavelengths.length;
  if (n === 0) return new Array(UV_PRED_WAVELENGTHS.length).fill(0);

  return UV_PRED_WAVELENGTHS.map((targetWl) => {
    if (targetWl < wavelengths[0] || targetWl > wavelengths[n - 1]) return 0;
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (wavelengths[mid] <= targetWl) lo = mid;
      else hi = mid;
    }
    const x0 = wavelengths[lo];
    const x1 = wavelengths[hi];
    const t = x1 > x0 ? (targetWl - x0) / (x1 - x0) : 0;
    const abs = Math.max(0, (values[lo] ?? 0) * (1 - t) + (values[hi] ?? 0) * t);
    return abs / denom;
  });
}

export type DilutionSizingBasis = 'diagnostic' | 'peak-at-conv' | 'worst-case';

export interface PredictWellUvOptions {
  pathlengthCm?: number;
  targetMinAu?: number;
  targetMaxAu?: number;
  /** Expected conversion fraction (0–1, default 0.5) used for conversion-aware dilution sizing. */
  conversionFraction?: number;
  /** How dilution is sized: 'diagnostic' (monitoring λ at conversion), 'peak-at-conv', or 'worst-case' (max 0–100%). */
  dilutionBasis?: DilutionSizingBasis;
  /** Global empirical molar absorptivity scale factor (default 1.0; set via measured-well calibration). */
  epsilonScale?: number;
  measuredRefs?: Record<string, MeasuredReferenceSpec>;
  multiPlate?: boolean;
}

/**
 * Computes the complete UV-Vis prediction for one well, combining exact well concentrations,
 * solvent UV cutoff, starting materials, optional measured references, and predicted reaction products.
 */
export function predictWellUv(
  rdkit: any,
  state: RunState,
  row: RunRow,
  wellIndex: number,
  reactionPred?: WellPredictionResult | null,
  options?: PredictWellUvOptions
): WellUvPrediction {
  const pathlengthCm = Math.max(0.001, Number(options?.pathlengthCm) || 1.0);
  const targetMinAu = options?.targetMinAu ?? 0.5;
  const targetMaxAu = options?.targetMaxAu ?? 1.0;
  const targetMidAu = 0.5 * (targetMinAu + targetMaxAu);
  const convFrac = Math.max(0, Math.min(1, options?.conversionFraction ?? 0.5));
  const dilutionBasis: DilutionSizingBasis = options?.dilutionBasis ?? 'diagnostic';
  const epsilonScale = Math.max(0.01, Math.min(20, Number(options?.epsilonScale) || 1.0));
  const measuredRefs = options?.measuredRefs || {};
  const plateNumber = Number.isFinite(row.plate_number) ? row.plate_number : Math.floor(wellIndex / 54);
  const containerId = Number.isFinite(row.container_id) ? row.container_id : wellIndex % 54;
  const wellLabel = formatPlate54WellLabel(plateNumber, containerId, Boolean(options?.multiPlate));

  const extracted = extractWellForPrediction(state, row);
  const solvent = getSolventUvCutoff(extracted.condition.solvent || state.reactionSolvent);
  const medium = extracted.condition.medium;
  const nWl = UV_PRED_WAVELENGTHS.length;

  const reactantAbs = new Array<number>(nWl).fill(0);
  const productMixAbs = new Array<number>(nWl).fill(0);
  const productOnlyAbs = new Array<number>(nWl).fill(0);
  const species: WellSpeciesUvSummary[] = [];

  if (row.excluded) {
    return {
      wellIndex,
      wellLabel,
      plateNumber,
      containerId,
      excluded: true,
      solvent,
      medium,
      species: [],
      reactantAbs,
      productMixAbs,
      productOnlyAbs,
      diagnosticWlNm: null,
      diagnosticDeltaAu: 0,
      diagnosticReactantAu: 0,
      diagnosticProductAu: 0,
      diagnosticCue: 'uv-silent',
      diagnosticSummary: 'Skipped well (0 µL dispensed)',
      peakWlNm: null,
      peakAbs50Au: 0,
      peakAbsReactantAu: 0,
      peakAbsProductAu: 0,
      sizingRefAu: 0,
      sizingWlNm: null,
      recommendedDilution: 1,
      projectedAbsAfterDilution: 0,
      solventCutoffConflict: false,
      hasReactionPrediction: false,
    };
  }

  // 1. Starting materials (organic substrates with exact concentrations in mM)
  const organicSubs = extracted.substrates;
  const limitingMm = organicSubs.length
    ? Math.min(...organicSubs.map((s) => Math.max(0, Number(s.concentrationMm) || 0)))
    : 0;

  for (const sub of organicSubs) {
    const concMm = Math.max(0, Number(sub.concentrationMm) || 0);
    if (concMm <= 0) continue;
    const ref = measuredRefs[sub.code];
    let eps: number[];
    let profile: PredictedUvProfile;
    let usedMeasuredRef: string | undefined;

    if (ref && ref.refConcMm > 0) {
      eps = measuredToEpsilon(ref);
      usedMeasuredRef = ref.sampleName;
      let maxEps = 0;
      let maxWl: number | null = null;
      for (let i = 0; i < nWl; i++) {
        if (UV_PRED_WAVELENGTHS[i] >= solvent.cutoffNm + 5 && eps[i] > maxEps) {
          maxEps = eps[i];
          maxWl = UV_PRED_WAVELENGTHS[i];
        }
      }
      profile = {
        smiles: sub.smiles,
        chromophoreClass: `Measured ref (${ref.sampleName})`,
        uvActive: maxEps >= 200,
        bands: maxWl ? [{ lambdaMaxNm: maxWl, epsilonMax: Math.round(maxEps), fwhmNm: 35, transition: 'pi-pi*', label: 'Measured' }] : [],
        primaryLambdaNm: maxWl,
        primaryEpsilon: Math.round(maxEps),
        visibleColorHint: visibleColorFromLambda(maxWl, maxEps),
        notes: [`Calibrated directly from measured spectrum "${ref.sampleName}" at ${ref.refConcMm} mM.`],
        isEmpirical: false,
      };
    } else {
      profile = predictMoleculeUvProfile(rdkit, sub.smiles, { solvent: solvent.solvent, medium });
      const rawEps = synthesizeEpsilonSpectrum(profile.bands);
      eps = epsilonScale === 1 ? rawEps : rawEps.map((v) => v * epsilonScale);
    }

    species.push({
      id: `reag_${sub.code}`,
      code: sub.code,
      name: sub.name || sub.code,
      role: 'reagent',
      smiles: sub.smiles,
      concMm,
      profile,
      epsilonSpectrum: eps,
      usedMeasuredRef,
    });

    const molar = concMm / 1000;
    const leftoverMolar = Math.max(0, concMm - limitingMm) / 1000;
    for (let i = 0; i < nWl; i++) {
      reactantAbs[i] += eps[i] * molar * pathlengthCm;
      // At 100% conversion, excess starting material stays in the vial
      productMixAbs[i] += eps[i] * leftoverMolar * pathlengthCm;
    }
  }

  // 2. Predicted reaction products (top persistent/major predicted species weighted by score)
  const rawProducts = (reactionPred?.species || [])
    .filter((sp) => sp.status !== 'byproduct' && sp.smiles && sp.score >= 0.25)
    .slice(0, 3);
  const hasReactionPrediction = rawProducts.length > 0;

  if (hasReactionPrediction && limitingMm > 0) {
    const scoreSum = rawProducts.reduce((acc, sp) => acc + Math.max(0.05, sp.score), 0);
    rawProducts.forEach((sp, pIdx) => {
      const frac = Math.max(0.05, sp.score) / scoreSum;
      const prodConcMm = limitingMm * frac;
      const profile = predictMoleculeUvProfile(rdkit, sp.smiles, { solvent: solvent.solvent, medium });
      const rawEps = synthesizeEpsilonSpectrum(profile.bands);
      const eps = epsilonScale === 1 ? rawEps : rawEps.map((v) => v * epsilonScale);
      species.push({
        id: `prod_${pIdx}_${sp.key}`,
        code: `P${pIdx + 1}`,
        name: sp.mechanismSummary || `Predicted product #${pIdx + 1}`,
        role: 'product',
        smiles: sp.smiles,
        concMm: Math.round(prodConcMm * 100) / 100,
        profile,
        epsilonSpectrum: eps,
      });

      const prodMolar = prodConcMm / 1000;
      for (let i = 0; i < nWl; i++) {
        const contrib = eps[i] * prodMolar * pathlengthCm;
        productOnlyAbs[i] += contrib;
        productMixAbs[i] += contrib;
      }
    });
  } else {
    // No reaction products predicted — 100% mix equals starting materials
    for (let i = 0; i < nWl; i++) {
      productMixAbs[i] = reactantAbs[i];
    }
  }

  // 3. Peak absorbance above solvent cutoff & best diagnostic monitoring wavelength
  const safeStartNm = solvent.cutoffNm + 10;
  let peakWlNm: number | null = null;
  let peakAbs50Au = 0;
  let peakAbsAtConvAu = 0;
  let peakWlAtConvNm: number | null = null;
  let peakAbsReactantAu = 0;
  let peakAbsProductAu = 0;

  let bestDiagWl: number | null = null;
  let bestDiagScore = 0;
  let bestDiagDelta = 0;
  let bestDiagReac = 0;
  let bestDiagProd = 0;

  // Also track strongest loss (negative ΔA) if product has weaker UV than reactants
  let bestLossWl: number | null = null;
  let bestLossDelta = 0;
  let bestLossReac = 0;
  let bestLossProd = 0;

  for (let i = 0; i < nWl; i++) {
    const wl = UV_PRED_WAVELENGTHS[i];
    if (wl < safeStartNm) continue;
    const rA = reactantAbs[i];
    const pA = productMixAbs[i];
    const midA = 0.5 * (rA + pA);
    const convA = rA * (1 - convFrac) + pA * convFrac;

    if (rA > peakAbsReactantAu) peakAbsReactantAu = rA;
    if (pA > peakAbsProductAu) peakAbsProductAu = pA;
    if (midA > peakAbs50Au) {
      peakAbs50Au = midA;
      peakWlNm = wl;
    }
    if (convA > peakAbsAtConvAu) {
      peakAbsAtConvAu = convA;
      peakWlAtConvNm = wl;
    }

    if (hasReactionPrediction) {
      const delta = pA - rA;
      // Favor positive product signal with low starting-material interference (high contrast)
      if (delta > 0.02) {
        const selectivity = pA / (rA + 0.15 * Math.max(1, peakAbsReactantAu * 0.08) + 0.05);
        const score = delta * Math.pow(Math.min(selectivity, 12), 0.65);
        if (score > bestDiagScore) {
          bestDiagScore = score;
          bestDiagWl = wl;
          bestDiagDelta = delta;
          bestDiagReac = rA;
          bestDiagProd = pA;
        }
      } else if (delta < bestLossDelta) {
        bestLossDelta = delta;
        bestLossWl = wl;
        bestLossReac = rA;
        bestLossProd = pA;
      }
    }
  }

  // Check if primary species bands are hidden behind solvent cutoff
  const solventCutoffConflict = species.some(
    (sp) => sp.profile.primaryLambdaNm != null && sp.profile.primaryLambdaNm < safeStartNm
  );

  let diagnosticWlNm: number | null = bestDiagWl;
  let diagnosticDeltaAu = bestDiagDelta;
  let diagnosticReactantAu = bestDiagReac;
  let diagnosticProductAu = bestDiagProd;
  let diagnosticCue: WellUvPrediction['diagnosticCue'] = 'uv-silent';
  let diagnosticSummary = 'No strong UV chromophore above solvent cutoff.';

  if (!hasReactionPrediction) {
    diagnosticWlNm = peakWlNm;
    diagnosticReactantAu = peakAbsReactantAu;
    diagnosticProductAu = peakAbsReactantAu;
    diagnosticDeltaAu = 0;
    if (peakAbsReactantAu >= 0.05 && peakWlNm != null) {
      diagnosticCue = 'overlap';
      diagnosticSummary = `Reagent-only spectrum (λ_max ≈ ${peakWlNm} nm). Run reaction predictor to model product shifts.`;
    }
  } else if (bestDiagWl != null && bestDiagDelta >= 0.05) {
    const reacPeakWl = species
      .filter((s) => s.role === 'reagent' && s.profile.primaryLambdaNm != null)
      .reduce((m, s) => Math.max(m, s.profile.primaryLambdaNm || 0), 0);
    if (bestDiagWl >= reacPeakWl + 18) {
      diagnosticCue = 'red-shift';
      diagnosticSummary = `Clean bathochromic shift at ${bestDiagWl} nm (ΔA = +${bestDiagDelta.toFixed(1)} AU; reactants weak here).`;
    } else {
      diagnosticCue = 'new-peak';
      diagnosticSummary = `Strong product contrast at ${bestDiagWl} nm (ΔA = +${bestDiagDelta.toFixed(1)} AU).`;
    }
  } else if (bestLossWl != null && Math.abs(bestLossDelta) >= 0.08) {
    diagnosticWlNm = bestLossWl;
    diagnosticDeltaAu = bestLossDelta;
    diagnosticReactantAu = bestLossReac;
    diagnosticProductAu = bestLossProd;
    diagnosticCue = 'loss';
    diagnosticSummary = `Monitor reactant consumption (bleaching) at ${bestLossWl} nm (ΔA = ${bestLossDelta.toFixed(1)} AU).`;
  } else if (peakAbs50Au >= 0.05 && peakWlNm != null) {
    diagnosticWlNm = peakWlNm;
    diagnosticCue = 'overlap';
    diagnosticSummary = `Product and starting materials overlap near ${peakWlNm} nm — use NNLS deconvolution or TLC/LC-MS.`;
  }

  // 4. Pre-run dilution recommendation for strict [targetMinAu, targetMaxAu]
  let sizingRefAu = peakAbsAtConvAu;
  let sizingWlNm: number | null = peakWlAtConvNm ?? peakWlNm;

  if (dilutionBasis === 'worst-case') {
    sizingRefAu = Math.max(peakAbs50Au, peakAbsReactantAu, peakAbsProductAu);
    sizingWlNm = peakWlNm;
  } else if (dilutionBasis === 'diagnostic') {
    const diagAtConv = diagnosticReactantAu * (1 - convFrac) + diagnosticProductAu * convFrac;
    if (
      diagnosticWlNm != null &&
      (diagnosticCue === 'red-shift' || diagnosticCue === 'new-peak' || diagnosticCue === 'loss') &&
      diagAtConv >= 0.02
    ) {
      sizingRefAu = diagAtConv;
      sizingWlNm = diagnosticWlNm;
    } else {
      sizingRefAu = peakAbsAtConvAu;
      sizingWlNm = peakWlAtConvNm ?? peakWlNm;
    }
  }

  const rawDil = sizingRefAu > targetMaxAu ? sizingRefAu / targetMidAu : 1;
  const recommendedDilution = snapBenchDilution(rawDil, targetMinAu, targetMaxAu, sizingRefAu);
  const projectedAbsAfterDilution = sizingRefAu / recommendedDilution;

  return {
    wellIndex,
    wellLabel,
    plateNumber,
    containerId,
    excluded: false,
    solvent,
    medium,
    species,
    reactantAbs,
    productMixAbs,
    productOnlyAbs,
    diagnosticWlNm,
    diagnosticDeltaAu,
    diagnosticReactantAu,
    diagnosticProductAu,
    diagnosticCue,
    diagnosticSummary,
    peakWlNm,
    peakAbs50Au,
    peakAbsReactantAu,
    peakAbsProductAu,
    sizingRefAu,
    sizingWlNm,
    recommendedDilution,
    projectedAbsAfterDilution,
    solventCutoffConflict,
    hasReactionPrediction,
  };
}

export interface PlateUvSummary {
  wells: WellUvPrediction[];
  solvent: SolventUvCutoff;
  plateBestWlNm: number | null;
  uniformDilutionFactor: number;
  wellsNeedingDilution: number;
  wellsWithShift: number;
  wellsOverlapped: number;
  wellsUvSilent: number;
}

export function predictPlateUv(
  rdkit: any,
  state: RunState,
  run: RunResult,
  plateIndex: number,
  reactionPredictionsByRow?: Record<number, WellPredictionResult>,
  options?: PredictWellUvOptions
): PlateUvSummary {
  const start = plateIndex * 54;
  const end = Math.min(run.rows.length, start + 54);
  const multiPlate = run.plates > 1;
  const wells: WellUvPrediction[] = [];

  for (let ri = start; ri < end; ri++) {
    const row = run.rows[ri];
    const pred = reactionPredictionsByRow?.[ri] ?? reactionPredictionsByRow?.[row.global_index] ?? null;
    wells.push(
      predictWellUv(rdkit, state, row, ri, pred, {
        ...options,
        multiPlate,
      })
    );
  }

  const active = wells.filter((w) => !w.excluded);
  const solvent = active[0]?.solvent || getSolventUvCutoff(state.reactionSolvent);

  // Vote on plate-wide best diagnostic wavelength (bin by 10 nm)
  const wlBins = new Map<number, { count: number; totalDelta: number; sumWl: number }>();
  for (const w of active) {
    if (w.diagnosticWlNm != null && (w.diagnosticCue === 'red-shift' || w.diagnosticCue === 'new-peak')) {
      const bin = Math.round(w.diagnosticWlNm / 10) * 10;
      const prev = wlBins.get(bin) || { count: 0, totalDelta: 0, sumWl: 0 };
      prev.count += 1;
      prev.totalDelta += Math.abs(w.diagnosticDeltaAu);
      prev.sumWl += w.diagnosticWlNm;
      wlBins.set(bin, prev);
    }
  }
  let plateBestWlNm: number | null = null;
  let bestBinScore = 0;
  wlBins.forEach((b) => {
    const sc = b.count * 2 + Math.log1p(b.totalDelta);
    if (sc > bestBinScore) {
      bestBinScore = sc;
      plateBestWlNm = Math.round(b.sumWl / b.count);
    }
  });
  if (plateBestWlNm == null) {
    const validPeaks = active.map((w) => w.peakWlNm).filter((v): v is number => v != null);
    if (validPeaks.length) {
      validPeaks.sort((a, b) => a - b);
      plateBestWlNm = validPeaks[Math.floor(validPeaks.length / 2)];
    }
  }

  const targetMinAu = options?.targetMinAu ?? 0.5;
  const targetMaxAu = options?.targetMaxAu ?? 1.0;
  const peaks = active.map((w) => w.sizingRefAu).filter((v) => v > 0);
  let uniformDilutionFactor = 1;
  if (peaks.length > 0) {
    // Choose a single uniform dilution keeping the 90th-percentile well inside [targetMinAu, targetMaxAu]
    const sorted = [...peaks].sort((a, b) => a - b);
    const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
    const raw = p90 > targetMaxAu ? p90 / (0.5 * (targetMinAu + targetMaxAu)) : 1;
    uniformDilutionFactor = snapBenchDilution(raw, targetMinAu, targetMaxAu, p90);
  }

  return {
    wells,
    solvent,
    plateBestWlNm,
    uniformDilutionFactor,
    wellsNeedingDilution: active.filter((w) => w.recommendedDilution > 1).length,
    wellsWithShift: active.filter((w) => w.diagnosticCue === 'red-shift' || w.diagnosticCue === 'new-peak').length,
    wellsOverlapped: active.filter((w) => w.diagnosticCue === 'overlap').length,
    wellsUvSilent: active.filter((w) => w.diagnosticCue === 'uv-silent').length,
  };
}

export interface WellCalibrationResult {
  scale: number;
  anchorWlNm: number;
  predictedBaseAu: number;
  measuredNeatAu: number;
}

/**
 * Computes an empirical molar-absorptivity scale factor by comparing one measured NanoDrop well
 * spectrum (at its known dilution factor) against the well's predicted absorbance at the monitoring
 * or peak wavelength above the solvent cutoff.
 */
export function calibrateEpsilonScaleFromMeasured(
  well: WellUvPrediction,
  measuredWavelengths: number[],
  measuredValues: number[],
  options: {
    measuredDilution: number;
    conversionFraction: number;
    currentEpsilonScale?: number;
  }
): WellCalibrationResult | null {
  if (!well || well.excluded || !measuredWavelengths.length || !measuredValues.length) return null;
  const measDil = Math.max(0.1, Number(options.measuredDilution) || 1);
  const conv = Math.max(0, Math.min(1, options.conversionFraction));
  const curScale = Math.max(0.01, Number(options.currentEpsilonScale) || 1);
  const safeStart = well.solvent.cutoffNm + 10;

  const interpMeasured = (targetWl: number): number | null => {
    const n = measuredWavelengths.length;
    if (targetWl < measuredWavelengths[0] || targetWl > measuredWavelengths[n - 1]) return null;
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (measuredWavelengths[mid] <= targetWl) lo = mid;
      else hi = mid;
    }
    const x0 = measuredWavelengths[lo];
    const x1 = measuredWavelengths[hi];
    const t = x1 > x0 ? (targetWl - x0) / (x1 - x0) : 0;
    const v = (measuredValues[lo] ?? 0) * (1 - t) + (measuredValues[hi] ?? 0) * t;
    return Number.isFinite(v) ? Math.max(0, v) : null;
  };

  // Prefer the well's sizing/diagnostic wavelength if measured spectrum covers it and has usable signal
  let anchorIdx = -1;
  const preferredWl = well.sizingWlNm ?? well.diagnosticWlNm ?? well.peakWlNm;
  if (preferredWl != null && preferredWl >= safeStart) {
    const idx = Math.round((preferredWl - UV_PRED_WAVELENGTHS[0]) / UV_PRED_STEP_NM);
    if (idx >= 0 && idx < UV_PRED_WAVELENGTHS.length) {
      const predAtIdx = (well.reactantAbs[idx] * (1 - conv) + well.productMixAbs[idx] * conv) / curScale;
      const measAtIdx = interpMeasured(UV_PRED_WAVELENGTHS[idx]);
      if (predAtIdx >= 0.02 && measAtIdx != null && measAtIdx >= 0.005) {
        anchorIdx = idx;
      }
    }
  }

  // Fallback: strongest predicted wavelength above cutoff covered by the measured spectrum
  if (anchorIdx < 0) {
    let bestPred = 0;
    for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
      const wl = UV_PRED_WAVELENGTHS[i];
      if (wl < safeStart) continue;
      const pred = (well.reactantAbs[i] * (1 - conv) + well.productMixAbs[i] * conv) / curScale;
      const meas = interpMeasured(wl);
      if (pred > bestPred && meas != null && meas >= 0.005) {
        bestPred = pred;
        anchorIdx = i;
      }
    }
  }

  if (anchorIdx < 0) return null;
  const anchorWlNm = UV_PRED_WAVELENGTHS[anchorIdx];
  const predictedBaseAu =
    (well.reactantAbs[anchorIdx] * (1 - conv) + well.productMixAbs[anchorIdx] * conv) / curScale;
  const measVal = interpMeasured(anchorWlNm);
  if (!(predictedBaseAu > 0.005) || measVal == null || !(measVal > 0)) return null;

  const measuredNeatAu = measVal * measDil;
  const rawScale = measuredNeatAu / predictedBaseAu;
  const scale = Math.max(0.02, Math.min(10, Math.round(rawScale * 1000) / 1000));

  return {
    scale,
    anchorWlNm,
    predictedBaseAu,
    measuredNeatAu,
  };
}

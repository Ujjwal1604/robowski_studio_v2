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
    for (let i = 0; i < nWl; i++) {
      reactantAbs[i] += eps[i] * molar * pathlengthCm;
    }
    // What is left of this reagent at 100% conversion is added once the products below say how
    // much of it they actually eat.
  }

  // 2. Predicted reaction products, weighted by score.
  // The score is a predicted share of the limiting substrate, so the cut here is a share too: a
  // species contributes to the spectrum in proportion to how much of it there is, and 5% of the
  // material is already a visible band. (This was 0.25 when the score was an abstract plausibility
  // rather than an amount, which under the current scale would keep only near-dominant products.)
  const PRODUCT_SHARE_FLOOR = 0.05;
  const rawProducts = (reactionPred?.species || [])
    .filter((sp) => sp.status !== 'byproduct' && sp.smiles && sp.score >= PRODUCT_SHARE_FLOOR)
    .slice(0, 3);
  const hasReactionPrediction = rawProducts.length > 0;

  /**
   * How much of each starting material one unit of a product consumes.
   *
   * `inventory` counts equivalents taken from the predictor's own substrate list, and that list is
   * the VALID subset of what it was handed, so the same filter has to be repeated here or the
   * indices point at the wrong reagent.
   */
  const engineSubs = (reactionPred?.substrates || []).filter(
    (s) => s.valid && Number(s.equivalents) > 0
  );
  const concMmByCode = new Map<string, number>();
  for (const sub of organicSubs) {
    concMmByCode.set(sub.code, Math.max(0, Number(sub.concentrationMm) || 0));
  }

  const consumptionOf = (sp: { inventory?: number[] }): Array<{ code: string; units: number }> => {
    const inv = sp.inventory;
    if (!Array.isArray(inv)) return [];
    const out: Array<{ code: string; units: number }> = [];
    for (let i = 0; i < inv.length && i < engineSubs.length; i++) {
      const units = Number(inv[i]) || 0;
      const code = engineSubs[i].code;
      if (units > 0 && concMmByCode.has(code)) out.push({ code, units });
    }
    return out;
  };

  /**
   * The most of a product the well can hold, in mM: whichever reagent it is built from runs out
   * first.
   *
   * This used to be the lowest concentration anywhere in the well, whatever it belonged to. A
   * catalyst, or any other reagent the product is not built from, then capped the product at its
   * own concentration: 5 mM of proline beside 50 mM substrates predicted a tenth of the product
   * and asked for a tenth of the dilution, which puts a real sample far off scale.
   */
  const productCapMm = (sp: { inventory?: number[] }): number => {
    let cap = Infinity;
    for (const { code, units } of consumptionOf(sp)) {
      cap = Math.min(cap, (concMmByCode.get(code) ?? 0) / units);
    }
    return Number.isFinite(cap) ? cap : limitingMm;
  };

  // Results cached before this existed, and any other source that drops `inventory`, carry no
  // stoichiometry at all; those fall back to the old whole-well limiting concentration.
  const stoichKnown = hasReactionPrediction && rawProducts.every((sp) => consumptionOf(sp).length > 0);
  const consumedMmByCode = new Map<string, number>();

  if (hasReactionPrediction && limitingMm > 0) {
    const scoreSum = rawProducts.reduce((acc, sp) => acc + Math.max(0.05, sp.score), 0);
    rawProducts.forEach((sp, pIdx) => {
      const frac = Math.max(0.05, sp.score) / scoreSum;
      const prodConcMm = (stoichKnown ? productCapMm(sp) : limitingMm) * frac;
      for (const { code, units } of consumptionOf(sp)) {
        consumedMmByCode.set(code, (consumedMmByCode.get(code) ?? 0) + prodConcMm * units);
      }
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

    // Whatever the products did not eat is still in the vial at 100% conversion. A catalyst is
    // eaten by nothing, so all of it stays, and an excess reagent keeps only its excess.
    for (const sp of species) {
      if (sp.role !== 'reagent') continue;
      const consumed = stoichKnown ? consumedMmByCode.get(sp.code) ?? 0 : limitingMm;
      const leftoverMolar = Math.max(0, sp.concMm - consumed) / 1000;
      if (leftoverMolar <= 0) continue;
      for (let i = 0; i < nWl; i++) {
        productMixAbs[i] += sp.epsilonSpectrum[i] * leftoverMolar * pathlengthCm;
      }
    }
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

// ---------------------------------------------------------------------------
// Quantitative Experimental vs. Predicted UV-Vis Spectral Matching
// ---------------------------------------------------------------------------

export type SpectralMatchVerdict =
  | 'product-match'
  | 'partial-conversion'
  | 'reactant-match'
  | 'divergent'
  | 'weak-signal';

export interface WellSpectralMatchResult {
  wellIndex: number;
  wellLabel: string;
  spectrumId: string;
  spectrumName: string;
  windowMinNm: number;
  windowMaxNm: number;
  pointsCompared: number;
  /** Cosine similarity (0..100%) at the user's current conversion slider (scale-invariant shape match) */
  cosinePct: number;
  /** Pearson correlation (-1..1) at the current conversion slider */
  pearsonR: number;
  /** Variance explained R² (0..1) after optimal amplitude scaling at current conversion */
  rSquared: number;
  /** Normalized root-mean-square error (% of measured peak) after optimal scaling */
  nRmsePct: number;
  /** Optimal least-squares scale factor (measured ≈ optimalScale * predicted_neat) */
  optimalScale: number;
  /** Peak wavelength of experimental spectrum within usable window (nm) */
  measuredPeakWlNm: number | null;
  /** Peak absorbance of experimental spectrum within usable window (AU) */
  measuredPeakAu: number;
  /** Peak wavelength of predicted mixture at current conversion within usable window (nm) */
  predictedPeakWlNm: number | null;
  /** Measured peak minus predicted peak (nm); positive = experimental red-shifted */
  deltaLambdaNm: number | null;
  /** Conversion % (0..100) that best fits the experimental spectrum shape */
  bestFitConversionPct: number;
  /** Cosine similarity (0..100%) achieved at bestFitConversionPct */
  bestFitCosinePct: number;
  /** R² (0..1) achieved at bestFitConversionPct */
  bestFitRSquared: number;
  /** Cosine similarity (0..100%) against unreacted starting materials (0% conversion) */
  reactantCosinePct: number;
  /** Cosine similarity (0..100%) against 100% predicted product mixture */
  productCosinePct: number;
  /** Plain-language classification for quick interpretation */
  verdict: SpectralMatchVerdict;
  verdictLabel: string;
  verdictExplanation: string;
  /** Residual curve (measured - optimallyScaledPredicted) on UV_PRED_WAVELENGTHS grid (null outside measured range) */
  residuals: Array<number | null>;
}

export interface CompareMeasuredOptions {
  /** Current conversion slider (0..1) */
  conversionFraction: number;
  /** Optional lower wavelength bound (defaults to solvent cutoff + 10 nm) */
  minWlNm?: number;
  /** Optional upper wavelength bound (defaults to 700 nm) */
  maxWlNm?: number;
  /** Optional spectrum identifier / display name metadata */
  spectrumId?: string;
  spectrumName?: string;
}

function interpolateOnPredGrid(measuredWls: number[], measuredVals: number[]): Array<number | null> {
  const nIn = measuredWls.length;
  if (nIn < 2) return UV_PRED_WAVELENGTHS.map(() => null);
  const minIn = measuredWls[0];
  const maxIn = measuredWls[nIn - 1];
  let cursor = 0;
  return UV_PRED_WAVELENGTHS.map((wl) => {
    if (wl < minIn || wl > maxIn) return null;
    while (cursor < nIn - 2 && measuredWls[cursor + 1] < wl) cursor++;
    const x0 = measuredWls[cursor];
    const x1 = measuredWls[cursor + 1];
    const y0 = measuredVals[cursor];
    const y1 = measuredVals[cursor + 1];
    if (!Number.isFinite(y0) || !Number.isFinite(y1)) return null;
    const t = x1 > x0 ? (wl - x0) / (x1 - x0) : 0;
    return Math.max(0, y0 + t * (y1 - y0));
  });
}

function computeCurveMetrics(
  meas: number[],
  pred: number[]
): {
  cosine: number;
  pearsonR: number;
  rSquared: number;
  nRmsePct: number;
  optimalScale: number;
} {
  const n = meas.length;
  if (n < 3) {
    return { cosine: 0, pearsonR: 0, rSquared: 0, nRmsePct: 100, optimalScale: 1 };
  }
  let dot = 0;
  let normM2 = 0;
  let normP2 = 0;
  let sumM = 0;
  let sumP = 0;
  let maxM = 0;
  for (let i = 0; i < n; i++) {
    const m = meas[i];
    const p = pred[i];
    dot += m * p;
    normM2 += m * m;
    normP2 += p * p;
    sumM += m;
    sumP += p;
    if (m > maxM) maxM = m;
  }
  const cosine = normM2 > 1e-12 && normP2 > 1e-12 ? Math.max(0, Math.min(1, dot / Math.sqrt(normM2 * normP2))) : 0;
  const optimalScale = normP2 > 1e-12 ? Math.max(0, dot / normP2) : 1;

  const meanM = sumM / n;
  const meanP = sumP / n;
  let cov = 0;
  let varM = 0;
  let varP = 0;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const dm = meas[i] - meanM;
    const dp = pred[i] - meanP;
    cov += dm * dp;
    varM += dm * dm;
    varP += dp * dp;
    const err = meas[i] - optimalScale * pred[i];
    ssRes += err * err;
  }
  const pearsonR = varM > 1e-12 && varP > 1e-12 ? Math.max(-1, Math.min(1, cov / Math.sqrt(varM * varP))) : 0;
  const rSquared = varM > 1e-12 ? Math.max(0, Math.min(1, 1 - ssRes / varM)) : 0;
  const rmse = Math.sqrt(ssRes / n);
  const nRmsePct = maxM > 1e-9 ? Math.min(200, (rmse / maxM) * 100) : 100;

  return { cosine, pearsonR, rSquared, nRmsePct, optimalScale };
}

/**
 * Quantitatively compares a measured UV-Vis spectrum against a well's predicted spectrum
 * above the solvent cutoff, computing shape similarity (cosine), Pearson r, scale-fitted R²,
 * normalized RMSE, λ_max offset, best-fit conversion sweep, plain-English verdict, and residuals.
 */
export function compareMeasuredToPredictedWell(
  well: WellUvPrediction,
  measuredWavelengths: number[],
  measuredValues: number[],
  options: CompareMeasuredOptions
): WellSpectralMatchResult | null {
  if (!well || well.excluded || measuredWavelengths.length < 3 || measuredValues.length < 3) {
    return null;
  }

  const conv = Math.max(0, Math.min(1, options.conversionFraction));
  const safeMin = Math.max(well.solvent.cutoffNm + 10, options.minWlNm ?? well.solvent.cutoffNm + 10);
  const safeMax = Math.min(UV_PRED_WAVELENGTHS[UV_PRED_WAVELENGTHS.length - 1], options.maxWlNm ?? 700);
  const interp = interpolateOnPredGrid(measuredWavelengths, measuredValues);

  const activeIndices: number[] = [];
  const measVec: number[] = [];
  let measuredPeakAu = 0;
  let measuredPeakWlNm: number | null = null;

  for (let i = 0; i < UV_PRED_WAVELENGTHS.length; i++) {
    const wl = UV_PRED_WAVELENGTHS[i];
    if (wl < safeMin || wl > safeMax) continue;
    const mv = interp[i];
    if (mv == null) continue;
    activeIndices.push(i);
    measVec.push(mv);
    if (mv > measuredPeakAu) {
      measuredPeakAu = mv;
      measuredPeakWlNm = wl;
    }
  }

  if (activeIndices.length < 5) return null;

  const mixAtConv = (c: number): number[] =>
    activeIndices.map((idx) => well.reactantAbs[idx] * (1 - c) + well.productMixAbs[idx] * c);

  const curPredVec = mixAtConv(conv);
  const reacVec = mixAtConv(0);
  const prodVec = mixAtConv(1);

  let predictedPeakAu = 0;
  let predictedPeakWlNm: number | null = null;
  for (let k = 0; k < activeIndices.length; k++) {
    if (curPredVec[k] > predictedPeakAu) {
      predictedPeakAu = curPredVec[k];
      predictedPeakWlNm = UV_PRED_WAVELENGTHS[activeIndices[k]];
    }
  }

  const curMetrics = computeCurveMetrics(measVec, curPredVec);
  const reacMetrics = computeCurveMetrics(measVec, reacVec);
  const prodMetrics = computeCurveMetrics(measVec, prodVec);

  // Sweep conversion 0% -> 100% in 2% steps to estimate best-fit conversion
  let bestFitConv = 0;
  let bestFitScore = -1;
  let bestFitMetrics = reacMetrics;
  if (well.hasReactionPrediction) {
    for (let step = 0; step <= 50; step++) {
      const c = step / 50;
      const m = computeCurveMetrics(measVec, mixAtConv(c));
      // Combined shape + variance-explained objective
      const obj = 0.65 * m.cosine + 0.35 * m.rSquared;
      if (obj > bestFitScore) {
        bestFitScore = obj;
        bestFitConv = c;
        bestFitMetrics = m;
      }
    }
  }

  const cosinePct = Math.round(curMetrics.cosine * 1000) / 10;
  const bestFitCosinePct = Math.round(bestFitMetrics.cosine * 1000) / 10;
  const reactantCosinePct = Math.round(reacMetrics.cosine * 1000) / 10;
  const productCosinePct = Math.round(prodMetrics.cosine * 1000) / 10;
  const bestFitConversionPct = Math.round(bestFitConv * 100);
  const deltaLambdaNm =
    measuredPeakWlNm != null && predictedPeakWlNm != null
      ? Math.round(measuredPeakWlNm - predictedPeakWlNm)
      : null;

  // Residual trace at current conversion across full grid (using optimal scale)
  const residuals: Array<number | null> = UV_PRED_WAVELENGTHS.map((wl, i) => {
    const mv = interp[i];
    if (mv == null || wl < safeMin || wl > safeMax) return null;
    const pv = (well.reactantAbs[i] * (1 - conv) + well.productMixAbs[i] * conv) * curMetrics.optimalScale;
    return Math.round((mv - pv) * 10000) / 10000;
  });

  // Plain-English verdict tailored for bench chemists
  let verdict: SpectralMatchVerdict = 'divergent';
  let verdictLabel = 'Divergent Band';
  let verdictExplanation =
    'Experimental peak shape or position differs noticeably from the predicted mixture—could indicate a different chromophore, side product, or solvent shift.';

  const predDistinguishable = Math.abs(productCosinePct - reactantCosinePct) >= 3 || well.diagnosticCue === 'red-shift' || well.diagnosticCue === 'new-peak' || well.diagnosticCue === 'loss';

  if (measuredPeakAu < 0.02 || predictedPeakAu < 0.01) {
    verdict = 'weak-signal';
    verdictLabel = 'Weak Signal';
    verdictExplanation =
      'Absorbance above the solvent cutoff is very low (< 0.02 AU), so shape matching is noisy—use a less diluted sample or longer pathlength.';
  } else if (bestFitCosinePct >= 85 && bestFitMetrics.rSquared >= 0.65) {
    if (!well.hasReactionPrediction || !predDistinguishable) {
      verdict = 'reactant-match';
      verdictLabel = 'Strong Shape Match';
      verdictExplanation = `Experimental spectrum closely matches predicted chromophores (${bestFitCosinePct.toFixed(0)}% cosine), though reactants and products overlap in UV.`;
    } else if (bestFitConversionPct >= 55 && bestFitCosinePct >= reactantCosinePct + 1.5) {
      verdict = 'product-match';
      verdictLabel = 'Product Match';
      verdictExplanation = `Closely matches the predicted product mixture (best fit ~${bestFitConversionPct}% conversion, ${bestFitCosinePct.toFixed(0)}% shape match vs ${reactantCosinePct.toFixed(0)}% for starting materials).`;
    } else if (bestFitConversionPct >= 20 && bestFitCosinePct >= reactantCosinePct + 1.0) {
      verdict = 'partial-conversion';
      verdictLabel = 'Partial Conversion';
      verdictExplanation = `Best explained by a partial reaction mixture (~${bestFitConversionPct}% conversion, ${bestFitCosinePct.toFixed(0)}% shape match).`;
    } else {
      verdict = 'reactant-match';
      verdictLabel = 'Matches Reactants';
      verdictExplanation = `Experimental curve matches unreacted starting materials (${reactantCosinePct.toFixed(0)}% match; little predicted product shift observed).`;
    }
  } else if (bestFitCosinePct >= 70) {
    verdict = bestFitConversionPct >= 25 && well.hasReactionPrediction ? 'partial-conversion' : 'divergent';
    verdictLabel = bestFitConversionPct >= 25 && well.hasReactionPrediction ? 'Moderate Match' : 'Shifted / Partial Match';
    verdictExplanation = `Moderate shape overlap (${bestFitCosinePct.toFixed(0)}% cosine${deltaLambdaNm != null ? `, Δλ ${deltaLambdaNm >= 0 ? '+' : ''}${deltaLambdaNm} nm` : ''})—check for minor side products or ~10–20 nm empirical λ_max offset.`;
  }

  return {
    wellIndex: well.wellIndex,
    wellLabel: well.wellLabel,
    spectrumId: options.spectrumId || '',
    spectrumName: options.spectrumName || '',
    windowMinNm: safeMin,
    windowMaxNm: safeMax,
    pointsCompared: activeIndices.length,
    cosinePct,
    pearsonR: Math.round(curMetrics.pearsonR * 1000) / 1000,
    rSquared: Math.round(curMetrics.rSquared * 1000) / 1000,
    nRmsePct: Math.round(curMetrics.nRmsePct * 10) / 10,
    optimalScale: Math.round(curMetrics.optimalScale * 10000) / 10000,
    measuredPeakWlNm,
    measuredPeakAu: Math.round(measuredPeakAu * 1000) / 1000,
    predictedPeakWlNm,
    deltaLambdaNm,
    bestFitConversionPct,
    bestFitCosinePct,
    bestFitRSquared: Math.round(bestFitMetrics.rSquared * 1000) / 1000,
    reactantCosinePct,
    productCosinePct,
    verdict,
    verdictLabel,
    verdictExplanation,
    residuals,
  };
}

export type SpectralMatchMappingMode = 'auto' | 'order';

export interface PlateSpectralMatchSummary {
  byContainerId: Record<number, WellSpectralMatchResult>;
  assignedSpectrumIdByContainerId: Record<number, string>;
  matchedCount: number;
  productMatchCount: number;
  partialCount: number;
  reactantMatchCount: number;
  divergentCount: number;
  meanBestCosinePct: number | null;
}

export interface NamedMeasuredSpectrum {
  id: string;
  name: string;
  originalName?: string;
  values: number[];
}

const BLANK_NAME_RE = /(?:^|[^a-z0-9])(blank|blnk|solvent|background|zero|dmso\s*ref|water\s*ref)(?=$|[^a-z])/i;

export function isLikelyBlankSpectrumName(name: string): boolean {
  return BLANK_NAME_RE.test(name || '');
}

/**
 * Applies optional blank subtraction and high-wavelength (650-700 nm) baseline zeroing
 * to a raw experimental spectrum before visual overlay and quantitative matching.
 */
export function preprocessMeasuredForMatch(
  wavelengths: number[],
  values: number[],
  options?: { blankValues?: number[] | null; zeroBaseline?: boolean }
): number[] {
  const n = values.length;
  const blank = options?.blankValues && options.blankValues.length === n ? options.blankValues : null;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const v = Number(values[i]);
    const b = blank ? Number(blank[i]) : 0;
    out[i] = Number.isFinite(v) ? v - (Number.isFinite(b) ? b : 0) : 0;
  }

  if (options?.zeroBaseline && wavelengths.length === n) {
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (wavelengths[i] >= 650 && wavelengths[i] <= 720) {
        sum += out[i];
        cnt++;
      }
    }
    if (cnt > 0) {
      const offset = sum / cnt;
      for (let i = 0; i < n; i++) {
        out[i] -= offset;
      }
    }
  }

  return out;
}

/**
 * Extracts a 54-well container index (0..53, row A..F x col 1..9) from a spectrum name if present.
 * Recognizes:
 * - Standard or zero-padded well labels: "A1", "A01", "Well_B03", "P1-C4", "P1_C4", "wellA1", "A1dil10", "A1x10"
 * - Row/col notation: "r1c2", "R02_C05"
 */
export function parseWellContainerIdFromName(rawName: string): number | null {
  const s = (rawName || '').trim();
  if (!s || isLikelyBlankSpectrumName(s)) return null;

  // Strip optional plate prefix (e.g. P1-, P2_, Plate1_, Exp_P1_) so P1 isn't confused with anything
  const stripped = s.replace(/(?:^|[^A-Za-z0-9])(?:plate|p)\s*\d+\s*[-_:\s]*/gi, ' ');

  // 1. Standard / zero-padded well token: A1..F9 or A01..F09 (allowing prefixes like WellA1 or suffixes like A1dil10 / A1x10)
  const wellRe = /(?:^|[^A-Za-z0-9]|well|vial|rxn)([A-Fa-f])\s*[-_]?0?([1-9])(?=$|[^A-Za-z0-9]|dil|x\d)/i;
  const m = stripped.match(wellRe);
  if (m) {
    const rowIdx = m[1].toUpperCase().charCodeAt(0) - 65; // A=0..F=5
    const colIdx = parseInt(m[2], 10) - 1; // 1=0..9=8
    if (rowIdx >= 0 && rowIdx < 6 && colIdx >= 0 && colIdx < 9) {
      return rowIdx * 9 + colIdx;
    }
  }

  // 2. Explicit row/col format: R1C2, r02_c05
  const rcRe = /(?:^|[^A-Za-z0-9])r0?([1-6])\s*[-_]?c0?([1-9])(?=$|[^0-9])/i;
  const rc = stripped.match(rcRe);
  if (rc) {
    const rowIdx = parseInt(rc[1], 10) - 1;
    const colIdx = parseInt(rc[2], 10) - 1;
    return rowIdx * 9 + colIdx;
  }

  return null;
}

/**
 * Extracts a numeric vial/sample index (0..54) from names like "0", "1", "vial_12", "Sample 5", "W03", "Rxn_14".
 */
function parseNumericVialIndexFromName(rawName: string): number | null {
  const s = (rawName || '').trim();
  if (!s || isLikelyBlankSpectrumName(s)) return null;

  // Bare integer ("0", "01", "12", "54")
  if (/^\d{1,2}$/.test(s)) {
    const n = parseInt(s, 10);
    return n <= 54 ? n : null;
  }

  // Strip trailing duplicate marker like " (#2)" or dilution tokens like "10x", "50mM", "280nm"
  const cleaned = s
    .replace(/\s*\(#\d+\)\s*$/, '')
    .replace(/(?:^|[^A-Za-z0-9])\d+(?:\.\d+)?\s*(?:x|fold|mm|um|ul|ml|nm|au|pct|%|c|min|h|hr)(?=$|[^A-Za-z0-9])/gi, ' ')
    .replace(/(?:^|[^A-Za-z0-9])20\d{2}[-_/]?\d{2}[-_/]?\d{2}(?=$|[^A-Za-z0-9])/g, ' ');

  // Explicit keyword + number: vial_0, Sample 1, well 3, rxn_12, S1, W12, #4
  const kwMatch = cleaned.match(/(?:^|[^A-Za-z0-9])(?:vial|well|sample|rxn|reaction|cond|pos|slot|id|s|w|#)\s*[-_#:]?\s*0?(\d{1,2})(?=$|[^0-9])/i);
  if (kwMatch) {
    const n = parseInt(kwMatch[1], 10);
    return n <= 54 ? n : null;
  }

  return null;
}

/**
 * Resolves a 1-to-1 mapping of plate containerId (0..53) -> spectrumId using:
 * - manual overrides (always take precedence)
 * - 'auto': A1..F9 / A01..F09 / WellA1 / A1dil10 labels first, then numeric vial IDs (0-based or 1-based auto-detected)
 * - 'order': maps non-blank spectra sequentially onto active (non-excluded) wells on the plate
 */
export function resolvePlateWellSpectra(
  wells: WellUvPrediction[],
  measuredSpectra: NamedMeasuredSpectrum[],
  options?: {
    mappingMode?: SpectralMatchMappingMode;
    blankId?: string | null;
    manualByContainerId?: Record<number, string>;
  }
): Record<number, string> {
  const assigned: Record<number, string> = {};
  const mode = options?.mappingMode ?? 'auto';
  const blankId = options?.blankId || '';
  const manual = options?.manualByContainerId || {};

  const nonBlank = measuredSpectra.filter(
    (s) => s.id !== blankId && !isLikelyBlankSpectrumName(s.originalName || s.name)
  );
  const activeWells = wells.filter((w) => !w.excluded);

  if (mode === 'order') {
    const count = Math.min(activeWells.length, nonBlank.length);
    for (let i = 0; i < count; i++) {
      assigned[activeWells[i].containerId] = nonBlank[i].id;
    }
  } else {
    // Pass 1: Match by A1..F9 / A01..F09 / R1C1 well labels
    const usedSpecIds = new Set<string>();
    for (const s of nonBlank) {
      const cid =
        parseWellContainerIdFromName(s.originalName || s.name) ??
        parseWellContainerIdFromName(s.name);
      if (cid != null && assigned[cid] == null) {
        const w = activeWells.find((aw) => aw.containerId === cid);
        if (w) {
          assigned[cid] = s.id;
          usedSpecIds.add(s.id);
        }
      }
    }

    // Pass 2: For any unmatched spectra, check numeric vial / sample numbering (0..53 or 1..54)
    const remainingSpecs = nonBlank.filter((s) => !usedSpecIds.has(s.id));
    if (remainingSpecs.length > 0 && Object.keys(assigned).length === 0) {
      const parsedNums: Array<{ spec: NamedMeasuredSpectrum; num: number }> = [];
      for (const s of remainingSpecs) {
        const n =
          parseNumericVialIndexFromName(s.originalName || s.name) ??
          parseNumericVialIndexFromName(s.name);
        if (n != null) parsedNums.push({ spec: s, num: n });
      }
      if (parsedNums.length > 0) {
        const hasZero = parsedNums.some((p) => p.num === 0);
        const zeroBased = hasZero;
        for (const { spec, num } of parsedNums) {
          const cid = zeroBased ? num : num - 1;
          if (cid >= 0 && cid < 54 && assigned[cid] == null) {
            const w = activeWells.find((aw) => aw.containerId === cid);
            if (w) {
              assigned[cid] = spec.id;
            }
          }
        }
      }
    }
  }

  // Apply explicit per-well manual overrides
  for (const [k, specId] of Object.entries(manual)) {
    const cid = Number(k);
    if (Number.isInteger(cid) && specId) {
      assigned[cid] = specId;
    }
  }

  return assigned;
}

/**
 * Matches every well on a plate against a loaded experimental NanoDrop dataset
 * and returns per-well quantitative scores plus plate-wide stats.
 */
export function matchMeasuredDatasetToPlate(
  plateUv: PlateUvSummary,
  measuredWavelengths: number[],
  measuredSpectra: NamedMeasuredSpectrum[],
  options: {
    conversionFraction: number;
    minWlNm?: number;
    maxWlNm?: number;
    mappingMode?: SpectralMatchMappingMode;
    blankId?: string | null;
    zeroBaseline?: boolean;
    manualByContainerId?: Record<number, string>;
  }
): PlateSpectralMatchSummary {
  const byContainerId: Record<number, WellSpectralMatchResult> = {};
  if (!measuredWavelengths.length || !measuredSpectra.length) {
    return {
      byContainerId,
      assignedSpectrumIdByContainerId: {},
      matchedCount: 0,
      productMatchCount: 0,
      partialCount: 0,
      reactantMatchCount: 0,
      divergentCount: 0,
      meanBestCosinePct: null,
    };
  }

  const assignedSpectrumIdByContainerId = resolvePlateWellSpectra(plateUv.wells, measuredSpectra, {
    mappingMode: options.mappingMode,
    blankId: options.blankId,
    manualByContainerId: options.manualByContainerId,
  });

  const specById = new Map<string, NamedMeasuredSpectrum>();
  for (const s of measuredSpectra) specById.set(s.id, s);
  const blankSpec = options.blankId ? specById.get(options.blankId) || null : null;

  let sumCos = 0;
  let matchedCount = 0;
  let productMatchCount = 0;
  let partialCount = 0;
  let reactantMatchCount = 0;
  let divergentCount = 0;

  for (const w of plateUv.wells) {
    if (w.excluded) continue;
    const specId = assignedSpectrumIdByContainerId[w.containerId];
    if (!specId) continue;
    const spec = specById.get(specId);
    if (!spec) continue;
    const procVals = preprocessMeasuredForMatch(measuredWavelengths, spec.values, {
      blankValues: blankSpec?.values || null,
      zeroBaseline: options.zeroBaseline,
    });
    const res = compareMeasuredToPredictedWell(w, measuredWavelengths, procVals, {
      conversionFraction: options.conversionFraction,
      minWlNm: options.minWlNm,
      maxWlNm: options.maxWlNm,
      spectrumId: spec.id,
      spectrumName: spec.name,
    });
    if (!res) continue;
    byContainerId[w.containerId] = res;
    matchedCount++;
    sumCos += res.bestFitCosinePct;
    if (res.verdict === 'product-match') productMatchCount++;
    else if (res.verdict === 'partial-conversion') partialCount++;
    else if (res.verdict === 'reactant-match') reactantMatchCount++;
    else if (res.verdict === 'divergent') divergentCount++;
  }

  return {
    byContainerId,
    assignedSpectrumIdByContainerId,
    matchedCount,
    productMatchCount,
    partialCount,
    reactantMatchCount,
    divergentCount,
    meanBestCosinePct: matchedCount > 0 ? Math.round((sumCos / matchedCount) * 10) / 10 : null,
  };
}



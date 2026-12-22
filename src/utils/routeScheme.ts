// Robowski Studio — Route scheme layout
//
// Turns a predicted species' best chain into the positions and labels of a reaction scheme: the
// starting material on the left, an arrow per step carrying its co-reactants and what it loses,
// and the product on the right, with the predicted share in the corner.
//
// This file does ARITHMETIC ONLY — no React, no RDKit, no DOM. Everything it returns is numbers
// and strings, so the layout can be unit tested without a browser and the drawing code stays a
// thin translation of it. The caller supplies the molecule pictures.

import { ParsedSubstrate, PredictedSpecies, StepEvent, WellConditionConfig } from '../engine/predictor/types';

/** One molecule box, positioned. */
export interface RouteMolecule {
  x: number;
  y: number;
  width: number;
  height: number;
  smiles: string;
  /** Bold line under the structure: a substrate code, or the formula. */
  caption: string;
  /** Grey line under the caption: the compound's name, where we know it. */
  subCaption?: string;
  /** True when this molecule is only repeated to carry a wrapped row on. */
  isCarryOver: boolean;
}

/** One reaction arrow, positioned. */
export interface RouteArrow {
  x: number;
  y: number;
  width: number;
  /** Written above the arrow: what is added. */
  above: string[];
  /** Written below the arrow: what the step is, and what leaves. */
  below: string[];
}

export interface RouteScheme {
  width: number;
  height: number;
  title: string;
  subtitle: string;
  /** Predicted share of the limiting substrate, 0..1. */
  share: number;
  shareLabel: string;
  tier: string;
  molecules: RouteMolecule[];
  arrows: RouteArrow[];
  /** Set when the chain was empty: the species is a starting material, not a product. */
  note?: string;
}

export interface RouteSchemeOptions {
  /** Steps per row before the scheme wraps. */
  maxStepsPerRow?: number;
  /** Looks up a display formula for an intermediate; returns null when it cannot. */
  formulaOf?: (smiles: string) => string | null;
}

export const ROUTE_PAD = 26;
export const ROUTE_HEADER_H = 64;
export const ROUTE_MOL_W = 174;
export const ROUTE_MOL_H = 128;
export const ROUTE_CAPTION_H = 38;
export const ROUTE_ARROW_W = 150;
export const ROUTE_ROW_GAP = 26;

/** Rule ids read as code; these read as chemistry. */
const STEP_WORDS: Record<string, string> = {
  'NA(N)': 'amine adds to C=O',
  'NA(C)': 'C–C addition',
  'NA(O)': 'alcohol adds to C=O',
  'NA(S)': 'thiol adds to C=O',
  'NA(P)': 'phosphorus adds',
  'MI(N)': 'aza-Michael',
  'MI(C)': 'Michael addition',
  'MI(S)': 'thia-Michael',
  'MI(O)': 'oxa-Michael',
  DH: 'loses water',
  SN: 'substitution',
  AR: 'aromatic substitution',
  AS: 'acyl substitution',
  IS: 'multicomponent step',
  EA: 'ring closure',
  AO: 'oxidation',
  DC: 'loses CO₂',
  EL: 'elimination',
  OX: 'oxidation',
  RD: 'reduction',
  PC: 'ring formation',
  Tautomer: 'tautomerises',
};

/** Water, CO2 and the rest, written the way a chemist writes them on an arrow. */
const FRAGMENT_WORDS: Record<string, string> = {
  O: 'H₂O',
  'O=C=O': 'CO₂',
  N: 'NH₃',
  'C(=O)=O': 'CO₂',
};

const canon = (s: string): string => (s || '').trim();

/** Strips a trailing charge/salt so a step's reactant still matches the substrate it came from. */
const matchKey = (s: string): string => canon(s).split('.')[0];

function substrateFor(
  smiles: string,
  substrates: ParsedSubstrate[]
): ParsedSubstrate | undefined {
  const k = matchKey(smiles);
  if (!k) return undefined;
  return substrates.find((sub) => matchKey(sub.neutralSmiles) === k || matchKey(sub.rawSmiles) === k);
}

/** "+ B (2-Hydrazinoquinoline)", or the bare SMILES when the well does not name it. */
function coReactantLabel(smiles: string, substrates: ParsedSubstrate[]): string {
  const sub = substrateFor(smiles, substrates);
  if (sub) return `+ ${sub.code}${sub.name ? ` · ${shorten(sub.name, 26)}` : ''}`;
  return `+ ${shorten(smiles, 26)}`;
}

function shorten(s: string, max: number): string {
  const t = (s || '').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

function stepWords(step: StepEvent): string {
  return STEP_WORDS[step.stepLabel] ?? shorten(step.description || step.stepLabel, 30);
}

function lostLabel(step: StepEvent): string | null {
  const frag = step.releasedFragment ? canon(step.releasedFragment) : '';
  if (frag) return `− ${FRAGMENT_WORDS[frag] ?? shorten(frag, 14)}`;
  if (step.releasedGas) return `− ${step.releasedGas}`;
  // A dehydration whose water the engine did not record as a fragment still loses water, and an
  // arrow that does not say so is the thing an audience asks about first.
  if (step.stepLabel === 'DH') return '− H₂O';
  return null;
}

/** The well's conditions in one line, the way they would head a scheme. */
export function conditionLine(condition: WellConditionConfig): string {
  const bits: string[] = [];
  if (condition.solvent) bits.push(condition.solvent);
  if (condition.temperatureC != null) bits.push(`${condition.temperatureC} °C`);
  const hours =
    typeof condition.reactionTimeHours === 'string'
      ? parseFloat(condition.reactionTimeHours)
      : condition.reactionTimeHours;
  if (Number.isFinite(hours) && (hours as number) > 0) bits.push(`${hours} h`);
  if (condition.medium && condition.medium !== 'neutral' && condition.additiveName) {
    const eq = condition.additiveEquiv ? `${condition.additiveEquiv} eq ` : '';
    bits.push(`${eq}${condition.additiveName}`);
  } else if (condition.medium === 'neutral') {
    bits.push('neutral');
  }
  if (condition.waterPct != null) bits.push(`${condition.waterPct}% H₂O`);
  return bits.join(' · ');
}

/**
 * Lay the route out.
 *
 * The chain is linear: every step's first reactant is the thing the previous step made, so the
 * scheme is just that list of molecules with the steps as arrows between them.
 */
export function buildRouteScheme(
  species: PredictedSpecies,
  substrates: ParsedSubstrate[],
  condition: WellConditionConfig,
  options: RouteSchemeOptions = {}
): RouteScheme {
  const maxPerRow = Math.max(1, options.maxStepsPerRow ?? 3);
  const formulaOf = options.formulaOf ?? (() => null);
  const chain = species.bestChain || [];

  const share = Math.max(0, Math.min(1, species.score ?? 0));
  const shareLabel = `${(share * 100).toFixed(share >= 0.1 ? 0 : 1)}%`;
  const title = `Route to ${species.formula}`;
  const subtitle = conditionLine(condition);

  const captionFor = (smiles: string, isFinal: boolean): { caption: string; subCaption?: string } => {
    const sub = substrateFor(smiles, substrates);
    if (sub) return { caption: sub.code, subCaption: shorten(sub.name || sub.formula, 30) };
    if (isFinal) return { caption: species.formula, subCaption: 'predicted product' };
    const f = formulaOf(smiles);
    return { caption: f ?? 'intermediate', subCaption: f ? 'intermediate' : undefined };
  };

  // No chain means the species IS a starting material, so there is no route to draw.
  if (chain.length === 0) {
    const only = captionFor(species.smiles, true);
    return {
      width: ROUTE_PAD * 2 + ROUTE_MOL_W,
      height: ROUTE_HEADER_H + ROUTE_MOL_H + ROUTE_CAPTION_H + ROUTE_PAD,
      title,
      subtitle,
      share,
      shareLabel,
      tier: species.tier,
      molecules: [
        {
          x: ROUTE_PAD,
          y: ROUTE_HEADER_H,
          width: ROUTE_MOL_W,
          height: ROUTE_MOL_H,
          smiles: species.smiles,
          caption: only.caption,
          subCaption: only.subCaption,
          isCarryOver: false,
        },
      ],
      arrows: [],
      note: 'This is a starting material — nothing had to happen to make it.',
    };
  }

  // The molecules along the route: the first reactant, then what each step produces.
  const path: string[] = [canon(chain[0].reactantSmiles[0] || '')];
  for (const step of chain) path.push(canon(step.productSmiles || ''));

  const rows: Array<{ startStep: number; stepCount: number }> = [];
  for (let i = 0; i < chain.length; i += maxPerRow) {
    rows.push({ startStep: i, stepCount: Math.min(maxPerRow, chain.length - i) });
  }

  const molecules: RouteMolecule[] = [];
  const arrows: RouteArrow[] = [];
  const rowH = ROUTE_MOL_H + ROUTE_CAPTION_H;
  let maxRight = 0;

  rows.forEach((row, rowIdx) => {
    const y = ROUTE_HEADER_H + rowIdx * (rowH + ROUTE_ROW_GAP);
    let x = ROUTE_PAD;

    // Each row opens with the molecule it starts from. After the first row that molecule is a
    // repeat of the one the previous row ended on, so the reader can pick the thread back up.
    const headSmiles = path[row.startStep];
    const headCap = captionFor(headSmiles, false);
    molecules.push({
      x,
      y,
      width: ROUTE_MOL_W,
      height: ROUTE_MOL_H,
      smiles: headSmiles,
      caption: headCap.caption,
      subCaption: headCap.subCaption,
      isCarryOver: rowIdx > 0,
    });
    x += ROUTE_MOL_W;

    for (let k = 0; k < row.stepCount; k++) {
      const stepIdx = row.startStep + k;
      const step = chain[stepIdx];
      const above = (step.reactantSmiles || [])
        .slice(1)
        .map((s) => coReactantLabel(s, substrates));
      const below: string[] = [stepWords(step)];
      const lost = lostLabel(step);
      if (lost) below.push(lost);

      arrows.push({ x, y: y + ROUTE_MOL_H / 2, width: ROUTE_ARROW_W, above, below });
      x += ROUTE_ARROW_W;

      const isFinal = stepIdx === chain.length - 1;
      const smiles = path[stepIdx + 1];
      const cap = captionFor(smiles, isFinal);
      molecules.push({
        x,
        y,
        width: ROUTE_MOL_W,
        height: ROUTE_MOL_H,
        smiles,
        caption: cap.caption,
        subCaption: cap.subCaption,
        isCarryOver: false,
      });
      x += ROUTE_MOL_W;
    }
    maxRight = Math.max(maxRight, x);
  });

  return {
    width: maxRight + ROUTE_PAD,
    height: ROUTE_HEADER_H + rows.length * rowH + (rows.length - 1) * ROUTE_ROW_GAP + ROUTE_PAD,
    title,
    subtitle,
    share,
    shareLabel,
    tier: species.tier,
    molecules,
    arrows,
  };
}

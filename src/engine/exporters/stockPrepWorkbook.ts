// Robowski Studio - Stock Preparation Workbook
//
// Writes the same robowski workbook the robot already reads, but for the simplest possible job:
// one source (the solvent bottles) and one destination per vial. The vials hold substrate that
// was weighed by hand; the robot only adds solvent.
//
// This is NOT a run workbook. robowski_meta tags it as "robowski-stock-prep-workbook" so it is
// never mistaken for one.

import { localDate, round, SOLVENT_DENSITIES } from '../constants';
import { surfaceHeight } from '../deckTiming';
import type { StockPrepPlan, VialPlan } from '../stockPrep';
import { packageXlsxBytes } from './xlsx';

export const STOCK_PREP_FORMAT = 'robowski-stock-prep-workbook';
export const STOCK_PREP_VERSION = 1.0;

/** Name each solvent bottle gets as a source in the workbook. */
export function solventSourceName(index: number): string {
  return `solvent_${index}`;
}

/**
 * Vials the robot can actually serve: weighed, given a bottle, and sitting in a real deck slot.
 * An unplaced vial has no position for the robot to go to, so it must never reach the file.
 */
function servedVials(plan: StockPrepPlan): VialPlan[] {
  return plan.vials.filter(
    (v) => v.placed && (v.solventVolumeUl || 0) > 0 && v.bottleIndex != null
  );
}

export function stockPrepSheets(
  plan: StockPrepPlan,
  opts: { batchName?: string; exportDate?: string } = {}
): Array<{ name: string; rows: any[][] }> {
  const vials = servedVials(plan);
  if (!vials.length) {
    throw new Error(
      'No vial has a weighed mass yet. Type the balance readings in before exporting the robot file.'
    );
  }

  const solvent = plan.settings.solvent;
  const solventDensity = SOLVENT_DENSITIES[solvent] || 1;
  const exportDate = opts.exportDate || localDate();
  const batchName = opts.batchName || 'Stock preparation';

  // --- dispense table: one row per vial, one column per solvent bottle ---
  const bottleNames = plan.bottles.map((_, i) => solventSourceName(i));
  const reactionHeaders = ['local_index', 'global_index', ...bottleNames.map((n) => `vol#${n}`)];
  const reactionRows: any[][] = [
    reactionHeaders,
    ...vials.map((v, i) => [
      v.slot,
      i,
      ...plan.bottles.map((_, bi) => (v.bottleIndex === bi ? v.solventVolumeUl || 0 : 0)),
    ]),
  ];

  // --- sources: the solvent bottles ---
  const stockRows: any[][] = [
    [
      'substance',
      'breadboard_plate_id',
      'container_id',
      'solvent',
      'density',
      'volume',
      'liquid_surface_height',
      'pipetting_mode',
    ],
    ...plan.bottles.map((b, i) => {
      const fillUl = Math.round((Number(b.fillMl) || 0) * 1000);
      return [
        solventSourceName(i),
        b.plateId,
        b.containerId,
        solvent,
        solventDensity,
        fillUl,
        surfaceHeight('bottle', fillUl),
        'empty',
      ];
    }),
  ];

  // --- concentration reference, in the same shape the run workbook uses ---
  const concRows: any[][] = [
    ['Stock concentrations (mM; reference sheet)'],
    ['stock_solution', ...vials.map((v) => v.name || v.substrateId)],
    ...vials.map((v) => [
      `${v.name || v.substrateId} (plate ${v.plateId}, slot ${v.slot})`,
      ...vials.map((other) => (other.substrateId === v.substrateId ? round(v.resultingConcentrationMm || 0, 6) : 0)),
    ]),
  ];

  // --- the human-readable record of what was actually made ---
  const descRows: any[][] = [
    [
      'vial_index',
      'plate',
      'slot',
      'substrate',
      'smiles',
      'molar_mass_g_mol',
      'solid_density_g_ml',
      'density_assumed',
      'target_mM',
      'suggested_mass_mg',
      'mass_weighed_mg',
      // A balance reading and a number taken from the suggestion are not the same evidence,
      // so the record says which this was.
      'mass_source',
      'solute_volume_uL',
      'solvent_volume_uL',
      'total_volume_uL',
      'resulting_mM',
      'solute_volume_error_pct_if_ignored',
      'residual_error_pct',
      'solvent',
      'solvent_source',
      'warnings',
      'date',
    ],
    ...vials.map((v, i) => [
      i,
      v.plateId,
      v.slot,
      v.name || v.substrateId,
      v.smiles || '',
      v.molarMass || '',
      v.solidDensity,
      v.densityAssumed ? 'yes' : 'no',
      plan.settings.targetConcentrationMm,
      v.suggestion.suggestedMg,
      v.actualMassMg ?? '',
      v.massAssumed ? 'assumed' : 'weighed',
      v.soluteVolumeUl ?? '',
      v.solventVolumeUl ?? '',
      v.totalVolumeUl ?? '',
      v.resultingConcentrationMm ?? '',
      round(v.soluteVolumeError.ifIgnoredPct, 3),
      v.soluteVolumeError.residualPct === 0 ? 'corrected' : `+/-${round(v.soluteVolumeError.residualPct, 3)}`,
      solvent,
      v.bottleIndex != null ? solventSourceName(v.bottleIndex) : '',
      (v.warnings || []).join(' | '),
      exportDate,
    ]),
  ];

  const verRows: any[][] = [
    ['version', STOCK_PREP_VERSION],
    ['mode', 'stock_preparation'],
    // Which quantity was held fixed against the balance reading, so the record is unambiguous.
    ['held_fixed', plan.settings.hold],
    ['format', STOCK_PREP_FORMAT],
  ];

  const metaRows: any[][] = [
    ['key', 'value'],
    ['format', STOCK_PREP_FORMAT],
    ['version', STOCK_PREP_VERSION],
    ['mode', 'stock_preparation'],
    // Which quantity was held fixed against the balance reading, so the record is unambiguous.
    ['held_fixed', plan.settings.hold],
    ['batch_name', batchName],
    ['vials', vials.length],
    ['target_concentration_mM', plan.settings.targetConcentrationMm],
    ['vial_volume_uL', plan.settings.targetVolumeUl],
    ['solvent', solvent],
    ['total_solvent_mL', round(plan.totalSolventUl / 1000, 3)],
    ['solute_volume_corrected', plan.settings.correctForSoluteVolume ? 'yes' : 'no'],
    ['assumed_solid_density_g_ml', plan.settings.assumedSolidDensity],
    ['balance_readability_mg', plan.settings.balanceReadabilityMg],
    ['export_date', exportDate],
    [
      'note',
      'Solvent only. The robot does not mix: cap and vortex or sonicate each vial, and check the solid has fully dissolved before use.',
    ],
  ];

  return [
    { name: 'reactions_with_run_info', rows: reactionRows },
    { name: 'stock_solutions', rows: stockRows },
    { name: 'stock_solution_concentration', rows: concRows },
    { name: 'description', rows: descRows },
    { name: 'version', rows: verRows },
    { name: 'robowski_meta', rows: metaRows },
  ];
}

export function stockPrepWorkbookBytes(
  plan: StockPrepPlan,
  opts: { batchName?: string; exportDate?: string } = {}
): Uint8Array {
  return packageXlsxBytes(stockPrepSheets(plan, opts), {
    title: 'Robowski Studio stock preparation',
    sheetOptions: (i) => ({ freeze: i === 2 ? 'B3' : 'A2', filter: i < 2 }),
  });
}

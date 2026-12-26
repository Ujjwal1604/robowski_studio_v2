// Robowski Studio - Stock Preparation Bench Sheets
//
// Two printable sheets from the same batch:
//   1. The weighing worksheet you take to the balance. It prints the mass to aim for; the vial is
//      filled to the volume you asked for whatever you actually weigh, and the real concentration
//      is computed back from it.
//   2. The volumetric-flask sheet, for stocks that have to be accurate: weigh, dissolve,
//      fill to the mark. No solvent-volume arithmetic and no density assumption.

import { benchNum, localDate } from '../constants';
import {
  PLAUSIBLE_SOLID_DENSITY_MAX,
  PLAUSIBLE_SOLID_DENSITY_MIN,
  bottleSchedule,
  minimumWeighableMassMg,
  volumetricMassMg,
  type StockPrepPlan,
} from '../stockPrep';
import { xmlEsc } from './xlsx';

/** Volumetric flasks normally on the shelf, smallest first. */
export const VOLUMETRIC_FLASKS_ML = [1, 2, 5, 10, 25, 50, 100];

/** Smallest flask whose stoichiometric mass is still comfortably weighable. */
export function pickVolumetricFlaskMl(
  molarMassGMol: number,
  concMm: number,
  minMassMg: number,
  flasks: number[] = VOLUMETRIC_FLASKS_ML
): number {
  for (const f of flasks) {
    if (volumetricMassMg(molarMassGMol, concMm, f) >= minMassMg) return f;
  }
  return flasks[flasks.length - 1];
}

const SHEET_CSS = `.sp{font-family:Arial,Helvetica,sans-serif;color:#1b241f;font-size:13px;line-height:1.4}.sp h1{font-size:21px;margin:0 0 2px}.sp h2{font-size:15px;margin:18px 0 6px;padding-bottom:3px;border-bottom:2px solid #0E6F63;color:#0E6F63}.sp .meta{color:#435047;margin:0 0 4px}.sp table{border-collapse:collapse;width:100%}.sp th{text-align:left;background:#e8f1ee;color:#315e49;font-size:12px;font-weight:700}.sp th,.sp td{border:1px solid #cfd6cd;padding:5px 7px;vertical-align:top;text-align:left;font-size:13px;color:#1b241f;background:#fff}.sp td.c{width:22px;text-align:center;font-size:16px}.sp .mono{font-family:Consolas,Menlo,monospace}.sp .fill{background:#fffdf0;min-width:70px}.sp .note{color:#5b655d;font-size:12px;margin-top:8px}.sp .warn{color:#9a3412;font-size:12px;margin-top:6px}`;

function header(title: string, meta: string[], e: (s: any) => string): string {
  return `<h1>${e(title)}</h1><p class="meta">${e(meta.join(' \u00b7 '))}</p>`;
}

/**
 * The sheet you take to the balance. Nothing here depends on a mass having been typed in yet.
 */
export function weighingWorksheetHtml(
  plan: StockPrepPlan,
  opts: { batchName?: string; date?: string } = {}
): string {
  const e = xmlEsc;
  const date = opts.date || localDate();
  const s = plan.settings;
  const title = opts.batchName || 'Stock preparation \u2014 weighing worksheet';
  const meta = [
    date,
    `${benchNum(s.targetVolumeUl)} \u00b5L per vial at ${benchNum(s.targetConcentrationMm)} mM in ${s.solvent}`,
    `${plan.vials.length} vial${plan.vials.length === 1 ? '' : 's'}`,
    `balance reads to ${benchNum(s.balanceReadabilityMg)} mg`,
  ];

  const rows = plan.vials
    .map((v) => {
      const sg = v.suggestion;
      const where = `plate ${v.plateId}, slot ${v.slot}`;
      if (!sg.feasible) {
        return `<tr><td class="c">\u2014</td><td><b>${e(v.name)}</b></td><td class="mono">${e(
          benchNum(v.molarMass)
        )}</td><td colspan="3" class="warn">${e(
          sg.reason || 'Cannot be made under these settings.'
        )}</td><td>${e(where)}</td></tr>`;
      }
      const d = v.soluteVolumeError;
      // Headline is the error the solid's own volume would cause if ignored; the small line is
      // what is still left after correcting for it.
      const densityCell = `${benchNum(d.ifIgnoredPct, 2)}%<br><span style="color:#5b655d">${
        d.residualPct === 0
          ? `corrected, \u03c1 ${benchNum(d.density)} known`
          : `\u00b1${benchNum(d.residualPct, 2)}% left, \u03c1 ${benchNum(d.density)} assumed`
      }</span>`;
      const note = sg.reason ? `<br><span class="warn">${e(sg.reason)}</span>` : '';
      return `<tr><td class="c">\u2610</td><td><b>${e(v.name)}</b>${note}</td><td class="mono">${e(
        benchNum(v.molarMass)
      )}</td><td class="mono"><b>${e(benchNum(sg.suggestedMg))} mg</b></td><td class="fill mono"></td><td class="mono">${densityCell}</td><td>${e(
        where
      )}</td></tr>`;
    })
    .join('');

  const infeasible = plan.vials.filter((v) => !v.suggestion.feasible).length;

  // How much solvent to put in each bottle, and which vials it feeds. The robot never checks the
  // level, so this is the only warning you get before it draws air.
  const stints = bottleSchedule(plan).filter((b) => b.drawnUl > 0);
  const bottleRows = stints
    .map((b) => {
      const first = b.vials[0];
      const last = b.vials[b.vials.length - 1];
      // toFixed, not benchNum: benchNum's second argument is significant figures, so a 39.7 mL
      // fill came out as "40 mL" - the whole bottle, for a bottle that cannot hold that much.
      return `<tr><td class="c">\u2610</td><td><b>Bottle ${b.index + 1}</b><br><span class="meta">plate ${
        b.bottle.plateId
      }, pos ${b.bottle.containerId}</span></td><td class="mono"><b>${b.minimumFillMl.toFixed(
        1
      )} mL</b></td><td class="mono">${(b.drawnUl / 1000).toFixed(2)} mL</td><td class="mono">${
        b.vials.length
      } (${first.plateId}:${first.slot} \u2192 ${last.plateId}:${last.slot})</td></tr>`;
    })
    .join('');
  const bottleBlock = stints.length
    ? `<h2>Fill the solvent bottles</h2>
<table><thead><tr><th></th><th>Bottle</th><th>Fill to at least</th><th>Drawn</th><th>Vials it feeds</th></tr></thead><tbody>${bottleRows}</tbody></table>
<p class="note">Every position is written into the robot file before the run, so the robot moves to the next bottle at a point decided now \u2014 it never checks the level. A bottle filled below the figure above draws air, and the vials after that point are short with nothing to catch it. The fill figures already include the ${(
        stints[0].deadVolumeUl / 1000
      ).toFixed(1)} mL the tip cannot reach.</p>`
    : '';

  return `<style>${SHEET_CSS}</style><div class="sp">${header(title, meta, e)}
<h2>Weigh into the vials</h2>
<p class="meta">Aim for the mass shown; near enough is fine. ${
    s.hold === 'concentration'
      ? `Every vial comes out at ${benchNum(
          s.targetConcentrationMm
        )} mM whatever you weigh \u2014 the solvent is worked back from the reading, so the volume moves instead and ${benchNum(
          s.targetVolumeUl
        )} \u00b5L is only the nominal size. Weigh over and you get more stock, not stronger stock.`
      : `Every vial is filled to ${benchNum(
          s.targetVolumeUl
        )} \u00b5L whatever you weigh, so you always have a full vial \u2014 the concentration moves with the mass and the app records the real figure.`
  } Write the balance reading in and type it back into the app.</p>
<table><thead><tr><th></th><th>Substrate</th><th>M (g/mol)</th><th>Weigh about</th><th>Balance read</th><th>Solute volume</th><th>Vial</th></tr></thead><tbody>${rows}</tbody></table>
<p class="note">Solute volume is how dilute the stock would be if the room taken up by the solid itself were ignored \u2014 always too weak, never too strong. The solvent is reduced by mass \u00f7 density to cancel it. The small figure is what is still left afterwards: nothing when the density is known, and a band when it was assumed, taking the true value as anywhere between ${PLAUSIBLE_SOLID_DENSITY_MIN} and ${PLAUSIBLE_SOLID_DENSITY_MAX} g/mL.</p>
${infeasible ? `<p class="warn">${infeasible} substrate(s) cannot be made at these settings; see the note in their row.</p>` : ''}
${bottleBlock}
<h2>Then</h2>
<p class="meta">1. Type the balance readings into the app and export the robot file.<br>2. Put the vial rack on the deck, fill the solvent bottle(s) as above, and run it.<br>3. <b>Cap and vortex or sonicate every vial.</b> The robot only adds solvent; it does not mix. Check the solid has fully dissolved before using the stock.</p>
<p class="note">A vial is not a volumetric flask. These stocks are good for screening; for a concentration you intend to quote, use the volumetric sheet instead.</p>
</div>`;
}

/**
 * The accurate route: weigh, dissolve, fill to the mark. Used for stocks that have to be right.
 */
export function volumetricBenchSheetHtml(
  plan: StockPrepPlan,
  opts: { batchName?: string; date?: string } = {}
): string {
  const e = xmlEsc;
  const date = opts.date || localDate();
  const s = plan.settings;
  const title = opts.batchName || 'Stock preparation \u2014 volumetric flasks';
  const minMass = minimumWeighableMassMg(s.balanceReadabilityMg, s.maxWeighingErrorPct);
  const meta = [
    date,
    `${benchNum(s.targetConcentrationMm)} mM in ${s.solvent}`,
    `${plan.vials.length} stock${plan.vials.length === 1 ? '' : 's'}`,
    `at least ${benchNum(minMass)} mg for ${benchNum(s.maxWeighingErrorPct)}% weighing error`,
  ];

  const rows = plan.vials
    .map((v) => {
      if (!(v.molarMass > 0)) {
        return `<tr><td class="c">\u2014</td><td><b>${e(
          v.name
        )}</b></td><td colspan="4" class="warn">No molar mass.</td></tr>`;
      }
      const flask = pickVolumetricFlaskMl(v.molarMass, s.targetConcentrationMm, minMass);
      const mass = volumetricMassMg(v.molarMass, s.targetConcentrationMm, flask);
      return `<tr><td class="c">\u2610</td><td><b>${e(v.name)}</b></td><td class="mono">${e(
        benchNum(v.molarMass)
      )}</td><td class="mono"><b>${e(benchNum(mass))} mg</b></td><td class="mono">${e(
        benchNum(flask)
      )} mL flask</td><td class="fill mono"></td></tr>`;
    })
    .join('');

  return `<style>${SHEET_CSS}</style><div class="sp">${header(title, meta, e)}
<h2>Weigh, dissolve, fill to the mark</h2>
<p class="meta">Weigh the mass shown into the flask, dissolve it in a little ${e(
    s.solvent
  )}, then make up to the mark. Because the flask fixes the total volume, no correction for the solid's own volume is needed and no density is assumed.</p>
<table><thead><tr><th></th><th>Substrate</th><th>M (g/mol)</th><th>Weigh</th><th>Into</th><th>Balance read</th></tr></thead><tbody>${rows}</tbody></table>
<p class="note">The mass is C \u00d7 M \u00d7 V. If your balance reading differs from the target, the concentration moves with it: recompute as mass / (M \u00d7 flask volume).</p>
</div>`;
}

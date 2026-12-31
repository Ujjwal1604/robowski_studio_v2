import React, { useState } from 'react';
import { HelpCircle, ChevronDown, ChevronRight } from 'lucide-react';
import {
  DEFAULT_TARGET_MAX_AU,
  DEFAULT_TARGET_MIN_AU,
  OPTIMAL_ABSORBANCE_AU,
} from '../../engine/predictor/uvTargets';

/**
 * Plain-language explanations for the UV section.
 *
 * The section had none. Twelve controls opened at once - Blank, Baseline, Smooth, Mode, Limit,
 * lambda-1, lambda-2 - with no help text, no glossary and no tooltip on most of them, and the
 * opening sentence used six unexplained terms. Someone who has not done UV before cannot act on
 * any of it, and the power is wasted rather than protected by the silence.
 *
 * Nothing here removes or simplifies a control. Every option stays exactly where it was; this only
 * says what each one means, in the words someone would use out loud.
 */

export interface UvTerm {
  /** What the control is called on screen. */
  title: string;
  /** One sentence. What it is, not how it is implemented. */
  short: string;
  /** When you would reach for it. Optional, shown in the glossary card only. */
  more?: string;
}

export const UV_TERMS: Record<string, UvTerm> = {
  absorbance: {
    title: 'Absorbance (AU)',
    short: 'How much light the sample swallows. 0 means none, 1 means only a tenth gets through.',
    more:
      `Each step of 1 means ten times less light reaches the detector. The instrument is happiest ` +
      `near ${OPTIMAL_ABSORBANCE_AU} AU. Readings far below that are mostly noise, and far above ` +
      `it they read high because a little stray light always leaks through.`,
  },
  blank: {
    title: 'Blank',
    short: 'A reading of pure solvent, subtracted from everything else so you see only your compound.',
    more:
      'The solvent and the cuvette absorb a little light by themselves. Measuring them alone and ' +
      'subtracting leaves your compound. Pick "None (raw)" to see the untouched numbers.',
  },
  baseline: {
    title: 'Baseline',
    short: 'Flattens a spectrum that sits above zero when it should be at zero.',
    more:
      'Scattering from dust or bubbles lifts the whole curve. "Zero at a chosen wavelength" pulls ' +
      'one point down to zero; "Linear endpoints" tilts the curve so both ends sit at zero. ' +
      'Cosmetic unless the lift is real scattering, so compare against the raw curve.',
  },
  smooth: {
    title: 'Smooth',
    short: 'Averages out the jitter so peaks are easier to see. Changes the picture, not the data.',
    more:
      'Savitzky-Golay fits a small curve through each run of points. 5-point is gentle, 9-point ' +
      'is stronger and can shave the top off a narrow peak. Leave it off when reading peak heights.',
  },
  mode: {
    title: 'Mode',
    short: 'What the chart draws: the raw reading, a rescaled one, or how fast it is changing.',
    more:
      'Normalized puts every curve on the same height so shapes can be compared regardless of ' +
      'concentration. The derivatives show rate of change, which turns an invisible shoulder on ' +
      'the side of a big peak into a visible bump.',
  },
  limit: {
    title: 'Limit',
    short: 'The reading above which this instrument stops being trustworthy. Drawn as a line on the chart.',
    more:
      'Pick the one matching your holder. The pedestal figure looks enormous because pedestal ' +
      'readings are reported as though the light had travelled the full 10 mm, even though the ' +
      'drop is a fraction of a millimetre thick.',
  },
  pathlength: {
    title: 'Path length',
    short: 'How far the light travels through your sample. Double the distance, double the reading.',
    more:
      'A 10 mm cuvette gives ten times the reading of a 1 mm pedestal drop at the same ' +
      'concentration. If a sample is too strong to read, a shorter path is an alternative to ' +
      'diluting it.',
  },
  probeWavelength: {
    title: 'Probe wavelengths',
    short: 'Two colours of light you pick out to compare across every sample.',
    more:
      'Usually one where your starting material absorbs and one where the product does. Their ' +
      'ratio tracks the reaction without needing the whole spectrum.',
  },
  lambdaMax: {
    title: 'Peak wavelength',
    short: 'The colour of light the compound absorbs most strongly. Its fingerprint.',
    more:
      'Written as a number of nanometres. Longer numbers mean redder light. A product with more ' +
      'conjugation than its starting material absorbs at a longer wavelength.',
  },
  epsilon: {
    title: 'Molar absorptivity',
    short: 'How strongly one compound absorbs. Big number means a little goes a long way.',
    more:
      'The one quantity the app has to guess. Concentration and path length are known exactly, so ' +
      'any error in a predicted reading comes from here. Measure it once for a compound you care ' +
      'about and the guess is replaced.',
  },
  epsilonScale: {
    title: 'Strength scale',
    short: 'Multiplies every predicted strength at once, to pull a whole forecast into line with reality.',
    more:
      'A blunt instrument for when the whole plate reads high or low together. A compound with a ' +
      'measured strength of its own is left alone by it.',
  },
  solventCutoff: {
    title: 'Solvent cutoff',
    short: 'Below this wavelength the solvent itself absorbs everything, so nothing can be read there.',
    more:
      'DMSO blocks everything below about 268 nm. A compound whose only strong peak sits below ' +
      'the cutoff is invisible in that solvent however much of it you have.',
  },
  deconvolution: {
    title: 'Unmixing',
    short: 'Works out how much of each known compound is in a mixture, from the combined spectrum.',
    more:
      'Give it a spectrum of each pure compound and it finds the recipe that adds up to what you ' +
      'measured. It never returns a negative amount, which is why it is called non-negative least ' +
      'squares. Useful when peaks overlap too much to read a height directly.',
  },
  qc: {
    title: 'Quality checks',
    short: 'Automatic warnings that a reading looks untrustworthy before you build anything on it.',
    more:
      'Flags things like a curve that never comes back to zero (usually dust or bubbles) or one ' +
      'that is saturated past the instrument limit.',
  },
  targetWindow: {
    title: 'Target absorbance',
    short:
      `The range worth aiming at: ${DEFAULT_TARGET_MIN_AU.toFixed(2)}-${DEFAULT_TARGET_MAX_AU.toFixed(2)}. ` +
      'Too dilute is noisy; too strong reads falsely high.',
    more:
      `Accuracy peaks near ${OPTIMAL_ABSORBANCE_AU} AU. Being too dilute costs precision and can ` +
      `be fixed by re-reading a stronger sample. Being too strong gives a wrong number that still ` +
      `looks plausible, which is why the top of the range matters more than the bottom.`,
  },
  conversion: {
    title: 'Conversion',
    short: 'How far you expect the reaction to have gone, from none to complete.',
    more:
      'Moves the predicted spectrum between pure starting material and pure product. It changes ' +
      'the suggested dilution under "Monitoring wavelength" and "Full peak", but not under ' +
      '"Worst case", which already covers the whole range.',
  },
  matchHeight: {
    title: 'Match height',
    short:
      'Stretches the measured curve to the same height as the predicted one so the shapes can be ' +
      'compared. Its heights are then no longer real absorbance.',
    more:
      'On by default, because the usual question is whether the peaks line up, not whether the ' +
      'app guessed the strength right. The legend shows the factor it used. Turn it off to see ' +
      'what the instrument actually read, which is also how you check the strength prediction.',
  },
  sizingBasis: {
    title: 'Size dilution by',
    short: 'Which reading the dilution is calculated from.',
    more:
      'Worst case assumes the strongest the well could ever be, so it never saturates whatever ' +
      'the reaction does. Full peak uses the tallest peak at your assumed conversion. Monitoring ' +
      'wavelength uses the colour where product and starting material differ most.',
  },
};

/**
 * A small question mark beside a label. Hovering says what the thing is.
 *
 * Deliberately not a click-to-open popover: it has to cost nothing to use and nothing to ignore,
 * so an expert scanning the panel never has to dismiss anything.
 */
export const UvTermHelp: React.FC<{ term: keyof typeof UV_TERMS | string; style?: React.CSSProperties }> = ({
  term,
  style,
}) => {
  const t = UV_TERMS[term];
  if (!t) return null;
  // A span carries the native tooltip: putting <title> inside the icon's svg depends on how the
  // icon library forwards children, and this does not.
  return (
    <span
      title={`${t.title} — ${t.short}`}
      aria-label={`${t.title}: ${t.short}`}
      style={{ display: 'inline-flex', alignItems: 'center', cursor: 'help', ...style }}
    >
      <HelpCircle size={12} style={{ color: 'var(--mut)', flexShrink: 0 }} />
    </span>
  );
};

/** The same text as a plain string, for a title attribute on a control. */
export function uvTip(term: keyof typeof UV_TERMS | string): string {
  const t = UV_TERMS[term];
  return t ? `${t.title} — ${t.short}` : '';
}

/**
 * A collapsed "what do these mean?" card. Closed by default so it costs an expert one line of
 * screen and nothing else, and open it is the whole vocabulary of the panel in plain words.
 */
export const UvGlossaryCard: React.FC<{ terms: Array<keyof typeof UV_TERMS | string>; title?: string }> = ({
  terms,
  title = 'What do these mean?',
}) => {
  const [open, setOpen] = useState(false);
  const picked = terms.map((k) => UV_TERMS[k]).filter(Boolean);
  if (!picked.length) return null;

  return (
    <div className="card" style={{ padding: open ? '10px 14px 13px' : '8px 14px' }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          background: 'none',
          border: 'none',
          padding: 0,
          cursor: 'pointer',
          color: 'var(--fg2)',
          fontSize: 12.5,
          fontWeight: 600,
        }}
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <HelpCircle size={13} />
        {title}
        {!open && (
          <span style={{ fontWeight: 400, color: 'var(--mut)' }}>
            — plain-language guide to every control on this page
          </span>
        )}
      </button>

      {open && (
        <div style={{ marginTop: 10, display: 'grid', gap: 9 }}>
          {picked.map((t) => (
            <div key={t.title} style={{ fontSize: 12.5, lineHeight: 1.5 }}>
              <strong style={{ color: 'var(--fg)' }}>{t.title}</strong>{' '}
              <span style={{ color: 'var(--fg2)' }}>{t.short}</span>
              {t.more && (
                <div style={{ color: 'var(--mut)', marginTop: 2 }}>{t.more}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

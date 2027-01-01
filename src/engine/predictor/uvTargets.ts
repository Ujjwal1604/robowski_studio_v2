// Robowski Studio - One answer to "what counts as a good reading?", shared by the whole UV section.
//
// This existed twice. The spectrum viewer planned dilutions into 0.50-1.00 AU while the plate
// forecast aimed at 0.30-0.70, so the same sample, on the same instrument, was called correctly
// diluted by one tab and wrongly diluted by the other, with nothing on screen explaining the
// disagreement. Two numbers that must agree should only be written down once.

/**
 * The default window a diluted sample should read in.
 *
 * A spectrophotometer is most precise near 0.43 AU, where the error from photon-counting noise is
 * at its smallest; precision falls away gently on either side. The ceiling matters more than the
 * floor. Below about 0.1 AU a reading is mostly noise, but it is still a reading. Above roughly
 * 1.5 AU stray light inside the instrument starts adding absorbance that is not in the sample, and
 * the number looks perfectly reasonable while being wrong - the worst kind of error. 0.30-0.70
 * straddles the optimum with room on both sides for the model's own uncertainty.
 */
export const DEFAULT_TARGET_MIN_AU = 0.3;
export const DEFAULT_TARGET_MAX_AU = 0.7;

/** Where the instrument is most precise. Drawn on charts as the ideal to aim at. */
export const OPTIMAL_ABSORBANCE_AU = 0.434;

/** Said in plain words wherever the window is shown. */
export const TARGET_WINDOW_EXPLANATION =
  `Aim for ${DEFAULT_TARGET_MIN_AU.toFixed(2)}-${DEFAULT_TARGET_MAX_AU.toFixed(2)} absorbance. ` +
  `The instrument is most accurate near ${OPTIMAL_ABSORBANCE_AU} AU. Much below this the reading ` +
  `is mostly noise; much above it, light leaking inside the instrument inflates the number ` +
  `without looking wrong.`;

/**
 * Where a reading stops being worth trusting, whatever the instrument claims it can measure.
 *
 * A NanoDrop pedestal is specified to 300 AU on the 10 mm-equivalent scale, and that number is
 * about the hardware, not about the chemistry: above roughly 1.5 AU stray light inside any
 * spectrophotometer adds absorbance that is not in the sample, and Beer's law quietly stops being
 * a straight line. The viewer used to call a 5 AU peak healthy because it was under the pedestal's
 * ceiling, while the forecast was sizing dilutions to land under 0.7 - the same sample, called
 * fine by one tab and ten times too strong by the other.
 */
export const TRUSTWORTHY_MAX_AU = 1.5;

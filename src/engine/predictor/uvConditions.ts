// Robowski Studio - the conditions a UV-Vis reading was taken under, in one place.
//
// A spectrum on its own is just a curve. What turns it into chemistry is the cell it was read in,
// the blank it was read against and how far the sample was diluted to get there. The spectrum
// viewer and the plate forecast each used to keep their own copy of all three, so the same file
// could be a 1 mm reading against one blank on one tab and a 1 cm reading against another on the
// next, with nothing on screen admitting they disagreed. Absorbance is linear in pathlength and in
// dilution, so each of those is a clean factor of ten or more in the answer - and a shape-only
// comparison hides it perfectly.
//
// One object, owned by whoever holds the dataset, handed to both tabs.

/** How a loaded UV-Vis dataset was measured. Shared by every tab that reads it. */
export interface UvMeasurementConditions {
  /** Cell pathlength in cm. 1.0 for a 10 mm cuvette or a 10 mm-normalized NanoDrop reading. */
  pathlengthCm: number;
  /** Spectrum id used as the blank. Empty means raw, with nothing subtracted. */
  blankSpectrumId: string;
  /** Flatten the 650-720 nm tail to zero after the blank, to take out scatter and drift. */
  zeroBaseline: boolean;
}

export const DEFAULT_UV_CONDITIONS: UvMeasurementConditions = {
  pathlengthCm: 1.0,
  blankSpectrumId: '',
  zeroBaseline: true,
};

/**
 * The dilution factor written into a sample name, or null when there is none.
 *
 * Reads the forms that turn up in exported NanoDrop names: `A1x10`, `A1dil10`, `Rxn_10x`,
 * `well B2 1:50`, `C3_20-fold`. The factor is the single most important number about a reading
 * that the spectrum file itself does not carry, and it is nearly always in the name, so it is
 * worth reading rather than asking for.
 *
 * Deliberately conservative: `x` is only read as "times" when the character before it is not a
 * letter, so `max20` is not a 20-fold dilution, and `A10` is not a 10-fold one.
 */
export function parseDilutionFactorFromName(rawName: string): number | null {
  const s = (rawName || '').trim();
  if (!s) return null;

  const accept = (raw: string | undefined): number | null => {
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 1 || v > 1e5) return null;
    return v;
  };

  // "dil10", "A1_dilution 25", "diluted 4x"
  const dil = s.match(/(?:^|[^a-z])dil(?:ution|uted)?[\s_:-]*(\d+(?:\.\d+)?)/i);
  if (dil) {
    const v = accept(dil[1]);
    if (v != null) return v;
  }

  // "1:50", "1 to 50"
  const ratio = s.match(/(?:^|[^0-9.])1\s*(?::|to)\s*(\d+(?:\.\d+)?)(?=$|[^0-9.])/i);
  if (ratio) {
    const v = accept(ratio[1]);
    if (v != null) return v;
  }

  // "x10" straight after a well label, as in "A1x10". Checked before the "10x" form, or the "1x"
  // inside "A1x10" would be read as a 1-fold dilution.
  const xFirst = s.match(/(?:^|[^a-z])x\s*(\d+(?:\.\d+)?)(?=$|[^0-9.])/i);
  if (xFirst) {
    const v = accept(xFirst[1]);
    if (v != null) return v;
  }

  // "10x", "20-fold"
  const xLast = s.match(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*[-_]?\s*(?:x|fold)(?=$|[^a-z0-9.])/i);
  if (xLast) {
    const v = accept(xLast[1]);
    if (v != null) return v;
  }

  return null;
}

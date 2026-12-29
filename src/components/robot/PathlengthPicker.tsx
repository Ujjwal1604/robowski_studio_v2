import React, { useEffect, useState } from 'react';

/** The presets, in cm, with what each one actually is on the bench. */
const PRESETS: Array<{ cm: number; label: string; title: string }> = [
  {
    cm: 1.0,
    label: '10 mm Cuvette',
    title: '10 mm (1.0 cm) standard cuvette or 10 mm-normalized NanoDrop reading',
  },
  {
    cm: 0.1,
    label: '1 mm Pedestal',
    title: '1.0 mm (0.1 cm) longest NanoDrop pedestal drop gap',
  },
  {
    cm: 0.01,
    label: '0.1 mm Pedestal',
    title: '0.1 mm (0.01 cm) NanoDrop mid-range pedestal gap',
  },
  {
    cm: 0.005,
    label: '0.05 mm ND Auto',
    title: '0.05 mm (0.005 cm) NanoDrop 2000/2000c minimum auto-range gap for concentrated samples',
  },
];

const isPreset = (cm: number) => PRESETS.some((p) => p.cm === cm);

export interface PathlengthPickerProps {
  /** Pathlength in centimetres. */
  value: number;
  onChange: (cm: number) => void;
  /** Hides the "Path" caption, for callers that label it themselves. */
  hideLabel?: boolean;
}

/**
 * Pathlength chooser: the four gaps this lab actually uses, plus anything else.
 *
 * Absorbance is linear in pathlength, so a reading taken in a 1 mm cell against a 10 mm default is
 * out by a factor of ten. The presets cover the common cases; the custom box exists because plate
 * readers, flow cells and short-path cuvettes are none of them.
 */
export const PathlengthPicker: React.FC<PathlengthPickerProps> = ({
  value,
  onChange,
  hideLabel,
}) => {
  const [custom, setCustom] = useState(!isPreset(value));
  // What the user is typing, in mm, which is how pathlengths are written on the hardware.
  const [draftMm, setDraftMm] = useState(() => String(value * 10));

  // A value set from elsewhere (a loaded run, say) should move the control with it.
  useEffect(() => {
    if (!isPreset(value)) {
      setCustom(true);
      setDraftMm((prev) => (Number(prev) / 10 === value ? prev : String(value * 10)));
    }
  }, [value]);

  const commitMm = (text: string) => {
    setDraftMm(text);
    const mm = Number(text);
    if (Number.isFinite(mm) && mm > 0) onChange(mm / 10);
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      {!hideLabel && (
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg2)' }}>Path</span>
      )}
      <div className="seg sm">
        {PRESETS.map((p) => (
          <button
            key={p.cm}
            type="button"
            className={!custom && value === p.cm ? 'on' : ''}
            onClick={() => {
              setCustom(false);
              onChange(p.cm);
            }}
            title={p.title}
          >
            {p.label}
          </button>
        ))}
        <button
          type="button"
          className={custom ? 'on' : ''}
          onClick={() => {
            setCustom(true);
            const mm = Number(draftMm);
            if (Number.isFinite(mm) && mm > 0) onChange(mm / 10);
          }}
          title="Any other pathlength, such as a plate reader well, a flow cell or a short-path cuvette"
        >
          Custom
        </button>
      </div>

      {custom && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="number"
            step="0.01"
            min="0.001"
            value={draftMm}
            onChange={(e) => commitMm(e.target.value)}
            style={{ width: 72 }}
            aria-label="Custom pathlength in millimetres"
          />
          <span style={{ fontSize: 12, color: 'var(--mut)' }}>
            mm{Number(draftMm) > 0 ? ` (${(Number(draftMm) / 10).toFixed(4)} cm)` : ''}
          </span>
        </span>
      )}
    </div>
  );
};

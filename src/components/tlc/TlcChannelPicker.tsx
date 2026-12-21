import React, { useCallback, useState } from 'react';
import type { TlcChannelNorm } from '../../engine/tlcAnalysisPipeline';

const KEY = 'robowski.tlcAnalysis.excludedChannels';
const ALL: TlcChannelNorm[] = ['UV254', 'UV366', 'White'];
const LABEL: Record<TlcChannelNorm, string> = { UV254: 'UV 254 nm', UV366: 'UV 366 nm', White: 'Visible' };

function readExcluded(): TlcChannelNorm[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v.filter((c): c is TlcChannelNorm => ALL.includes(c)) : [];
  } catch {
    return [];
  }
}

/** Channels left out of plate comparisons (remembered in this browser, shared by the Analysis tabs). */
export function useExcludedTlcChannels(): [TlcChannelNorm[], (next: TlcChannelNorm[]) => void] {
  const [excluded, setState] = useState<TlcChannelNorm[]>(readExcluded);
  const set = useCallback((next: TlcChannelNorm[]) => {
    setState(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable: keep the choice for this session only */
    }
  }, []);
  return [excluded, set];
}

/** Tick boxes for the channels to compare; at least one stays ticked. */
export const TlcChannelTicks: React.FC<{
  present: TlcChannelNorm[];
  excluded: TlcChannelNorm[];
  onChange: (next: TlcChannelNorm[]) => void;
}> = ({ present, excluded, onChange }) => {
  const shown = ALL.filter((c) => present.includes(c));
  if (shown.length < 2) return null;
  const kept = shown.filter((c) => !excluded.includes(c));
  return (
    <span
      style={{ display: 'inline-flex', alignItems: 'center', gap: 10, fontSize: 12 }}
      title="Channels to compare. A channel you did not use (e.g. no stain) can be left out so it does not lower the combined score."
    >
      <span style={{ fontWeight: 600, color: 'var(--fg2)' }}>Compare:</span>
      {shown.map((c) => {
        const on = !excluded.includes(c);
        return (
          <label key={c} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={on}
              disabled={on && kept.length === 1}
              onChange={() => onChange(on ? [...excluded, c] : excluded.filter((x) => x !== c))}
            />
            {LABEL[c]}
          </label>
        );
      })}
    </span>
  );
};

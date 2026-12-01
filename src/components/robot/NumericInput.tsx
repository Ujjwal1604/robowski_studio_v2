import React, { useEffect, useRef, useState } from 'react';

export interface NumericInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    'value' | 'onChange' | 'type' | 'min' | 'max' | 'step'
  > {
  value: number;
  onChange: (next: number) => void;
  min?: number;
  max?: number;
  step?: number | 'any';
  /** Round committed values to an integer. Defaults to true unless step is 'any' or fractional (< 1). */
  integer?: boolean;
  /** Value to restore if user clears the field and blurs. Defaults to the current `value`. */
  fallback?: number;
}

/**
 * Keyboard-friendly numeric input that lets users backspace, clear, and type multi-digit
 * or negative numbers freely without snapping or clamping mid-keystroke.
 * Valid in-range values update live; out-of-range or empty drafts clamp cleanly on blur / Enter.
 */
export const NumericInput: React.FC<NumericInputProps> = ({
  value,
  onChange,
  min,
  max,
  step = 1,
  integer,
  fallback,
  onFocus,
  onBlur,
  onKeyDown,
  ...rest
}) => {
  const shouldRound =
    integer !== undefined
      ? integer
      : step !== 'any' && Number.isInteger(step) && step >= 1;

  const [draft, setDraft] = useState<string>(() =>
    Number.isFinite(value) ? String(value) : ''
  );
  const focusedRef = useRef<boolean>(false);
  const lastEmittedRef = useRef<number>(value);

  useEffect(() => {
    // Sync external updates (preset switches, "Use Live Z", Swap, etc.)
    if (!focusedRef.current || value !== lastEmittedRef.current) {
      setDraft(Number.isFinite(value) ? String(value) : '');
      lastEmittedRef.current = value;
    }
  }, [value]);

  const clampAndNormalize = (n: number): number => {
    let v = shouldRound ? Math.round(n) : n;
    if (min !== undefined && v < min) v = min;
    if (max !== undefined && v > max) v = max;
    return v;
  };

  const commitDraft = (raw: string) => {
    const trimmed = raw.trim();
    const parsed = trimmed === '' ? NaN : Number(trimmed);
    const base = Number.isFinite(parsed)
      ? parsed
      : fallback !== undefined
      ? fallback
      : value;
    const finalVal = clampAndNormalize(base);
    setDraft(String(finalVal));
    lastEmittedRef.current = finalVal;
    if (finalVal !== value) {
      onChange(finalVal);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDraft(raw);

    const trimmed = raw.trim();
    if (
      trimmed === '' ||
      trimmed === '-' ||
      trimmed === '+' ||
      trimmed === '.' ||
      trimmed === '-.' ||
      trimmed.endsWith('.')
    ) {
      return;
    }

    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;

    const normalized = shouldRound ? Math.round(parsed) : parsed;
    const inMin = min === undefined || normalized >= min;
    const inMax = max === undefined || normalized <= max;
    if (inMin && inMax) {
      lastEmittedRef.current = normalized;
      if (normalized !== value) {
        onChange(normalized);
      }
    }
  };

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      step={step}
      value={draft}
      onFocus={(e) => {
        focusedRef.current = true;
        onFocus?.(e);
      }}
      onChange={handleChange}
      onBlur={(e) => {
        focusedRef.current = false;
        commitDraft(e.target.value);
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitDraft((e.target as HTMLInputElement).value);
        } else if (e.key === 'Escape') {
          setDraft(Number.isFinite(value) ? String(value) : '');
          lastEmittedRef.current = value;
          (e.target as HTMLInputElement).blur();
        }
        onKeyDown?.(e);
      }}
    />
  );
};

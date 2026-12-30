// Robowski Studio - Entering a measured molar absorptivity against a structure.
//
// The global epsilon scale corrects every compound at once, which is right when the whole plate is
// off by a common factor and wrong when one compound's class average is simply not its value. This
// is the per-compound answer: one real number, for one structure, used everywhere that structure
// appears.
import React, { useCallback, useMemo, useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import {
  listMeasuredEpsilon,
  removeMeasuredEpsilon,
  saveMeasuredEpsilonToStorage,
  upsertMeasuredEpsilon,
  findMeasuredEpsilon,
  type MeasuredEpsilonEntry,
} from '../../engine/predictor';

/** A compound already on the plate, offered so a SMILES rarely has to be typed by hand. */
export interface EpsilonCandidate {
  name: string;
  smiles: string;
  /** What the model currently says, shown so you can see what you are replacing. */
  predictedLambdaNm: number | null;
  predictedEpsilon: number;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  /** Called after any change, so the panel can re-predict. */
  onChanged: () => void;
  candidates: EpsilonCandidate[];
  rdkit: any;
  /** The run's solvent, used as the default for a new entry. */
  defaultSolvent?: string;
}

interface DraftBand {
  lambdaNm: string;
  epsilon: string;
}

const emptyDraft = (solvent: string) => ({
  name: '',
  smiles: '',
  solvent,
  source: '',
  bands: [{ lambdaNm: '', epsilon: '' }] as DraftBand[],
});

export function MeasuredEpsilonModal({
  isOpen,
  onClose,
  onChanged,
  candidates,
  rdkit,
  defaultSolvent = '',
}: Props) {
  const [draft, setDraft] = useState(() => emptyDraft(defaultSolvent));
  const [saved, setSaved] = useState<MeasuredEpsilonEntry[]>(() => listMeasuredEpsilon());
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setSaved(listMeasuredEpsilon());
    saveMeasuredEpsilonToStorage();
    onChanged();
  }, [onChanged]);

  /** The candidate the draft currently points at, so its predicted bands can be shown. */
  const pickedCandidate = useMemo(
    () => candidates.find((c) => c.smiles === draft.smiles) ?? null,
    [candidates, draft.smiles]
  );

  const existingForDraft = useMemo(
    () => (draft.smiles ? findMeasuredEpsilon(draft.smiles, rdkit) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draft.smiles, rdkit, saved]
  );

  const pickCandidate = (c: EpsilonCandidate) => {
    const already = findMeasuredEpsilon(c.smiles, rdkit);
    setError(null);
    setDraft({
      name: c.name,
      smiles: c.smiles,
      solvent: already?.solvent || defaultSolvent,
      source: already?.source || '',
      bands: already?.bands.length
        ? already.bands.map((b) => ({ lambdaNm: String(b.lambdaNm), epsilon: String(b.epsilon) }))
        : [
            {
              lambdaNm: c.predictedLambdaNm != null ? String(c.predictedLambdaNm) : '',
              epsilon: '',
            },
          ],
    });
  };

  const editSaved = (e: MeasuredEpsilonEntry) => {
    setError(null);
    setDraft({
      name: e.name,
      smiles: e.smiles,
      solvent: e.solvent,
      source: e.source,
      bands: e.bands.map((b) => ({ lambdaNm: String(b.lambdaNm), epsilon: String(b.epsilon) })),
    });
  };

  const setBand = (i: number, key: keyof DraftBand, value: string) => {
    setDraft((d) => ({
      ...d,
      bands: d.bands.map((b, j) => (i === j ? { ...b, [key]: value } : b)),
    }));
  };

  const save = () => {
    const smiles = draft.smiles.trim();
    if (!smiles) {
      setError('Pick a compound, or paste a SMILES.');
      return;
    }
    const bands = draft.bands
      .map((b) => ({ lambdaNm: Number(b.lambdaNm), epsilon: Number(b.epsilon) }))
      .filter((b) => Number.isFinite(b.lambdaNm) && Number.isFinite(b.epsilon) && b.lambdaNm > 0);
    if (!bands.length) {
      setError('Enter at least one band: a wavelength in nm and an ε in M⁻¹cm⁻¹.');
      return;
    }
    const outOfRange = bands.find((b) => b.lambdaNm < 190 || b.lambdaNm > 1100);
    if (outOfRange) {
      setError(`${outOfRange.lambdaNm} nm is outside 190–1100 nm. Check the units.`);
      return;
    }
    upsertMeasuredEpsilon(
      {
        smiles,
        name: draft.name.trim() || smiles,
        solvent: draft.solvent.trim(),
        source: draft.source.trim(),
        bands,
        updatedAt: Date.now(),
      },
      rdkit
    );
    setError(null);
    setDraft(emptyDraft(defaultSolvent));
    refresh();
  };

  const remove = (e: MeasuredEpsilonEntry) => {
    removeMeasuredEpsilon(e.smiles, rdkit);
    refresh();
  };

  if (!isOpen) return null;

  const label: React.CSSProperties = {
    fontSize: 11,
    fontWeight: 600,
    color: 'var(--fg2)',
    display: 'block',
    marginBottom: 4,
  };
  const field: React.CSSProperties = { width: '100%' };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(0,0,0,0.72)',
        backdropFilter: 'blur(3px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: 'var(--panel)',
          border: '1px solid var(--line)',
          borderRadius: 14,
          width: '100%',
          maxWidth: 820,
          maxHeight: '92vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 56px rgba(0,0,0,0.5)',
          overflow: 'hidden',
          color: 'var(--fg)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: '14px 20px',
            borderBottom: '1px solid var(--line)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Measured ε</div>
            <div style={{ fontSize: 12, color: 'var(--fg2)', marginTop: 2 }}>
              A real molar absorptivity for one compound, used instead of its class average.
            </div>
          </div>
          <button type="button" className="btn sm" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>

        <div style={{ padding: '14px 20px', overflowY: 'auto' }}>
          <div
            style={{
              fontSize: 12,
              color: 'var(--fg2)',
              background: 'var(--bg2)',
              border: '1px solid var(--line)',
              borderRadius: 8,
              padding: '9px 11px',
              marginBottom: 14,
              lineHeight: 1.5,
            }}
          >
            Every ε in the model is a class average — what a typical compound of that type absorbs,
            not what yours does. Wavelength is calculated and tested; ε is the guess. A value here
            replaces it everywhere, and is not touched by the global ε Scale.
          </div>

          {candidates.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <span style={label}>Compounds on this plate</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {candidates.map((c) => {
                  const has = findMeasuredEpsilon(c.smiles, rdkit);
                  return (
                    <button
                      key={c.smiles}
                      type="button"
                      className="btn sm"
                      onClick={() => pickCandidate(c)}
                      title={`${c.smiles}\nModel: ${c.predictedLambdaNm ?? '—'} nm, ε ${c.predictedEpsilon.toLocaleString()}`}
                      style={
                        draft.smiles === c.smiles
                          ? { borderColor: 'var(--acc)', color: 'var(--accfg)' }
                          : undefined
                      }
                    >
                      {c.name}
                      {has ? ' ✓' : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}>
            <div>
              <span style={label}>Name</span>
              <input
                type="text"
                style={field}
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="Anthranilic acid"
              />
            </div>
            <div>
              <span style={label}>Solvent it was measured in</span>
              <input
                type="text"
                style={field}
                value={draft.solvent}
                onChange={(e) => setDraft((d) => ({ ...d, solvent: e.target.value }))}
                placeholder="DMSO — leave blank for any"
              />
            </div>
          </div>

          <div style={{ marginBottom: 10 }}>
            <span style={label}>SMILES</span>
            <input
              type="text"
              className="font-mono"
              style={field}
              value={draft.smiles}
              onChange={(e) => setDraft((d) => ({ ...d, smiles: e.target.value }))}
              placeholder="Nc1ccccc1C(=O)O"
            />
          </div>

          {pickedCandidate && (
            <div style={{ fontSize: 11, color: 'var(--fg2)', marginBottom: 10 }}>
              The model currently says{' '}
              <strong className="font-mono">
                {pickedCandidate.predictedLambdaNm ?? '—'} nm, ε{' '}
                {pickedCandidate.predictedEpsilon.toLocaleString()}
              </strong>
              .
            </div>
          )}

          <span style={label}>Measured bands</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
            {draft.bands.map((b, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="number"
                  className="font-mono tabular-nums numField"
                  value={b.lambdaNm}
                  onChange={(e) => setBand(i, 'lambdaNm', e.target.value)}
                  aria-label={`Band ${i + 1} wavelength in nm`}
                  placeholder="335"
                />
                <span style={{ fontSize: 11, color: 'var(--fg2)' }}>nm</span>
                <input
                  type="number"
                  className="font-mono tabular-nums"
                  style={{ width: 120 }}
                  value={b.epsilon}
                  onChange={(e) => setBand(i, 'epsilon', e.target.value)}
                  aria-label={`Band ${i + 1} molar absorptivity`}
                  placeholder="4388"
                />
                <span style={{ fontSize: 11, color: 'var(--fg2)' }}>M⁻¹cm⁻¹</span>
                {draft.bands.length > 1 && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() =>
                      setDraft((d) => ({ ...d, bands: d.bands.filter((_, j) => j !== i) }))
                    }
                    title="Drop this band"
                    style={{ height: 26, padding: '0 7px' }}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              setDraft((d) => ({ ...d, bands: [...d.bands, { lambdaNm: '', epsilon: '' }] }))
            }
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginBottom: 12 }}
          >
            <Plus size={12} /> Another band
          </button>

          <div style={{ marginBottom: 12 }}>
            <span style={label}>Where it came from</span>
            <input
              type="text"
              style={field}
              value={draft.source}
              onChange={(e) => setDraft((d) => ({ ...d, source: e.target.value }))}
              placeholder="NanoDrop 2026-12-30 · or a CoA lot, or a DOI"
            />
          </div>

          {error && (
            <div style={{ fontSize: 12, color: 'var(--bad, #f87171)', marginBottom: 10 }}>{error}</div>
          )}

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button type="button" className="btn sm primary" onClick={save}>
              {existingForDraft ? 'Update' : 'Save'}
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setDraft(emptyDraft(defaultSolvent));
                setError(null);
              }}
            >
              Clear
            </button>
            {existingForDraft && (
              <span style={{ fontSize: 11, color: 'var(--fg2)' }}>
                This structure already has an entry; saving replaces it.
              </span>
            )}
          </div>

          <div
            style={{
              marginTop: 18,
              paddingTop: 14,
              borderTop: '1px solid var(--line)',
            }}
          >
            <span style={label}>Saved ({saved.length})</span>
            {saved.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--fg2)' }}>
                Nothing yet. Everything is using the model's class averages.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {saved.map((e) => (
                  <div
                    key={e.smiles}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      border: '1px solid var(--line)',
                      borderRadius: 8,
                      padding: '7px 10px',
                      background: 'var(--bg2)',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 12, fontWeight: 600 }}>{e.name}</div>
                      <div
                        className="font-mono tabular-nums"
                        style={{ fontSize: 11, color: 'var(--fg2)' }}
                      >
                        {e.bands
                          .map((b) => `${b.lambdaNm} nm / ε ${b.epsilon.toLocaleString()}`)
                          .join('  ·  ')}
                        {e.solvent ? `  ·  ${e.solvent}` : ''}
                      </div>
                      {e.source && (
                        <div style={{ fontSize: 10.5, color: 'var(--fg2)', opacity: 0.8 }}>
                          {e.source}
                        </div>
                      )}
                    </div>
                    <button type="button" className="btn sm" onClick={() => editSaved(e)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => remove(e)}
                      title="Remove, and go back to the predicted value"
                      style={{ padding: '0 7px' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

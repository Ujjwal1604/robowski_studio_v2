import React, { useCallback, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ClipboardPaste, FlaskConical, Loader2, Upload } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  buildSampleListPlate,
  parseSampleList,
  type ResolvedSampleRow,
  type SampleListPlate,
  type SampleListRow,
  type StructureSource,
} from '../../engine/predictor/sampleList';
import { resolveChemicalNameToSmiles } from '../ui/ChemicalStructure';
import { PlateUvPredictorPanel } from './PlateUvPredictorPanel';
import type { ParsedNanoDropDataset } from '../../utils/nanodropParser';
import type { UvMeasurementConditions } from '../../engine/predictor/uvConditions';

const SOLVENT_CHOICES = [
  'DMSO',
  'Acetonitrile',
  'Methanol',
  'Ethanol',
  'Water',
  'THF',
  'DCM',
  'Chloroform',
  'Ethyl Acetate',
  'Hexane',
  'Toluene',
  '1,4-Dioxane',
  'DMF / DMAc',
  'Acetone',
];

const EXAMPLE = `Compound Name\tCAS No\tSMILES\tConcentration (mM)
Anthranilic acid\t118-92-3\tNc1ccccc1C(=O)O\t25
2-Hydrazinoquinoline\t15793-77-8\t\t12.5
Ethyl benzoylacetate\t94-02-0\tCCOC(=O)CC(=O)c1ccccc1\t25`;

const SOURCE_LABEL: Record<StructureSource, { text: string; color: string }> = {
  pasted: { text: 'pasted', color: 'var(--mut)' },
  library: { text: 'library', color: '#16a34a' },
  pubchem: { text: 'PubChem', color: '#d97706' },
  unresolved: { text: 'not found', color: '#dc2626' },
};

interface SampleListDilutionPanelProps {
  measuredDataset: ParsedNanoDropDataset | null;
  onMeasuredDatasetChange?: (dataset: ParsedNanoDropDataset | null) => void;
  /** Passed straight through: a sample list is read in the same cell, against the same blank. */
  conditions?: UvMeasurementConditions;
  onConditionsChange?: (next: UvMeasurementConditions) => void;
}

/**
 * Dilution planning for a pasted list of compounds.
 *
 * This panel only turns text into a plate. Everything after that - the forecast, the heatmap, the
 * well cards, the spectra, the dilution column, the CSV, the measured-spectrum calibration - is
 * PlateUvPredictorPanel, unchanged, so a sample list and a 54-well run are read the same way.
 */
export const SampleListDilutionPanel: React.FC<SampleListDilutionPanelProps> = ({
  measuredDataset,
  onMeasuredDatasetChange,
  conditions,
  onConditionsChange,
}) => {
  const { lib, toast } = useApp();

  const [raw, setRaw] = useState('');
  const [solvent, setSolvent] = useState('DMSO');
  /** Used for any row that did not bring its own concentration. A pasted value always wins. */
  const [defaultConcMm, setDefaultConcMm] = useState(10);
  const [usePubChem, setUsePubChem] = useState(true);
  const [plate, setPlate] = useState<SampleListPlate | null>(null);
  const [sources, setSources] = useState<ResolvedSampleRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const rows = useMemo(() => parseSampleList(raw), [raw]);

  /** Name and CAS index over the user's own reagent library, rebuilt only when the library changes. */
  const libIndex = useMemo(() => {
    const byCas = new Map<string, string>();
    const byName = new Map<string, string>();
    for (const item of lib) {
      if (!item.smiles) continue;
      const cas = (item.cas || '').trim();
      if (cas) byCas.set(cas, item.smiles);
      for (const label of [item.name, item.iupac]) {
        const key = (label || '').trim().toLowerCase();
        if (key) byName.set(key, item.smiles);
      }
    }
    return { byCas, byName };
  }, [lib]);

  const resolveRow = useCallback(
    async (row: SampleListRow): Promise<ResolvedSampleRow> => {
      if (row.smiles) return { row, smiles: row.smiles, source: 'pasted' };

      const fromLib =
        (row.cas && libIndex.byCas.get(row.cas.trim())) ||
        (row.name && libIndex.byName.get(row.name.trim().toLowerCase())) ||
        '';
      if (fromLib) return { row, smiles: fromLib, source: 'library' };

      if (usePubChem) {
        const term = (row.cas || '').trim() || (row.name || '').trim();
        if (term) {
          try {
            const hit = await resolveChemicalNameToSmiles(term);
            if (hit?.smiles) return { row, smiles: hit.smiles, source: 'pubchem' };
          } catch {
            // Offline, or PubChem is down. The row stays unresolved, which the panel reports.
          }
        }
      }

      return { row, smiles: '', source: 'unresolved' };
    },
    [libIndex, usePubChem]
  );

  const build = useCallback(async () => {
    if (!rows.length) {
      toast('Nothing to work with. Paste a list first.');
      return;
    }
    setBusy(true);
    try {
      const resolved: ResolvedSampleRow[] = [];
      for (let i = 0; i < rows.length; i++) {
        setProgress(`Row ${i + 1} of ${rows.length}: ${rows[i].name || rows[i].cas || rows[i].smiles}`);
        resolved.push(await resolveRow(rows[i]));
      }
      setSources(resolved);

      const built = buildSampleListPlate(resolved, {
        solvent,
        runName: 'Sample list',
        defaultConcentrationMm: defaultConcMm,
      });
      setPlate(built);

      const missing = built.skipped.length;
      toast(
        missing
          ? `Built ${built.run.rows.length} samples. ${missing} could not be used.`
          : `Built ${built.run.rows.length} samples.`
      );
    } catch (err: any) {
      toast(`Could not build the list: ${err?.message || err}`);
    } finally {
      setBusy(false);
      setProgress('');
    }
  }, [rows, resolveRow, solvent, defaultConcMm, toast]);

  /** How many rows will fall back to the typed default, so the label can say so. */
  const rowsUsingDefault = useMemo(
    () => rows.filter((r) => !(r.concentrationMm > 0)).length,
    [rows]
  );

  const onFile = async (file: File | null) => {
    if (!file) return;
    try {
      setRaw(await file.text());
      setPlate(null);
    } catch {
      toast('That file could not be read.');
    }
  };

  const header = (
    <div className="card" style={{ padding: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <ClipboardPaste size={15} />
        <strong style={{ fontSize: 13.5 }}>Your samples</strong>
        <span style={{ fontSize: 12, color: 'var(--mut)' }}>
          One per line. Any mix of name, CAS number and SMILES, plus a concentration.
        </span>
      </div>

      <textarea
        value={raw}
        onChange={(e) => {
          setRaw(e.target.value);
          setPlate(null);
        }}
        spellCheck={false}
        placeholder={EXAMPLE}
        style={{
          width: '100%',
          minHeight: 120,
          fontFamily: 'var(--mono, ui-monospace, monospace)',
          fontSize: 12.5,
          padding: 10,
          borderRadius: 8,
          border: '1px solid var(--line2)',
          background: 'var(--bg2)',
          color: 'var(--fg)',
          resize: 'vertical',
        }}
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8, alignItems: 'center' }}>
        <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
          <Upload size={13} /> Load a file
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".csv,.tsv,.txt"
          style={{ display: 'none' }}
          onChange={(e) => {
            void onFile(e.target.files?.[0] || null);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setRaw(EXAMPLE);
            setPlate(null);
          }}
        >
          Use the example
        </button>

        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
          <span style={{ fontWeight: 600, color: 'var(--fg2)' }}>Solvent</span>
          <select
            value={solvent}
            onChange={(e) => {
              setSolvent(e.target.value);
              setPlate(null);
            }}
          >
            {SOLVENT_CHOICES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>

        <label
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}
          title="Used for any row that does not carry its own concentration. A concentration in the pasted text or the loaded file always wins."
        >
          <span style={{ fontWeight: 600, color: 'var(--fg2)' }}>Concentration</span>
          <input
            type="number"
            step="0.5"
            min="0.001"
            value={defaultConcMm}
            onChange={(e) => {
              setDefaultConcMm(Math.max(0.001, Number(e.target.value) || 10));
              setPlate(null);
            }}
            className="font-mono tabular-nums numField"
            aria-label="Default concentration in millimolar"
          />
          <span style={{ color: 'var(--mut)' }}>
            mM
            {rows.length > 0 &&
              (rowsUsingDefault === 0
                ? ' (every row brought its own)'
                : rowsUsingDefault === rows.length
                  ? ' (all rows)'
                  : ` (${rowsUsingDefault} of ${rows.length} rows)`)}
          </span>
        </label>

        <label
          style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}
          title="Rows with no SMILES and no match in your library are looked up on PubChem, which sends the name or CAS number over the internet."
        >
          <input
            type="checkbox"
            checked={usePubChem}
            onChange={(e) => setUsePubChem(e.target.checked)}
          />
          <span style={{ fontWeight: 600, color: 'var(--fg2)' }}>Look unknowns up on PubChem</span>
        </label>

        <span style={{ fontSize: 12, color: 'var(--mut)' }}>
          {rows.length ? `${rows.length} rows read` : 'nothing read yet'}
        </span>

        <button
          type="button"
          className="btn pri"
          onClick={() => void build()}
          disabled={busy || !rows.length}
          style={{ marginLeft: 'auto' }}
        >
          {busy ? <Loader2 size={14} className="spin" /> : <FlaskConical size={14} />}
          {busy ? 'Working...' : 'Build the plate'}
        </button>
      </div>

      {busy && progress && (
        <div style={{ fontSize: 12, color: 'var(--mut)', marginTop: 8 }}>{progress}</div>
      )}

      {/* Where each structure came from, which is the one thing the plate panel cannot know. */}
      {sources.length > 0 && !busy && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
          {sources.map((s, i) => {
            const label = SOURCE_LABEL[s.source];
            return (
              <span
                key={i}
                style={{
                  fontSize: 11.5,
                  padding: '2px 8px',
                  borderRadius: 999,
                  border: '1px solid var(--line2)',
                  color: 'var(--fg2)',
                }}
                title={s.smiles || 'no structure found'}
              >
                {s.row.name || s.row.cas || `row ${s.row.lineNumber}`}{' '}
                <span style={{ color: label.color, fontWeight: 600 }}>{label.text}</span>
              </span>
            );
          })}
        </div>
      )}

      {plate && plate.skipped.length > 0 && (
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 5 }}>
          {plate.skipped.map((s, i) => (
            <div
              key={i}
              style={{ display: 'flex', gap: 8, fontSize: 12, color: 'var(--fg2)', alignItems: 'flex-start' }}
            >
              <AlertTriangle size={13} style={{ marginTop: 2, flexShrink: 0 }} />
              <span>
                <strong>{s.row.name || s.row.cas || `row ${s.row.lineNumber}`}:</strong> {s.reason}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const emptyState = (
    <div className="card" style={{ padding: '28px 24px', textAlign: 'center' }}>
      <FlaskConical size={26} style={{ color: 'var(--mut)', margin: '0 auto 10px' }} />
      <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--fg)', marginBottom: 6 }}>
        Nothing built yet
      </div>
      <div style={{ fontSize: 13, color: 'var(--mut)', maxWidth: 460, margin: '0 auto' }}>
        Paste your compounds above and press Build the plate. Each sample becomes one well, and the
        same forecast the 54-well predictor runs gives you a dilution for each.
      </div>
    </div>
  );

  return (
    <PlateUvPredictorPanel
      conditions={conditions}
      onConditionsChange={onConditionsChange}
      measuredDataset={measuredDataset}
      onMeasuredDatasetChange={onMeasuredDatasetChange}
      stateOverride={plate?.state ?? null}
      runOverride={plate?.run ?? null}
      header={header}
      emptyState={emptyState}
      skipReactionPrediction
      callerOwnsPlate
    />
  );
};

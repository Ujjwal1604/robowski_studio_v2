import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../../context/AppContext';
import {
  SUPPORTED_SOLVENTS,
  readTableFile,
  buildStockPrepPlan,
  catalogueCsv,
  VIAL_PLATE_IDS,
  catalogueSheetHtml,
  defaultStockPrepSettings,
  PLAUSIBLE_SOLID_DENSITY_MAX,
  PLAUSIBLE_SOLID_DENSITY_MIN,
  stockPrepWorkbookBytes,
  weighingWorksheetHtml,
  volumetricBenchSheetHtml,
  bottleSchedule,
  duplicateIdsToDrop,
  fetchWikidataFacts,
  reconcile,
  molarMassCheck,
  densityConflictCostPct,
  DENSITY_AGREEMENT_PCT,
  type SourcedValue,
  type StockPrepSettings,
  type StockPrepSubstrate,
  type SolventBottle,
} from '../../engine';
import { ChemicalStructure, resolveChemicalNameToSmiles } from '../ui/ChemicalStructure';
import {
  getRDKitInstance,
  computeMolecularWeightFromSmiles,
  computeInchiFromSmiles,
} from '../../utils/rdkit';
import { loadStockPrepDraft, saveStockPrepDraft } from '../../context/storage';
import type { LibraryReagent } from '../../types';

const newId = () => Math.random().toString(36).slice(2, 10);

/**
 * The rest of the app writes density 0 for "it is a solid and we do not know its density",
 * so 0 and undefined both mean unknown here.
 */
const knownDensity = (x: { density?: number }): boolean => Number(x.density) > 0;

function downloadBytes(filename: string, bytes: Uint8Array, mime: string): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Shows a printable sheet in a new tab. If the browser blocks the popup the sheet is
 * downloaded instead, so the user is never left with a button that silently does nothing.
 * Returns false when it had to fall back, so the caller can say so.
 */
function openPrintable(html: string, title: string, filename: string): boolean {
  const doc = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${html}</body></html>`;
  const w = window.open('', '_blank');
  if (w) {
    w.document.write(doc);
    w.document.close();
    return true;
  }
  downloadBytes(filename, new TextEncoder().encode(doc), 'text/html;charset=utf-8');
  return false;
}

const nf = (v: any, d = 2) =>
  Number.isFinite(+v) ? (+v).toLocaleString('en-US', { maximumFractionDigits: d }) : '—';

export const CatalogueView: React.FC = () => {
  const { lib, putLib, delLib, toast } = useApp();

  // Everything below that is worth keeping across a refresh is read back once, here. The rest of
  // the app saves a draft per tab; this tab used to be the one that threw your work away.
  const draft = useMemo(() => loadStockPrepDraft(), []);
  const asMap = (ids?: string[]): Record<string, boolean> =>
    Object.fromEntries((ids || []).map((id) => [id, true]));

  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>(() => asMap(draft?.selectedIds));
  const [masses, setMasses] = useState<Record<string, string>>(() => draft?.masses || {});
  // Masses filled from the suggestion rather than read off a balance. Tracked so the robot file
  // and the bench record can say which numbers were measured; typing over one clears the flag.
  const [assumedMass, setAssumedMass] = useState<Record<string, boolean>>(() =>
    asMap(draft?.assumedIds)
  );
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState<StockPrepSettings>(() => ({
    ...defaultStockPrepSettings(),
    solvent: SUPPORTED_SOLVENTS[0] || 'DMSO',
    // Spread last: a draft written by an older version may be missing fields, and the defaults
    // above fill those in rather than leaving the view with undefined numbers.
    ...(draft?.settings || {}),
  }));
  const [bottles, setBottles] = useState<SolventBottle[]>(
    () =>
      draft?.bottles?.length
        ? draft.bottles
        : [
            { plateId: 3, containerId: 0, fillMl: 40 },
            { plateId: 3, containerId: 1, fillMl: 40 },
          ]
  );
  const [vialPlate, setVialPlate] = useState(draft?.vialPlate ?? 0);
  // Which remove button is armed, if any. A second click within a few seconds does the deleting.
  const [armed, setArmed] = useState<'selected' | 'all' | null>(null);
  // Disagreements between the structure, PubChem and Wikidata. Advisory, so they live for the
  // session rather than being written into the library.
  const [issues, setIssues] = useState<Array<{ id: string; name: string; text: string }>>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const setField = (id: string, patch: Partial<LibraryReagent>) => {
    const item = lib.find((x) => x.id === id);
    if (!item) return;
    void putLib({ ...item, ...patch, id, name: patch.name ?? item.name });
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return lib;
    return lib.filter(
      (x) =>
        x.name.toLowerCase().includes(q) ||
        (x.smiles || '').toLowerCase().includes(q) ||
        (x.cas || '').toLowerCase().includes(q) ||
        (x.iupac || '').toLowerCase().includes(q)
    );
  }, [lib, search]);

  const chosen = useMemo(() => lib.filter((x) => selected[x.id]), [lib, selected]);

  const substrates: StockPrepSubstrate[] = useMemo(
    () =>
      chosen.map((x) => ({
        id: x.id,
        name: x.name,
        smiles: x.smiles,
        molarMass: Number(x.molarMass) || 0,
        solidDensity: Number(x.density) > 0 ? Number(x.density) : undefined,
      })),
    [chosen]
  );

  const plan = useMemo(() => {
    const massesMg: Record<string, number> = {};
    for (const [id, v] of Object.entries(masses)) {
      const n = parseFloat(v);
      if (Number.isFinite(n) && n > 0) massesMg[id] = n;
    }
    return buildStockPrepPlan({
      substrates,
      settings,
      bottles,
      massesMg,
      assumedMassIds: Object.keys(assumedMass).filter((id) => assumedMass[id]),
      // Start on the chosen plate and carry on onto the ones after it, so a batch of more
      // than 54 spills onto the next rack instead of failing.
      vialPlates: VIAL_PLATE_IDS.filter((p) => p >= vialPlate),
    });
  }, [substrates, settings, bottles, masses, assumedMass, vialPlate]);

  // Save the worksheet whenever any of it changes, the way the other tabs do. Only ids are kept
  // for the ticks, so a substrate deleted from the catalogue simply stops being ticked.
  useEffect(() => {
    const on = (m: Record<string, boolean>) => Object.keys(m).filter((k) => m[k]);
    saveStockPrepDraft({
      settings,
      bottles,
      vialPlate,
      selectedIds: on(selected),
      masses,
      assumedIds: on(assumedMass),
    });
  }, [settings, bottles, vialPlate, selected, masses, assumedMass]);

  const weighedCount = plan.vials.filter((v) => v.actualMassMg != null).length;
  const assumedCount = plan.vials.filter((v) => v.massAssumed).length;
  const selectedCount = chosen.length;
  // Select-all works on what the search is showing, so you can filter to "acid" and take those.
  const allShownSelected = filtered.length > 0 && filtered.every((x) => selected[x.id]);
  const someShownSelected = filtered.some((x) => selected[x.id]);

  /** Arms a remove button; it goes back to normal on its own if you do not come back to it. */
  const arm = (which: 'selected' | 'all') => {
    setArmed(which);
    window.setTimeout(() => setArmed((cur) => (cur === which ? null : cur)), 6000);
  };

  const setAllShown = (on: boolean) => {
    setSelected((p) => {
      const next = { ...p };
      for (const x of filtered) next[x.id] = on;
      return next;
    });
  };

  /**
   * Deletes a set of substrates, and forgets any weights typed for them. Nothing else in this app
   * opens a browser confirm box, so the buttons arm themselves on the first click instead and this
   * only ever runs on the second.
   */
  const removeMany = async (items: LibraryReagent[]) => {
    if (!items.length) return;
    for (const x of items) await delLib(x.id);
    const gone = new Set(items.map((x) => x.id));
    const drop = (p: Record<string, any>) =>
      Object.fromEntries(Object.entries(p).filter(([id]) => !gone.has(id)));
    setSelected((p) => drop(p));
    setMasses((p) => drop(p) as Record<string, string>);
    setAssumedMass((p) => drop(p) as Record<string, boolean>);
    toast(`Removed ${items.length} substrate${items.length === 1 ? '' : 's'}.`);
  };

  /** Puts the suggested mass into every feasible vial that has no reading yet. */
  const fillSuggestedMasses = () => {
    const nextMasses: Record<string, string> = { ...masses };
    const nextAssumed: Record<string, boolean> = { ...assumedMass };
    let filled = 0;
    for (const v of plan.vials) {
      if (!v.suggestion.feasible) continue;
      const current = parseFloat(nextMasses[v.substrateId] || '');
      if (Number.isFinite(current) && current > 0) continue;
      nextMasses[v.substrateId] = String(v.suggestion.suggestedMg);
      nextAssumed[v.substrateId] = true;
      filled++;
    }
    if (!filled) {
      toast('Every vial already has a mass.');
      return;
    }
    setMasses(nextMasses);
    setAssumedMass(nextAssumed);
    toast(`Filled ${filled} vial(s) with the suggested mass. Weigh to it, and correct any that miss.`);
  };

  // --- Import a table of name + SMILES -------------------------------------------------
  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const sheets = await readTableFile(file);
      const rows = (sheets[0]?.rows || []).filter((r) => r.some((c) => String(c).trim() !== ''));
      if (rows.length < 2) {
        toast('That table needs a header row and at least one substrate.');
        return;
      }
      const headers = rows[0].map((h: any) => String(h || '').trim().toLowerCase());
      const col = (...names: string[]) =>
        headers.findIndex((h: string) => names.some((n) => h === n || h.includes(n)));
      const nameCol = col('name', 'substrate', 'compound', 'chemical', 'reagent');
      const smilesCol = col('smiles', 'structure', 'canonical_smiles', 'isomeric_smiles');
      const mwCol = col('molar_mass', 'mw', 'molecular_weight', 'molweight');
      const densCol = col('density');
      const casCol = col('cas');

      if (nameCol < 0) {
        toast('Could not find a "name" column in that table.');
        return;
      }

      let added = 0;
      let updated = 0;
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        const name = String(r[nameCol] || '').trim();
        if (!name) continue;
        const smiles = smilesCol >= 0 && r[smilesCol] ? String(r[smilesCol]).trim() : undefined;
        const mwVal = mwCol >= 0 ? parseFloat(String(r[mwCol])) : NaN;
        const densVal = densCol >= 0 ? parseFloat(String(r[densCol])) : NaN;
        const cas = casCol >= 0 && r[casCol] ? String(r[casCol]).trim() : undefined;

        const existing = lib.find((x) => x.name.trim().toLowerCase() === name.toLowerCase());
        if (existing) updated++;
        else added++;
        await putLib({
          id: existing ? existing.id : newId(),
          name,
          smiles: smiles ?? existing?.smiles,
          molarMass: Number.isFinite(mwVal) && mwVal > 0 ? mwVal : existing?.molarMass || 0,
          density: Number.isFinite(densVal) && densVal > 0 ? densVal : existing?.density,
          cas: cas ?? existing?.cas,
        });
      }
      toast(`Catalogue: ${added} added, ${updated} updated from ${file.name}.`);
    } catch (err: any) {
      toast(`Could not read that file: ${err?.message || err}`);
    }
    e.target.value = '';
  };

  // --- Fill in what is missing ---------------------------------------------------------
  /**
   * Looks every substrate up in PubChem and Wikidata and compares what comes back against the
   * drawn structure. With `apply` it also fills in what is missing; without it the library is not
   * touched and you only get the report.
   *
   * The two checks are not worth the same. A molar mass that disagrees means the structure and the
   * name are different substances, which ruins the experiment. A density that disagrees moves the
   * final concentration by a few hundredths of a percent, so it is reported with what it costs.
   */
  const runLookup = async (items: LibraryReagent[], apply: boolean) => {
    if (!items.length) {
      toast(apply ? 'Every substrate shown already has its details.' : 'Nothing to check.');
      return;
    }
    setBusy(true);
    const found: Array<{ id: string; name: string; text: string }> = [];
    let filled = 0;
    try {
      const rdkit = await getRDKitInstance();

      // One Wikidata query for the whole batch. The InChI is the exact structure; the CAS is the
      // fallback, and also finds the element items, where Wikidata files iodine's density.
      const inchiOf = new Map<string, string>();
      for (const x of items) {
        if (x.smiles && rdkit) {
          const inchi = computeInchiFromSmiles(rdkit, x.smiles);
          if (inchi) inchiOf.set(x.id, inchi);
        }
      }
      const wikidata = new Map<string, number>();
      try {
        const hits = await fetchWikidataFacts(
          [...new Set(inchiOf.values())],
          [...new Set(items.map((x) => (x.cas || '').trim()).filter(Boolean))]
        );
        for (const h of hits) if (h.densityGPerMl) wikidata.set(h.key, h.densityGPerMl);
      } catch {
        // Wikidata unreachable. PubChem alone is still worth having, so carry on.
      }

      for (const item of items) {
        const patch: Partial<LibraryReagent> = {};
        const structureMw =
          item.smiles && rdkit ? computeMolecularWeightFromSmiles(rdkit, item.smiles) : null;
        if (apply && structureMw && !(Number(item.molarMass) > 0)) patch.molarMass = structureMw;

        // PubChem for what a structure cannot give: density, IUPAC name, and the molar mass filed
        // under this name, which is what the cross-check is for. Query by CAS when there is one.
        const res = await resolveChemicalNameToSmiles((item.cas || '').trim() || item.name);
        if (apply && res) {
          if (res.smiles && !item.smiles) patch.smiles = res.smiles;
          if (res.iupac && !item.iupac) patch.iupac = res.iupac;
        }

        // Does the structure agree with the substance filed under this name?
        const mismatch = molarMassCheck(structureMw || undefined, res?.mw, item.name);
        if (mismatch) found.push({ id: item.id, name: item.name, text: mismatch });

        // Density, in order of trust: what you typed, then PubChem, then Wikidata.
        const inchi = inchiOf.get(item.id);
        const wdDensity =
          (inchi ? wikidata.get(inchi) : undefined) ??
          (item.cas ? wikidata.get(item.cas.trim()) : undefined);
        const sources: SourcedValue[] = [];
        if (knownDensity(item)) sources.push({ source: 'user', value: Number(item.density) });
        if (res?.density) sources.push({ source: 'pubchem', value: res.density });
        if (wdDensity) sources.push({ source: 'wikidata', value: wdDensity });

        const agreed = reconcile(sources, DENSITY_AGREEMENT_PCT, `density of ${item.name}`);
        if (agreed.conflict) {
          const [a, b] = agreed.used;
          const cost = densityConflictCostPct(
            settings.targetConcentrationMm,
            structureMw || Number(item.molarMass) || 0,
            a.value,
            b.value
          );
          found.push({
            id: item.id,
            name: item.name,
            text:
              `${agreed.conflict} At ${settings.targetConcentrationMm} mM that argument is worth ` +
              `${cost.toFixed(3)}% of the final concentration, so it is not what to worry about.`,
          });
        }
        if (apply && agreed.value && !knownDensity(item)) patch.density = agreed.value;

        // A structure we now have but still no mass for.
        if (apply && !(Number(item.molarMass) > 0) && !patch.molarMass && rdkit) {
          const smi = patch.smiles || item.smiles;
          const mw = smi ? computeMolecularWeightFromSmiles(rdkit, smi) : null;
          if (mw) patch.molarMass = mw;
          else if (res?.mw) patch.molarMass = res.mw;
        }

        if (apply && Object.keys(patch).length) {
          await putLib({ ...item, ...patch });
          filled++;
        }
      }
      setIssues(found);
      const tail = found.length
        ? ` ${found.length} disagreement${found.length === 1 ? '' : 's'} to look at.`
        : ' Everything the sources had agreed.';
      toast(
        (apply
          ? filled
            ? `Filled details for ${filled} substrate(s).`
            : 'Could not find anything new for these substrates.'
          : `Checked ${items.length} substrate(s) against PubChem and Wikidata.`) + tail
      );
    } finally {
      setBusy(false);
    }
  };

  const handleFillDetails = () =>
    runLookup(
      filtered.filter((x) => !(Number(x.molarMass) > 0) || !x.smiles || !x.iupac || !knownDensity(x)),
      true
    );

  // --- Outputs -------------------------------------------------------------------------
  const exportRobotFile = () => {
    try {
      const bytes = stockPrepWorkbookBytes(plan, { batchName: `Stocks ${settings.targetConcentrationMm} mM` });
      downloadBytes(
        `stock_prep_${settings.targetConcentrationMm}mM_${settings.solvent}.xlsx`,
        bytes,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      toast(`Robot file written for ${weighedCount} vial(s).`);
    } catch (err: any) {
      toast(err?.message || String(err));
    }
  };

  const cellStyle: React.CSSProperties = { padding: '6px 8px', borderBottom: '1px solid var(--line)', verticalAlign: 'middle' };
  // No text-transform: uppercase here. It would render "µL" as "ΜL" and "mM" as "MM",
  // which reads as millilitres and is a 1000x unit error on a sheet a chemist works from.
  // A vial with warnings keeps its line until after the warning row, so the two read as one row.
  const vialCell = (v: { warnings: string[] }): React.CSSProperties =>
    v.warnings.length ? { ...cellStyle, borderBottom: 'none' } : cellStyle;

  const headStyle: React.CSSProperties = {
    ...cellStyle,
    fontWeight: 700,
    fontSize: '11px',
    color: 'var(--mut)',
    letterSpacing: '0.03em',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* ------------------------------ Catalogue ------------------------------ */}
      <section className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '17px' }}>Substrate catalogue</h2>
            <p className="sub" style={{ margin: '3px 0 0', fontSize: '12px' }}>
              {lib.length} substrate{lib.length === 1 ? '' : 's'}. Molar mass is computed from the SMILES and is exact;
              density and IUPAC come from PubChem and are not verified.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <input
              className="f"
              placeholder="Search name, SMILES, CAS…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ width: '200px' }}
              aria-label="Search the catalogue"
            />
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.tsv,.txt,.xlsx,.xls"
              style={{ display: 'none' }}
              onChange={handleImport}
            />
            <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
              Import table
            </button>
            <button type="button" className="btn sm" onClick={() => void handleFillDetails()} disabled={busy}>
              {busy ? 'Looking up…' : 'Fill missing details'}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={busy || !filtered.length}
              title="Compares the molar mass of each drawn structure with what PubChem files under the same name, and the density with both PubChem and Wikidata. Changes nothing."
              onClick={() => void runLookup(filtered, false)}
            >
              Cross-check ({filtered.length})
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!filtered.length}
              title="The same columns the importer reads, so you can edit it in Excel and load it back."
              onClick={() => {
                const csv = catalogueCsv(filtered);
                downloadBytes('catalogue.csv', new TextEncoder().encode(csv), 'text/csv');
                toast(`Exported ${filtered.length} substrate${filtered.length === 1 ? '' : 's'} to catalogue.csv.`);
              }}
            >
              Export list ({filtered.length})
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!filtered.length}
              onClick={() => {
                const html = catalogueSheetHtml(filtered, { title: 'Substrate catalogue' });
                const opened = openPrintable(html, 'Substrate catalogue', 'catalogue.html');
                if (!opened) toast('Pop-up blocked, so the sheet was downloaded instead.');
              }}
            >
              Print list
            </button>
            <button
              type="button"
              className="btn sm pri"
              onClick={() => void putLib({ id: newId(), name: 'new substrate', molarMass: 0 })}
            >
              Add substrate
            </button>
          </div>
        </div>

        {/* .issue, not .chip: a chip is 24px tall and never wraps, so a sentence in one spills
            over whatever is drawn beneath it. */}
        {issues.length > 0 && (
          <div className="issue bad" style={{ marginTop: '12px', flexDirection: 'column' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', width: '100%' }}>
              <b>
                {issues.length} thing{issues.length === 1 ? '' : 's'} the sources do not agree on
              </b>
              <button
                type="button"
                className="btn sm"
                onClick={() => setIssues([])}
                aria-label="Dismiss these"
              >
                ×
              </button>
            </div>
            <ul style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
              {issues.map((p, i) => (
                <li key={`${p.id}-${i}`}>{p.text}</li>
              ))}
            </ul>
          </div>
        )}

        {lib.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: '8px',
              flexWrap: 'wrap',
              alignItems: 'center',
              marginTop: '12px',
            }}
          >
            <span className="sub" style={{ fontSize: '12px' }}>
              {selectedCount} of {lib.length} selected
              {filtered.length !== lib.length ? ` · ${filtered.length} shown` : ''}
            </span>
            <button
              type="button"
              className="btn sm"
              disabled={!filtered.length || allShownSelected}
              onClick={() => setAllShown(true)}
            >
              Select all{filtered.length !== lib.length ? ' shown' : ''}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!selectedCount}
              onClick={() => setSelected({})}
            >
              Unselect all
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!lib.length}
              title="Ticks every repeat of a substance already in the list, keeping the copy with the most filled in. Looks at the whole catalogue, not just what the search is showing."
              onClick={() => {
                const dupes = duplicateIdsToDrop(lib);
                if (!dupes.length) {
                  toast('No repeats found: every substance is in the list once.');
                  return;
                }
                setSelected(Object.fromEntries(dupes.map((id) => [id, true])));
                toast(
                  `Ticked ${dupes.length} repeat${dupes.length === 1 ? '' : 's'}. Check them, then Remove selected.`
                );
              }}
            >
              Select duplicates
            </button>
            <button
              type="button"
              className={armed === 'selected' ? 'btn sm bad' : 'btn sm'}
              disabled={!selectedCount}
              onClick={() => {
                if (armed === 'selected') {
                  setArmed(null);
                  void removeMany(chosen);
                } else arm('selected');
              }}
            >
              {armed === 'selected'
                ? `Really remove ${selectedCount}?`
                : `Remove selected (${selectedCount})`}
            </button>
            <button
              type="button"
              className={armed === 'all' ? 'btn sm bad' : 'btn sm'}
              disabled={!filtered.length}
              title={
                filtered.length !== lib.length
                  ? 'Removes only the substrates the search is showing.'
                  : 'Empties the catalogue.'
              }
              onClick={() => {
                if (armed === 'all') {
                  setArmed(null);
                  void removeMany(filtered);
                } else arm('all');
              }}
            >
              {armed === 'all'
                ? `Really remove ${filtered.length}?`
                : `Remove all${filtered.length !== lib.length ? ' shown' : ''} (${filtered.length})`}
            </button>
          </div>
        )}

        <div style={{ overflowX: 'auto', marginTop: '12px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
            <thead>
              <tr>
                <th style={{ ...headStyle, width: '34px' }}>
                  <input
                    type="checkbox"
                    checked={allShownSelected}
                    ref={(el) => {
                      // half-filled box when only some of the shown rows are ticked
                      if (el) el.indeterminate = !allShownSelected && someShownSelected;
                    }}
                    disabled={!filtered.length}
                    onChange={(e) => setAllShown(e.target.checked)}
                    aria-label="Select every substrate shown"
                  />
                </th>
                <th style={{ ...headStyle, width: '72px' }}>Structure</th>
                <th style={headStyle}>Name</th>
                <th style={{ ...headStyle, width: '110px' }}>CAS</th>
                <th style={headStyle}>SMILES</th>
                <th style={{ ...headStyle, width: '110px' }}>M (g/mol)</th>
                <th style={{ ...headStyle, width: '150px' }}>Density (g/mL)</th>
                <th style={{ ...headStyle, width: '40px' }} />
              </tr>
            </thead>
            <tbody>
              {filtered.map((x) => {
                const hasMw = Number(x.molarMass) > 0;
                return (
                  <tr key={x.id}>
                    <td style={cellStyle}>
                      <input
                        type="checkbox"
                        checked={!!selected[x.id]}
                        onChange={(e) => setSelected((p) => ({ ...p, [x.id]: e.target.checked }))}
                        aria-label={`Select ${x.name}`}
                      />
                    </td>
                    <td style={cellStyle}>
                      <ChemicalStructure smiles={x.smiles} iupac={x.iupac || x.name} width={60} height={46} />
                    </td>
                    <td style={cellStyle}>
                      <input
                        className="f"
                        value={x.name}
                        onChange={(e) => setField(x.id, { name: e.target.value })}
                        style={{ width: '100%' }}
                        aria-label="Name"
                      />
                    </td>
                    <td style={cellStyle}>
                      <input
                        className="f mono"
                        value={x.cas || ''}
                        placeholder="e.g. 99-94-5"
                        onChange={(e) => setField(x.id, { cas: e.target.value })}
                        style={{ width: '100%', fontSize: '11px' }}
                        aria-label="CAS number"
                        title="Used first when filling details: a CAS number names exactly one substance, so it cannot pick the wrong salt or hydrate"
                      />
                    </td>
                    <td style={cellStyle}>
                      <input
                        className="f mono"
                        value={x.smiles || ''}
                        placeholder="paste SMILES"
                        onChange={(e) => setField(x.id, { smiles: e.target.value })}
                        style={{ width: '100%', fontSize: '11px' }}
                        aria-label="SMILES"
                      />
                    </td>
                    <td style={cellStyle}>
                      <input
                        className="f mono"
                        type="number"
                        step="any"
                        value={hasMw ? x.molarMass : ''}
                        placeholder="—"
                        onChange={(e) => setField(x.id, { molarMass: parseFloat(e.target.value) || 0 })}
                        style={{ width: '100%' }}
                        aria-label="Molar mass"
                      />
                    </td>
                    <td style={cellStyle}>
                      <input
                        className="f mono"
                        type="number"
                        step="any"
                        /* 0 is how the rest of the app records "solid, density unknown", so show it as blank */
                        value={Number(x.density) > 0 ? x.density : ''}
                        placeholder={`${settings.assumedSolidDensity} assumed`}
                        onChange={(e) => {
                          const v = parseFloat(e.target.value);
                          setField(x.id, { density: Number.isFinite(v) ? v : undefined });
                        }}
                        style={{ width: '100%' }}
                        aria-label="Solid density"
                      />
                    </td>
                    <td style={cellStyle}>
                      <button
                        type="button"
                        className="ib"
                        onClick={() => void delLib(x.id)}
                        title={`Remove ${x.name}`}
                        aria-label={`Remove ${x.name}`}
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!filtered.length && (
                <tr>
                  <td colSpan={8} style={{ ...cellStyle, color: 'var(--mut)', textAlign: 'center', padding: '20px' }}>
                    {lib.length ? 'Nothing matches that search.' : 'Import a table of names and SMILES to begin.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* --------------------------- Stock preparation --------------------------- */}
      <section className="card">
        <h2 style={{ margin: 0, fontSize: '17px' }}>Prepare stocks</h2>
        <p className="sub" style={{ margin: '3px 0 10px', fontSize: '12px' }}>
          {chosen.length
            ? `${chosen.length} substrate${chosen.length === 1 ? '' : 's'} selected.`
            : 'Tick substrates in the catalogue above.'}{' '}
          Say how much stock you want and the app suggests a mass. Every vial is filled to that volume whatever you
          weigh, so you always have a full vial — the concentration moves with the mass and the real figure is recorded.
        </p>

        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>Target (mM)</div>
            <input
              className="f mono"
              type="number"
              step="any"
              value={settings.targetConcentrationMm}
              onChange={(e) => setSettings((s) => ({ ...s, targetConcentrationMm: parseFloat(e.target.value) || 0 }))}
              style={{ width: '90px' }}
            />
          </label>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>Volume per vial (µL)</div>
            <input
              className="f mono"
              type="number"
              step="any"
              value={settings.targetVolumeUl}
              onChange={(e) => setSettings((s) => ({ ...s, targetVolumeUl: parseFloat(e.target.value) || 0 }))}
              style={{ width: '110px' }}
              title="How much stock you want in each vial. You always get this much; the concentration moves with the mass you weigh."
            />
          </label>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>Solvent</div>
            <select
              className="f"
              value={settings.solvent}
              onChange={(e) => setSettings((s) => ({ ...s, solvent: e.target.value }))}
              style={{ width: '130px' }}
            >
              {SUPPORTED_SOLVENTS.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>Balance reads to (mg)</div>
            <input
              className="f mono"
              type="number"
              step="any"
              value={settings.balanceReadabilityMg}
              onChange={(e) => setSettings((s) => ({ ...s, balanceReadabilityMg: parseFloat(e.target.value) || 0 }))}
              style={{ width: '90px' }}
            />
          </label>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>Max weighing error (%)</div>
            <input
              className="f mono"
              type="number"
              step="any"
              value={settings.maxWeighingErrorPct}
              onChange={(e) => setSettings((s) => ({ ...s, maxWeighingErrorPct: parseFloat(e.target.value) || 0 }))}
              style={{ width: '90px' }}
            />
          </label>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>When the mass is off, keep</div>
            <select
              className="f"
              value={settings.hold}
              onChange={(e) =>
                setSettings((s) => ({ ...s, hold: e.target.value as 'volume' | 'concentration' }))
              }
              style={{ width: '150px' }}
              title="Weigh more than suggested and you either get a fuller vial of stronger stock, or more stock at the concentration you asked for."
            >
              <option value="volume">the volume</option>
              <option value="concentration">the concentration</option>
            </select>
          </label>
          <label style={{ fontSize: '12px' }}>
            <div style={{ fontWeight: 600, marginBottom: '3px' }}>First vial plate</div>
            <select
              className="f"
              value={vialPlate}
              onChange={(e) => setVialPlate(parseInt(e.target.value, 10))}
              style={{ width: '80px' }}
            >
              {VIAL_PLATE_IDS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label style={{ fontSize: '12px', display: 'flex', alignItems: 'flex-end', gap: '6px', paddingBottom: '6px' }}>
            <input
              type="checkbox"
              checked={settings.correctForSoluteVolume}
              onChange={(e) => setSettings((s) => ({ ...s, correctForSoluteVolume: e.target.checked }))}
            />
            <span>Subtract the solid&rsquo;s own volume</span>
          </label>
        </div>

        {/* Solvent bottles */}
        <div style={{ marginBottom: '12px' }}>
          <div style={{ fontWeight: 600, fontSize: '12px', marginBottom: '5px' }}>
            Solvent bottles{' '}
            <span className="sub" style={{ fontWeight: 400 }}>
              — each gives {nf((bottles[0]?.fillMl || 40) - 1, 0)} mL usable after its measured 1 mL dead volume
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            {bottles.map((b, i) => (
              <div
                key={i}
                style={{ display: 'flex', gap: '4px', alignItems: 'center', border: '1px solid var(--line)', borderRadius: '8px', padding: '4px 6px' }}
              >
                <span className="sub" style={{ fontSize: '11px' }}>plate</span>
                <input
                  className="f mono"
                  type="number"
                  value={b.plateId}
                  onChange={(e) =>
                    setBottles((p) => p.map((x, j) => (j === i ? { ...x, plateId: parseInt(e.target.value, 10) || 0 } : x)))
                  }
                  style={{ width: '52px' }}
                  aria-label={`Bottle ${i + 1} plate`}
                />
                <span className="sub" style={{ fontSize: '11px' }}>pos</span>
                <input
                  className="f mono"
                  type="number"
                  value={b.containerId}
                  onChange={(e) =>
                    setBottles((p) => p.map((x, j) => (j === i ? { ...x, containerId: parseInt(e.target.value, 10) || 0 } : x)))
                  }
                  style={{ width: '52px' }}
                  aria-label={`Bottle ${i + 1} position`}
                />
                <input
                  className="f mono"
                  type="number"
                  value={b.fillMl}
                  onChange={(e) =>
                    setBottles((p) => p.map((x, j) => (j === i ? { ...x, fillMl: parseFloat(e.target.value) || 0 } : x)))
                  }
                  style={{ width: '58px' }}
                  aria-label={`Bottle ${i + 1} fill in mL`}
                />
                <span className="sub" style={{ fontSize: '11px' }}>mL</span>
                {bottles.length > 1 && (
                  <button
                    type="button"
                    className="ib"
                    onClick={() => setBottles((p) => p.filter((_, j) => j !== i))}
                    aria-label={`Remove bottle ${i + 1}`}
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              className="btn sm"
              onClick={() =>
                setBottles((p) => [
                  ...p,
                  { plateId: p[p.length - 1]?.plateId ?? 3, containerId: (p[p.length - 1]?.containerId ?? 0) + 1, fillMl: 40 },
                ])
              }
            >
              + bottle
            </button>
          </div>
        </div>

        {/* Which bottle feeds which vials. The robot cannot tell that a bottle has run dry - every
            position is fixed in the file before the run - so the handover is shown here instead. */}
        {weighedCount > 0 && (
          <div style={{ marginTop: '10px', fontSize: '12px' }}>
            {bottleSchedule(plan).map((b) => (
              <div
                key={b.index}
                style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', padding: '3px 0' }}
              >
                <b style={{ minWidth: '120px' }}>
                  Bottle {b.index + 1} · plate {b.bottle.plateId}, pos {b.bottle.containerId}
                </b>
                {b.drawnUl > 0 ? (
                  <>
                    <span>
                      fill to at least{' '}
                      <b className="mono">{b.minimumFillMl.toFixed(1)} mL</b>
                    </span>
                    <span className="sub">
                      draws {nf(b.drawnUl / 1000, 2)} mL for {b.vials.length} vial
                      {b.vials.length === 1 ? '' : 's'} ({b.vials[0].plateId}:{b.vials[0].slot} →{' '}
                      {b.vials[b.vials.length - 1].plateId}:{b.vials[b.vials.length - 1].slot})
                    </span>
                    <span className="sub">
                      {nf(b.spareUl / 1000, 2)} mL spare, not counting the{' '}
                      {(b.deadVolumeUl / 1000).toFixed(1)} mL the tip cannot reach
                    </span>
                  </>
                ) : (
                  <span className="sub">not used by this batch</span>
                )}
              </div>
            ))}
            <div className="sub" style={{ marginTop: '4px' }}>
              The robot goes where the file tells it and never checks the level. A bottle filled
              below the figure above draws air, and the vials after that point are short with
              nothing to catch it.
            </div>
          </div>
        )}

        {/* The batch */}
        {chosen.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            {/* fixed layout so a long warning wraps inside its cell instead of widening the table */}
            <table
              style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', tableLayout: 'fixed' }}
            >
              <thead>
                <tr>
                  <th style={headStyle}>Substrate</th>
                  <th style={{ ...headStyle, width: '150px' }}>Weigh about</th>
                  <th style={{ ...headStyle, width: '110px' }}>Balance read (mg)</th>
                  <th style={{ ...headStyle, width: '100px' }}>Solvent (µL)</th>
                  <th style={{ ...headStyle, width: '90px' }}>Total (µL)</th>
                  <th style={{ ...headStyle, width: '110px' }}>Result (mM)</th>
                  <th style={{ ...headStyle, width: '110px' }}>Solute volume</th>
                  <th style={{ ...headStyle, width: '90px' }}>Vial</th>
                </tr>
              </thead>
              <tbody>
                {plan.vials.map((v) => (
                  <React.Fragment key={v.substrateId}>
                  <tr>
                    <td style={{ ...cellStyle, ...(v.warnings.length ? { borderBottom: 'none' } : {}) }}>
                      <b>{v.name}</b>
                    </td>
                    <td style={vialCell(v)} className="mono" title={v.suggestion.reason || undefined}>
                      {v.suggestion.feasible ? (
                        <>
                          <b>{nf(v.suggestion.suggestedMg)} mg</b>
                          <div
                            className="sub"
                            style={{
                              fontSize: '11px',
                              color: v.suggestion.reason ? '#f59e0b' : undefined,
                            }}
                          >
                            ±{nf(v.suggestion.weighingErrorPctAtSuggested, 2)}% weighing
                          </div>
                        </>
                      ) : (
                        <span style={{ color: '#ef4444', fontSize: '11px' }}>{v.suggestion.reason}</span>
                      )}
                    </td>
                    <td style={vialCell(v)}>
                      <input
                        className="f mono"
                        type="number"
                        step="any"
                        value={masses[v.substrateId] || ''}
                        placeholder={v.suggestion.feasible ? nf(v.suggestion.suggestedMg) : '—'}
                        disabled={!v.suggestion.feasible}
                        onChange={(e) => {
                          setMasses((p) => ({ ...p, [v.substrateId]: e.target.value }));
                          // A number you typed is a reading, not an assumption.
                          setAssumedMass((p) => (p[v.substrateId] ? { ...p, [v.substrateId]: false } : p));
                        }}
                        style={{ width: '100%' }}
                        aria-label={`Mass weighed for ${v.name}`}
                      />
                      {v.massAssumed && (
                        <div
                          className="sub"
                          style={{ fontSize: '11px', color: '#f59e0b' }}
                          title="Filled from the suggestion, not read off a balance. The exports record it as assumed."
                        >
                          assumed
                        </div>
                      )}
                    </td>
                    <td style={vialCell(v)} className="mono">
                      {v.solventVolumeUl != null ? nf(v.solventVolumeUl, 0) : '—'}
                    </td>
                    <td style={vialCell(v)} className="mono">
                      {v.totalVolumeUl != null ? nf(v.totalVolumeUl, 0) : '—'}
                    </td>
                    <td style={vialCell(v)} className="mono">
                      {v.resultingConcentrationMm != null ? `${nf(v.resultingConcentrationMm, 2)}` : '—'}
                    </td>
                    <td
                      style={vialCell(v)}
                      className="mono"
                      title={
                        `Ignoring the room the solid takes up would leave this stock ${nf(
                          Math.abs(v.soluteVolumeError.ifIgnoredPct),
                          2
                        )}% too dilute. The solvent is reduced by mass / density (${nf(
                          v.soluteVolumeError.density,
                          2
                        )} g/mL, ${v.soluteVolumeError.assumed ? 'assumed' : 'known'}) to cancel it.` +
                        (v.soluteVolumeError.residualPct === 0
                          ? ' Nothing is left over.'
                          : ` Because that density is a guess, ${nf(
                              v.soluteVolumeError.residualPct,
                              2
                            )}% is still left, taking the true value as anywhere between ${PLAUSIBLE_SOLID_DENSITY_MIN} and ${PLAUSIBLE_SOLID_DENSITY_MAX} g/mL.`)
                      }
                    >
                      {nf(v.soluteVolumeError.ifIgnoredPct, 2)}%
                      <div className="sub" style={{ fontSize: '11px' }}>
                        {v.soluteVolumeError.residualPct === 0
                          ? 'corrected'
                          : `±${nf(v.soluteVolumeError.residualPct, 2)}% left`}
                      </div>
                    </td>
                    <td style={vialCell(v)} className="mono">
                      {v.plateId}:{v.slot}
                      {v.bottleIndex != null && (
                        <div className="sub" style={{ fontSize: '11px' }}>from bottle {v.bottleIndex + 1}</div>
                      )}
                    </td>
                  </tr>
                  {/* Warnings get a row of their own across the whole table. In the name cell a long
                      sentence spilled over the columns beside it and covered the numbers. */}
                  {v.warnings.length > 0 && (
                    <tr>
                      <td
                        colSpan={8}
                        style={{
                          ...cellStyle,
                          paddingTop: 0,
                          fontSize: '11px',
                          color: '#f59e0b',
                          whiteSpace: 'normal',
                          wordBreak: 'break-word',
                        }}
                      >
                        {v.warnings.join(' ')}
                      </td>
                    </tr>
                  )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {plan.warnings.length > 0 && (
          <div className="issue bad" style={{ marginTop: '10px' }}>{plan.warnings.join(' ')}</div>
        )}

        {chosen.length > 0 && (
          <>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '14px' }}>
              <button
                type="button"
                className="btn sm"
                onClick={fillSuggestedMasses}
                title="Puts the suggested mass into every empty row, so you can weigh to it and only correct the ones that miss."
              >
                Fill suggested weights
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={weighedCount === 0}
                onClick={() => {
                  setMasses({});
                  setAssumedMass({});
                }}
              >
                Clear weights
              </button>
              <button
                type="button"
                className="btn sm pri"
                onClick={() => {
                  const opened = openPrintable(
                    weighingWorksheetHtml(plan),
                    'Weighing worksheet',
                    'weighing_worksheet.html'
                  );
                  if (!opened) toast('Your browser blocked the new tab, so the worksheet was downloaded instead.');
                }}
              >
                Print weighing worksheet
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={exportRobotFile}
                disabled={weighedCount === 0}
                title={weighedCount === 0 ? 'Type the balance readings in first' : undefined}
              >
                Robot file ({weighedCount} vial{weighedCount === 1 ? '' : 's'})
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  const opened = openPrintable(
                    volumetricBenchSheetHtml(plan),
                    'Volumetric flask sheet',
                    'volumetric_sheet.html'
                  );
                  if (!opened) toast('Your browser blocked the new tab, so the sheet was downloaded instead.');
                }}
              >
                Print volumetric sheet
              </button>
            </div>
            <p className="sub" style={{ marginTop: '10px', fontSize: '12px' }}>
              {weighedCount === 0 && (
                <>
                  <b>The robot file needs a mass for each vial.</b> How much solvent goes in depends on what is
                  in the vial, so either type the balance readings in or press <b>Fill suggested weights</b> and
                  weigh to those numbers.{' '}
                </>
              )}
              {assumedCount > 0 && (
                <>
                  <b>
                    {assumedCount} vial{assumedCount === 1 ? ' is' : 's are'} using the suggested mass rather
                    than a reading.
                  </b>{' '}
                  Weigh to within about 1% of it, or the concentration is off by however much you miss by —
                  weighing 5% over makes a 52.5 mM stock, not a 50 mM one. The exports mark these rows as
                  assumed.{' '}
                </>
              )}
              The robot only adds solvent. Cap and vortex or sonicate every vial, and check the solid has fully
              dissolved. A vial is not a volumetric flask — for a concentration you intend to quote, use the
              volumetric sheet instead.
            </p>
          </>
        )}
      </section>
    </div>
  );
};

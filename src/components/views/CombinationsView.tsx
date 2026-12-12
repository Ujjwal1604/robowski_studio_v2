import React, { useState, useEffect } from 'react';
import { useApp } from '../../context/AppContext';
import { PAL, getVialTipHtml, wellLabel } from '../../engine';
import { PlateHeatmap } from './PlateHeatmap';
import { FixDiffModal } from '../ui/FixDiffModal';
import { parseWellQuery } from '../ui/CommandPalette';

export const CombinationsView: React.FC = () => {
  const {
    state,
    run,
    err,
    page,
    setPage,
    filterBad,
    setFilterBad,
    vialFocus,
    setVialFocus,
    setVisited,
    setView,
    triMeta,
    setOf,
    fixes,
    applyFix,
    tlcSets,
    toast,
    targetWell,
    setTargetWell,
    addWellToCompare,
    toggleExcludedRow,
    excludeRows,
    includeRows,
    keepOnlyRows,
    restoreAllRows,
    setCompactExcluded,
  } = useApp();

  const [hoverRow, setHoverRow] = useState<number | null>(null);
  const [selectedVial, setSelectedVial] = useState<number | null>(null);
  const [checkedCombos, setCheckedCombos] = useState<Set<number>>(() => new Set());
  const [inspectFixIndex, setInspectFixIndex] = useState<number | null>(null);
  const [viewMode, setViewMode] = useState<'table' | 'matrix'>('table');
  const [filterMode, setFilterMode] = useState<
    'all' | 'diluted' | 'high_solvent' | 'low_solvent' | 'bad' | 'skipped'
  >('all');
  const [heatmapMetric, setHeatmapMetric] = useState<string>('dilution');
  const [heatmapPlate, setHeatmapPlate] = useState<number>(0);
  const [quickJumpText, setQuickJumpText] = useState<string>('');

  // Handle external or palette well jump commands
  useEffect(() => {
    if (!targetWell || !run) return;
    const pIdx = targetWell.plateIndex ?? 0;
    const globalIdx = pIdx * 54 + targetWell.wellIndex;

    setSelectedVial(globalIdx);
    setHoverRow(globalIdx);

    if (targetWell.source === 'heatmap') {
      setViewMode('matrix');
      setHeatmapPlate(pIdx);
    } else {
      setViewMode('table');
      setFilterMode('all');
      setFilterBad(false);
      setVialFocus(null);
      const PS = 50;
      setPage(Math.floor(globalIdx / PS));
    }

    setTargetWell(null);
  }, [targetWell, run, setPage, setTargetWell]);

  // Smooth scroll to selected row in table
  useEffect(() => {
    if (selectedVial !== null && viewMode === 'table') {
      const timer = setTimeout(() => {
        const el = document.getElementById(`reaction-row-${selectedVial}`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [selectedVial, viewMode, page]);

  // Handle direct inline quick well jump
  const handleQuickJump = (raw: string) => {
    setQuickJumpText(raw);
    const parsed = parseWellQuery(raw, run?.plates || 1);
    if (parsed) {
      const pIdx = parsed.plateIndex;
      const globalIdx = parsed.globalIndex;
      setSelectedVial(globalIdx);
      setHoverRow(globalIdx);
      if (viewMode === 'matrix') {
        setHeatmapPlate(pIdx);
      } else {
        setFilterMode('all');
        setFilterBad(false);
        setVialFocus(null);
        setPage(Math.floor(globalIdx / 50));
      }
      toast(`Jumped to Well ${parsed.label} (Plate ${pIdx + 1})`);
    }
  };

  const nf = (v: any, d = 2) =>
    Number.isFinite(+v) ? (+v).toLocaleString('en-US', { maximumFractionDigits: d }) : '-';

  const rcol = (i: number) => PAL[i % PAL.length];

  if (!run) {
    return (
      <div className="wrap">
        <div className="card">
          <div className="issue bad">
            <span>{err || 'No run computed yet. Fill in run parameters on Setup.'}</span>
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setVisited((v) => ({ ...v, setup: true }));
              setView('setup');
            }}
            style={{ marginTop: '12px' }}
          >
            Open Setup
          </button>
        </div>
      </div>
    );
  }

  const tri = state.mode === 'triplet';
  const blockSet = new Set(
    run.issues.filter((x) => x.severity === 'block' && x.row != null).map((x) => x.row as number)
  );

  const allRows = run.rows
    .map((r, i) => ({ r, i, bad: blockSet.has(i) }))
    .filter((x) => !(tri && triMeta[x.i] && triMeta[x.i].blank));

  const vialVol = +state.vialVolume || 500;
  const badN = allRows.filter((x) => x.bad && !x.r.excluded).length;
  const dilutedN = allRows.filter((x) => !x.r.excluded && x.r.recipe.some((rc) => rc.dilution_level > 0)).length;
  const highSolvN = allRows.filter((x) => !x.r.excluded && +x.r['vol#solvent'] >= vialVol * 0.75).length;
  const lowSolvN = allRows.filter((x) => !x.r.excluded && +x.r['vol#solvent'] < vialVol * 0.3).length;
  const skippedVisibleN = allRows.filter((x) => x.r.excluded).length;
  const totalConditions = run.totalConditions ?? allRows.length;
  const excludedCount = run.excludedCount ?? skippedVisibleN;
  const activeCount = run.activeReactions ?? allRows.filter((x) => !x.r.excluded).length;
  const isCompact = Boolean(state.compactExcluded);
  const excludedSet = new Set<number>(Array.isArray(state.excludedRows) ? state.excludedRows : []);

  const list = allRows.filter((x) => {
    if (vialFocus) return vialFocus.rows.has(x.i);
    if (filterMode === 'skipped') return Boolean(x.r.excluded);
    if (filterMode === 'bad' || filterBad) return x.bad && !x.r.excluded;
    if (filterMode === 'diluted') return !x.r.excluded && x.r.recipe.some((rc) => rc.dilution_level > 0);
    if (filterMode === 'high_solvent') return !x.r.excluded && +x.r['vol#solvent'] >= vialVol * 0.75;
    if (filterMode === 'low_solvent') return !x.r.excluded && +x.r['vol#solvent'] < vialVol * 0.3;
    return true;
  });

  const PS = 50;
  const pages = Math.max(1, Math.ceil(list.length / PS));
  const currentPage = Math.min(page, pages - 1);
  const slice = list.slice(currentPage * PS, currentPage * PS + PS);
  const multi = !tri && (state.sets?.length || 0) > 1;

  const toggleCheckedCombo = (comboIdx: number) => {
    setCheckedCombos((prev) => {
      const next = new Set(prev);
      if (next.has(comboIdx)) next.delete(comboIdx);
      else next.add(comboIdx);
      return next;
    });
  };

  const pageComboIds = slice.map((x) => x.r.combo_index);
  const allPageChecked = pageComboIds.length > 0 && pageComboIds.every((id) => checkedCombos.has(id));
  const toggleCheckPage = () => {
    setCheckedCombos((prev) => {
      const next = new Set(prev);
      if (allPageChecked) {
        pageComboIds.forEach((id) => next.delete(id));
      } else {
        pageComboIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };
  const checkedList = [...checkedCombos];
  const checkedSkippedCount = checkedList.filter((id) => excludedSet.has(id)).length;

  const showCol = state.reagents.map(
    (_, i) => !tri || allRows.some((x) => x.r.recipe[i] && x.r.recipe[i].target_concentration > 0)
  );

  const factor = +state.dilutionFactor || 5;
  const activeDetailRow = selectedVial !== null ? selectedVial : hoverRow;

  // Copy full reaction matrix as formatted Markdown table for Electronic Lab Notebook (Benchling, LabArchives)
  const handleCopyEln = () => {
    if (!run || allRows.length === 0) return;

    const headers = [
      '#',
      'Vial',
      'Plate',
      ...state.reagents.map((r) => `${r.code} (mM)`),
      `Solvent (${state.reactionSolvent}) µL`,
      'Dilution Tier',
    ];

    const mdLines = [
      `| ${headers.join(' | ')} |`,
      `| ${headers.map(() => '---').join(' | ')} |`,
    ];

    allRows.forEach(({ r, i }) => {
      const well = `P${r.plate_number + 1}_${r.container_id}`;
      const reagConcs = state.reagents.map((_, ri) => {
        const rc = r.recipe[ri];
        return rc && rc.target_concentration > 0 ? rc.target_concentration.toFixed(2) : '0';
      });
      const maxDil = Math.max(...r.recipe.map((rc) => rc.dilution_level || 0));
      const dilStr = maxDil === 0 ? '1× direct' : maxDil === 1 ? `${factor}×` : `${factor * factor}×`;

      const rowVals = [
        String(i + 1),
        well,
        String(r.plate_number + 1),
        ...reagConcs,
        String(Math.round(r['vol#solvent'])),
        dilStr,
      ];
      mdLines.push(`| ${rowVals.join(' | ')} |`);
    });

    const mdContent = mdLines.join('\n');
    navigator.clipboard.writeText(mdContent).then(
      () => toast(`Copied ${allRows.length} reaction conditions as Markdown table for ELN!`),
      () => toast('Could not copy to clipboard.')
    );
  };

  return (
    <div className="wrap">
      <div className="grid two">
        {/* Left Column: Combinations View (Table or 2D Matrix) */}
        <div className="card" style={{ minWidth: 0 }}>
          {/* Header & View Mode Switcher */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '12px',
              marginBottom: '10px',
            }}
          >
            <div>
              <h2 style={{ margin: 0 }}>Combinations</h2>
              <p className="sub" style={{ margin: '2px 0 0' }}>
                {excludedCount > 0 ? (
                  <>
                    <strong style={{ color: 'var(--fg)' }}>{activeCount}</strong> active of {totalConditions} conditions (
                    <span style={{ color: 'var(--warn)', fontWeight: 600 }}>{excludedCount} skipped</span>) across {run.plates} plate
                    {run.plates === 1 ? '' : 's'}.
                  </>
                ) : (
                  <>
                    {list.length} shown of {allRows.length} conditions across {run.plates} plate
                    {run.plates === 1 ? '' : 's'}.
                  </>
                )}
              </p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn sm"
                onClick={handleCopyEln}
                title="Copy entire reaction table formatted for Benchling / Electronic Lab Notebook"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="5" y="2" width="6" height="2.5" rx="1" />
                  <path d="M5 3.5H3.5A1.5 1.5 0 0 0 2 5v8.5A1.5 1.5 0 0 0 3.5 15h9a1.5 1.5 0 0 0 1.5-1.5V5A1.5 1.5 0 0 0 12.5 3.5H11" />
                </svg>
                Copy for ELN
              </button>

              <div className="seg sm" role="group" aria-label="Combinations view mode">
                <button
                  type="button"
                  className={viewMode === 'table' ? 'on' : ''}
                  onClick={() => setViewMode('table')}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <line x1="2" y1="4" x2="14" y2="4" />
                    <line x1="2" y1="8" x2="14" y2="8" />
                    <line x1="2" y1="12" x2="14" y2="12" />
                  </svg>
                  Table List
                </button>
                <button
                  type="button"
                  className={viewMode === 'matrix' ? 'on' : ''}
                  onClick={() => setViewMode('matrix')}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <rect x="2" y="2" width="5" height="5" rx="1" />
                    <rect x="9" y="2" width="5" height="5" rx="1" />
                    <rect x="2" y="9" width="5" height="5" rx="1" />
                    <rect x="9" y="9" width="5" height="5" rx="1" />
                  </svg>
                  2D Plate Heatmap
                </button>
              </div>
            </div>
          </div>

          {/* Quick Filter Bar */}
          <div
            style={{
              display: 'flex',
              gap: '8px',
              flexWrap: 'wrap',
              alignItems: 'center',
              marginBottom: '14px',
            }}
          >
            <span
              style={{
                fontSize: '11px',
                fontWeight: 600,
                color: 'var(--mut)',
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
              }}
            >
              Filter:
            </span>
            <div className="seg sm" role="group" aria-label="Condition filters">
              <button
                type="button"
                className={filterMode === 'all' && !vialFocus ? 'on' : ''}
                onClick={() => {
                  setFilterMode('all');
                  setFilterBad(false);
                  setVialFocus(null);
                  setPage(0);
                }}
              >
                All ({allRows.length})
              </button>
              <button
                type="button"
                className={filterMode === 'diluted' ? 'on' : ''}
                onClick={() => {
                  setFilterMode('diluted');
                  setFilterBad(false);
                  setVialFocus(null);
                  setPage(0);
                }}
              >
                Diluted ({dilutedN})
              </button>
              <button
                type="button"
                className={filterMode === 'high_solvent' ? 'on' : ''}
                onClick={() => {
                  setFilterMode('high_solvent');
                  setFilterBad(false);
                  setVialFocus(null);
                  setPage(0);
                }}
              >
                High Solvent ({highSolvN})
              </button>
              <button
                type="button"
                className={filterMode === 'low_solvent' ? 'on' : ''}
                onClick={() => {
                  setFilterMode('low_solvent');
                  setFilterBad(false);
                  setVialFocus(null);
                  setPage(0);
                }}
              >
                Low Solvent ({lowSolvN})
              </button>
              {badN > 0 && (
                <button
                  type="button"
                  className={filterMode === 'bad' ? 'on' : ''}
                  style={filterMode !== 'bad' ? { color: 'var(--bad)' } : undefined}
                  onClick={() => {
                    setFilterMode('bad');
                    setFilterBad(true);
                    setVialFocus(null);
                    setPage(0);
                  }}
                >
                  Flagged ({badN})
                </button>
              )}
              {skippedVisibleN > 0 && (
                <button
                  type="button"
                  className={filterMode === 'skipped' ? 'on' : ''}
                  style={filterMode !== 'skipped' ? { color: 'var(--warn)' } : undefined}
                  onClick={() => {
                    setFilterMode('skipped');
                    setFilterBad(false);
                    setVialFocus(null);
                    setPage(0);
                  }}
                >
                  Skipped ({skippedVisibleN})
                </button>
              )}
            </div>

            {/* Quick Well Jump Input */}
            <div
              style={{
                marginLeft: 'auto',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                background: 'var(--soft)',
                padding: '2px 8px',
                borderRadius: '6px',
                border: '1px solid var(--line)',
              }}
            >
              <span style={{ fontSize: '11px', color: 'var(--mut)', fontWeight: 600 }}>Jump to:</span>
              <input
                type="text"
                placeholder="A1, B4, F9..."
                value={quickJumpText}
                onChange={(e) => handleQuickJump(e.target.value)}
                style={{
                  width: '85px',
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  fontSize: '11px',
                  color: 'var(--fg)',
                  fontFamily: 'monospace',
                  textTransform: 'uppercase',
                }}
              />
              {quickJumpText && (
                <button
                  type="button"
                  onClick={() => setQuickJumpText('')}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--mut)',
                    cursor: 'pointer',
                    fontSize: '11px',
                    padding: 0,
                  }}
                  title="Clear jump"
                >
                  ✕
                </button>
              )}
            </div>
          </div>

          {/* Well Subset & Exclusion Toolbar (shown when rows are checked or any wells are skipped) */}
          {(checkedCombos.size > 0 || excludedCount > 0) && (
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
                marginBottom: '12px',
                fontSize: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                {checkedCombos.size > 0 ? (
                  <>
                    <strong className="mono" style={{ color: 'var(--fg)' }}>
                      {checkedCombos.size} selected
                    </strong>
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={() => {
                        keepOnlyRows(checkedList);
                        setCheckedCombos(new Set());
                        setSelectedVial(null);
                      }}
                      title="Skip every other well so only the checked wells are prepared and run"
                    >
                      Keep Only ({checkedCombos.size})
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        excludeRows(checkedList);
                        setCheckedCombos(new Set());
                      }}
                      title="Skip the checked wells (0 µL dispensed; recalculates stocks & tips)"
                    >
                      Skip ({checkedCombos.size})
                    </button>
                    {checkedSkippedCount > 0 && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          includeRows(checkedList);
                          setCheckedCombos(new Set());
                        }}
                      >
                        Restore ({checkedSkippedCount})
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setCheckedCombos(new Set())}
                    >
                      Clear
                    </button>
                  </>
                ) : (
                  <span style={{ color: 'var(--fg2)' }}>
                    <strong className="mono" style={{ color: 'var(--fg)' }}>
                      {activeCount}/{totalConditions}
                    </strong>{' '}
                    active ·{' '}
                    <span className="mono" style={{ color: 'var(--warn)', fontWeight: 600 }}>
                      {excludedCount} skipped
                    </span>
                    {isCompact && ' · Packed to A1…'}
                  </span>
                )}
              </div>

              {excludedCount > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <div className="seg sm" role="group" aria-label="Skipped well layout mode">
                    <button
                      type="button"
                      className={!isCompact ? 'on' : ''}
                      onClick={() => {
                        setCompactExcluded(false);
                        setSelectedVial(null);
                      }}
                      title="Keep original plate & well coordinates (skipped slots stay empty with 0 µL)"
                    >
                      Keep Positions
                    </button>
                    <button
                      type="button"
                      className={isCompact ? 'on' : ''}
                      onClick={() => {
                        setCompactExcluded(true);
                        if (filterMode === 'skipped') setFilterMode('all');
                        setSelectedVial(null);
                        setPage(0);
                      }}
                      title="Pack active wells contiguously starting at Plate 1 A1"
                    >
                      Pack to A1…
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      restoreAllRows();
                      if (filterMode === 'skipped') setFilterMode('all');
                      setCheckedCombos(new Set());
                    }}
                  >
                    Restore All
                  </button>
                </div>
              )}
            </div>
          )}

          {vialFocus && (
            <div className="focuschip" style={{ marginBottom: '12px' }}>
              <span className="chip warn">
                Focused on {vialFocus.rows.size} vial{vialFocus.rows.size === 1 ? '' : 's'}:{' '}
                {vialFocus.label}
              </span>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setVialFocus(null);
                  setPage(0);
                }}
              >
                Clear Focus
              </button>
            </div>
          )}

          {/* Render Mode: 2D Plate Matrix Heatmap */}
          {viewMode === 'matrix' ? (
            <PlateHeatmap
              run={run}
              state={state}
              triMeta={triMeta}
              blockSet={blockSet}
              filterMode={filterMode}
              selectedVial={selectedVial}
              onSelectVial={(ri) => {
                setSelectedVial(ri);
                if (ri !== null) {
                  setHoverRow(ri);
                }
              }}
              metric={heatmapMetric}
              onMetricChange={setHeatmapMetric}
              plateIndex={heatmapPlate}
              onPlateChange={setHeatmapPlate}
              tlcSets={tlcSets}
              onNavigateTlc={(ri) => {
                const pIdx = Math.floor(ri / 54);
                const wIdx = ri % 54;
                setTargetWell({ wellIndex: wIdx, plateIndex: pIdx, source: 'combinations' });
                setVisited((v) => ({ ...v, tlc: true }));
                setView('tlc');
              }}
            />
          ) : (
            /* Render Mode: Flat Table View */
            <>
              <div className="tbl" style={{ maxHeight: '620px', overflowY: 'auto' }}>
                <table>
                  <thead>
                    <tr>
                      <th style={{ width: '28px', textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          checked={allPageChecked}
                          onChange={toggleCheckPage}
                          aria-label="Select all wells on this page"
                          title="Select all wells on this page"
                        />
                      </th>
                      <th>#</th>
                      <th>Vial</th>
                      {tri && (
                        <>
                          <th>Group</th>
                          <th>Condition</th>
                        </>
                      )}
                      {multi && <th>Set</th>}
                      {state.reagents.map((r, i) =>
                        !showCol[i] ? null : (
                          <th key={r.code + i}>
                            <span className="rdot" style={{ background: rcol(i) }}>
                              {r.code}
                            </span>{' '}
                            mM
                          </th>
                        )
                      )}
                      <th>solvent µL</th>
                      <th style={{ width: '64px', textAlign: 'right' }}>Run</th>
                    </tr>
                  </thead>
                  <tbody>
                    {slice.length ? (
                      slice.map(({ r, i, bad }) => {
                        const isSkipped = Boolean(r.excluded);
                        const isChecked = checkedCombos.has(r.combo_index);
                        return (
                        <tr
                          id={`reaction-row-${i}`}
                          key={i}
                          className={`hov ${bad && !isSkipped ? 'badrow' : ''} ${
                            selectedVial === i ? 'selrow' : ''
                          }`}
                          style={{
                            ...(selectedVial === i
                              ? { background: 'var(--soft)', outline: '2px solid var(--acc)' }
                              : {}),
                            ...(isSkipped ? { opacity: 0.52 } : {}),
                          }}
                          onClick={() => setSelectedVial(selectedVial === i ? null : i)}
                          onMouseEnter={() => setHoverRow(i)}
                          onMouseLeave={() => setHoverRow(null)}
                          data-tip={getVialTipHtml(
                            r.plate_number,
                            r.container_id,
                            i,
                            run,
                            state,
                            triMeta,
                            blockSet
                          )}
                        >
                          <td
                            style={{ textAlign: 'center' }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => toggleCheckedCombo(r.combo_index)}
                              aria-label={`Select well ${wellLabel(r.container_id)}`}
                            />
                          </td>
                          <td className="mono">{r.combo_index + 1}</td>
                          <td
                            className="mono"
                            style={isSkipped ? { textDecoration: 'line-through', color: 'var(--mut)' } : undefined}
                          >
                            p{r.plate_number}·{wellLabel(r.container_id)}
                          </td>
                          {tri && (
                            <>
                              <td>{(triMeta[i] || {}).group || ''}</td>
                              <td className="mono">{(triMeta[i] || {}).cond || ''}</td>
                            </>
                          )}
                          {multi && (
                            <td>
                              <span
                                className="chip mut"
                                style={{
                                  borderLeft: `4px solid ${rcol(setOf[r.combo_index] || 0)}`,
                                }}
                              >
                                {(state.sets?.[setOf[r.combo_index]] || {}).name || ''}
                              </span>
                            </td>
                          )}
                          {r.recipe.map((rc, ci) =>
                            !showCol[ci] ? null : (
                              <td key={ci} className="mono">
                                {nf(rc.target_concentration, 3)}
                                {!isSkipped && rc.dilution_level > 0 && (
                                  <span className="tag">{factor ** rc.dilution_level}×</span>
                                )}
                              </td>
                            )
                          )}
                          <td className="mono">
                            {isSkipped ? (
                              <span style={{ color: 'var(--warn)', fontWeight: 600 }}>Skipped</span>
                            ) : (
                              nf(r['vol#solvent'], 1)
                            )}
                          </td>
                          <td
                            style={{ textAlign: 'right' }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              className="btn sm"
                              style={{
                                height: '22px',
                                padding: '0 7px',
                                fontSize: '11px',
                                color: isSkipped ? 'var(--ok)' : 'var(--mut)',
                              }}
                              onClick={() => toggleExcludedRow(r.combo_index)}
                              title={isSkipped ? 'Restore this well to the active run' : 'Skip this well (0 µL dispensed)'}
                            >
                              {isSkipped ? 'Restore' : 'Skip'}
                            </button>
                          </td>
                        </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={11} className="empty-note">
                          No conditions match this filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {/* Pagination Controls */}
              <div className="pager" style={{ marginTop: '12px' }}>
                <button
                  type="button"
                  className="btn sm"
                  disabled={currentPage <= 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                >
                  Prev
                </button>
                <span className="mono">
                  {currentPage + 1} / {pages}
                </span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={currentPage >= pages - 1}
                  onClick={() => setPage((p) => Math.min(pages - 1, p + 1))}
                >
                  Next
                </button>
              </div>
            </>
          )}

          {/* Selected or Hovered Vial Recipe Inspector (for Table view mode) */}
          {viewMode === 'table' && activeDetailRow !== null && run.rows[activeDetailRow] && (
            <div
              style={{
                marginTop: '14px',
                padding: '12px 16px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
                borderRadius: '10px',
                fontSize: '13px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  borderBottom: '1px solid var(--line)',
                  paddingBottom: '6px',
                  marginBottom: '8px',
                }}
              >
                <div>
                  <b>Reaction {run.rows[activeDetailRow].global_index + 1}</b> · Well{' '}
                  <span className="mono" style={{ fontWeight: 700, color: 'var(--pri)' }}>
                    {wellLabel(run.rows[activeDetailRow].container_id)}
                  </span>{' '}
                  · Plate {run.rows[activeDetailRow].plate_number + 1}
                </div>
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: '22px', padding: '0 8px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                    onClick={() => {
                      const rowData = run.rows[activeDetailRow];
                      if (rowData) {
                        setTargetWell({
                          wellIndex: rowData.container_id,
                          plateIndex: rowData.plate_number,
                          source: 'combinations',
                        });
                      }
                      setVisited((v) => ({ ...v, predict: true }));
                      setView('predict');
                    }}
                    title="Predict reaction products & LC-MS masses for this well"
                  >
                    ⚗ Predict Products
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: '22px', padding: '0 8px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                    onClick={() => {
                      const rowData = run.rows[activeDetailRow];
                      if (rowData) {
                        setTargetWell({
                          wellIndex: rowData.container_id,
                          plateIndex: rowData.plate_number,
                          source: 'combinations',
                        });
                      }
                      setVisited((v) => ({ ...v, tlc: true }));
                      setView('tlc');
                    }}
                    title="Switch to TLC Map view and inspect this well's TLC lane"
                  >
                    🔬 View in TLC
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: '22px', padding: '0 8px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                    onClick={() => {
                      const rowData = run.rows[activeDetailRow];
                      if (rowData) {
                        addWellToCompare({
                          plateIndex: rowData.plate_number,
                          wellIndex: rowData.container_id,
                        });
                      }
                    }}
                    title="Add this well to the Compare Studio"
                  >
                    ⇄ + Compare
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    style={{
                      height: '22px',
                      padding: '0 8px',
                      fontSize: '11px',
                      color: run.rows[activeDetailRow].excluded ? 'var(--ok)' : 'var(--bad)',
                    }}
                    onClick={() => toggleExcludedRow(run.rows[activeDetailRow].combo_index)}
                    title={
                      run.rows[activeDetailRow].excluded
                        ? 'Restore this well to the active run'
                        : 'Skip this well so it is not pipetted'
                    }
                  >
                    {run.rows[activeDetailRow].excluded ? 'Restore Well' : 'Skip Well'}
                  </button>
                  {selectedVial === activeDetailRow && (
                    <button
                      type="button"
                      className="btn sm"
                      style={{ height: '22px', padding: '0 8px', fontSize: '11px' }}
                      onClick={() => setSelectedVial(null)}
                    >
                      Deselect
                    </button>
                  )}
                </div>
              </div>
              <div style={{ lineHeight: 1.6, display: 'flex', flexDirection: 'column', gap: '3px' }}>
                {run.rows[activeDetailRow].recipe
                  .filter((rc) => rc.target_concentration > 0)
                  .map((rc, ci) => (
                    <div key={ci} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className="rdot" style={{ background: rcol(ci), height: '18px', minWidth: '24px', fontSize: '10px' }}>
                        {rc.code}
                      </span>
                      <span>
                        <b>{rc.code}</b> ({rc.name || rc.code}): {nf(rc.target_concentration, 3)} mM &larr;{' '}
                        <span className="mono">{nf(rc.transfer_volume, 1)} µL</span> of{' '}
                        <code className="mono">{rc.stock_key}</code>
                        {rc.dilution_level > 0 && ` (${factor ** rc.dilution_level}× hand-diluted)`}
                      </span>
                    </div>
                  ))}
                <div style={{ marginTop: '4px', paddingTop: '4px', borderTop: '1px dashed var(--line)' }}>
                  <b>Solvent ({state.reactionSolvent}):</b>{' '}
                  <span className="mono">{nf(run.rows[activeDetailRow]['vol#solvent'], 1)} µL</span>
                  {run.rows[activeDetailRow]['vol#solvent'] < 0 && (
                    <span style={{ color: 'var(--bad)', fontWeight: 600, marginLeft: '6px' }}>
                      ⚠️ negative solvent
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Stock usage & Attention */}
        <div style={{ minWidth: 0 }}>
          <div className="card" style={{ marginBottom: '20px' }}>
            <h2>Which stock each reagent uses</h2>
            <p className="sub">Share of total volume pipetted. Lighter = more diluted.</p>
            <div className="bars">
              {state.reagents.map((r, i) => {
                const keys = Object.keys(run.stocks).filter(
                  (k) => run.stocks[k].source_reagent === r.code
                );
                const tot =
                  keys.reduce((a, k) => a + run.stocks[k].consumption_uL, 0) || 1;
                return (
                  <div key={r.code + i}>
                    <span className="rdot" style={{ background: rcol(i) }}>
                      {r.code}
                    </span>
                    <div className="b">
                      {keys.map((k) => {
                        const s = run.stocks[k];
                        return (
                          <i
                            key={k}
                            title={`${k}: ${nf(s.consumption_uL, 1)} µL`}
                            style={{
                              width: `${(100 * s.consumption_uL) / tot}%`,
                              background: rcol(i),
                              opacity: 1 - 0.28 * s.dilution_level,
                            }}
                          />
                        );
                      })}
                    </div>
                    <span className="mono">
                      {keys
                        .map((k) =>
                          run.stocks[k].dilution_label === 'Direct'
                            ? 'direct'
                            : run.stocks[k].dilution_label
                        )
                        .join(' · ')}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="card">
            <h2>Needs attention</h2>
            <p className="sub">
              {badN
                ? `${badN} vial${badN === 1 ? ' has' : 's have'} a blocking issue (marked in red).`
                : 'Nothing to fix.'}
            </p>

            {run.issues.length > 0 ? (
              run.issues.map((issue, idx) => (
                <div
                  key={idx}
                  className={`issue ${issue.severity === 'block' ? 'bad' : 'warn'}`}
                >
                  <span>
                    <b>{issue.type}</b>: {issue.message}
                  </span>
                </div>
              ))
            ) : (
              <div className="issue ok">
                <span>All checks pass. Every vial volume is within limits.</span>
              </div>
            )}

            {badN > 0 && (
              <button
                type="button"
                className="btn sm"
                style={{ marginTop: '12px' }}
                onClick={() => {
                  setFilterMode(filterMode === 'bad' ? 'all' : 'bad');
                  setFilterBad((b) => !b);
                  setPage(0);
                }}
              >
                {filterBad || filterMode === 'bad'
                  ? 'Show all conditions'
                  : 'Show only vials with blocking issues'}
              </button>
            )}

            {/* Verified Auto-Fix Suggestions with Diff Modal */}
            {run.blockingIssues > 0 && fixes.length > 0 && (
              <div style={{ marginTop: '14px', borderTop: '1px solid var(--line)', paddingTop: '12px' }}>
                <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--mut)', marginBottom: '8px' }}>
                  Verified Auto-Fix Solutions:
                </div>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', width: '100%' }}>
                  {fixes.map((f, fi) => {
                    const isMulti = (f.changeCount ?? 1) > 1;
                    return (
                      <button
                        key={fi}
                        type="button"
                        className="btn sm"
                        onClick={() => setInspectFixIndex(fi)}
                        title="Inspect solution diff and simulated impact before applying"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          height: 'auto',
                          minHeight: '30px',
                          padding: '6px 10px',
                          lineHeight: 1.35,
                          textAlign: 'left',
                          whiteSpace: 'normal',
                          maxWidth: '100%',
                        }}
                      >
                        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{f.label}</span>
                        {isMulti && (
                          <span
                            className="mono"
                            style={{
                              fontSize: '10.5px',
                              opacity: 0.78,
                              borderLeft: '1px solid currentColor',
                              paddingLeft: '7px',
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                            }}
                          >
                            {f.changeCount} changes
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <FixDiffModal
        fix={inspectFixIndex !== null ? fixes[inspectFixIndex] : null}
        fixIndex={inspectFixIndex}
        currentState={state}
        currentRun={run}
        onApply={(idx) => {
          applyFix(idx);
          setInspectFixIndex(null);
        }}
        onClose={() => setInspectFixIndex(null)}
      />
    </div>
  );
};

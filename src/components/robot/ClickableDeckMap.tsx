import React, { useEffect, useMemo, useState } from 'react';
import { Check, Grid3X3, Move } from 'lucide-react';
import type { RobotDeckPlateInfo } from '../../engine/predictor/backendClient';
import { defaultDeckLayoutForHood } from '../../engine/robotDeckLayout';
import type { RunResult } from '../../types';

interface ClickableDeckMapProps {
  run: RunResult | null;
  deckLayout?: RobotDeckPlateInfo[];
  measuredSurfaceZ?: Record<string, number>;
  selectedPlate: number;
  selectedSlot: number;
  cmdBusy: boolean;
  onSelectSlot: (plateId: number, slotId: number, moveImmediately: boolean) => void;
  onMoveSelected: () => void;
}

interface SlotMeta {
  shortName: string;
  fullName: string;
  savedZ: number | null;
  isSolvent?: boolean;
}

const WELL_ROW_LETTERS = 'ABCDEFGHIJKLMNOP';

export const ClickableDeckMap: React.FC<ClickableDeckMapProps> = ({
  run,
  deckLayout,
  measuredSurfaceZ,
  selectedPlate,
  selectedSlot,
  cmdBusy,
  onSelectSlot,
  onMoveSelected,
}) => {
  const layout = useMemo(
    () => (deckLayout && deckLayout.length > 0 ? deckLayout : defaultDeckLayoutForHood('right')),
    [deckLayout]
  );
  const vialLikePlates = useMemo(
    () => layout.filter((p) => p.slotCount > 0 && (p.kind === 'vial' || p.kind === 'well')),
    [layout]
  );
  const rackPlates = useMemo(
    () => layout.filter((p) => p.slotCount > 0 && (p.kind === 'bottle' || p.kind === 'tube' || p.kind === 'other')),
    [layout]
  );
  const jarPlates = useMemo(() => layout.filter((p) => p.slotCount > 0 && p.kind === 'jar'), [layout]);

  const [open, setOpen] = useState<boolean>(false);
  const [clickMovesArm, setClickMovesArm] = useState<boolean>(false);
  const [activeVialPlate, setActiveVialPlate] = useState<number>(() => vialLikePlates[0]?.plateId ?? 0);

  useEffect(() => {
    if (vialLikePlates.length > 0 && !vialLikePlates.some((p) => p.plateId === activeVialPlate)) {
      setActiveVialPlate(vialLikePlates[0].plateId);
    }
  }, [vialLikePlates, activeVialPlate]);

  const activeVialInfo =
    vialLikePlates.find((p) => p.plateId === activeVialPlate) || vialLikePlates[0];
  const activeVialCount = activeVialInfo?.slotCount || 54;
  const activeVialCols = activeVialCount === 96 ? 12 : activeVialCount === 24 ? 6 : 9;

  // Map "plate:slot" -> run reagent/solvent metadata
  const slotMap = useMemo(() => {
    const map = new Map<string, SlotMeta>();
    if (!run) return map;
    const saved = measuredSurfaceZ || {};
    if (run.deck) {
      map.set(`${run.deck.solvent_plate}:${run.deck.solvent_container}`, {
        shortName: 'Solvent',
        fullName: `Solvent (${run.reactionSolvent || 'solvent'})`,
        savedZ: typeof saved.solvent === 'number' ? saved.solvent : null,
        isSolvent: true,
      });
    }
    for (const [k, s] of Object.entries(run.stocks || {})) {
      if (s.source_only) continue;
      const name = s.substance || k;
      map.set(`${s.breadboard_plate_id}:${s.container_id}`, {
        shortName: name.length > 7 ? `${name.slice(0, 6)}…` : name,
        fullName: `${name} (${s.solvent || ''}, ${s.prep_volume_ml.toFixed(1)} mL)`,
        savedZ: typeof saved[k] === 'number' ? saved[k] : null,
      });
    }
    return map;
  }, [run, measuredSurfaceZ]);

  const handleTap = (plateId: number, slotId: number) => {
    onSelectSlot(plateId, slotId, clickMovesArm);
  };

  return (
    <div
      style={{
        marginTop: '14px',
        borderRadius: '8px',
        border: '1px solid var(--line)',
        background: 'var(--soft)',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          padding: '10px 14px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '10px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <Grid3X3 size={15} style={{ color: 'var(--acc)' }} />
          <strong style={{ fontSize: '13px' }}>Clickable Deck Map</strong>
          <span style={{ fontSize: '12px', color: 'var(--mut)' }}>
            Tap any bottle, jar, or vial instead of typing plate &amp; slot numbers
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {open && (
            <>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '11.5px',
                  color: clickMovesArm ? 'var(--warn)' : 'var(--fg2)',
                  fontWeight: clickMovesArm ? 700 : 500,
                  cursor: 'pointer',
                }}
                title="When checked, clicking any slot moves the robot arm immediately"
              >
                <input
                  type="checkbox"
                  checked={clickMovesArm}
                  onChange={(e) => setClickMovesArm(e.target.checked)}
                />
                Click moves arm immediately
              </label>
              <button
                type="button"
                className="btn sm pri"
                disabled={cmdBusy}
                onClick={onMoveSelected}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                <Move size={12} />
                <span>
                  Move to P{selectedPlate}:{selectedSlot}
                </span>
              </button>
            </>
          )}
          <button
            type="button"
            className="btn sm"
            onClick={() => setOpen((v) => !v)}
          >
            {open ? 'Hide Map' : 'Open Deck Map'}
          </button>
        </div>
      </div>

      {open && (
        <div
          style={{
            padding: '14px',
            borderTop: '1px solid var(--line)',
            background: 'var(--panel)',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
            gap: '14px',
          }}
        >
          {/* Left: Stock Bottle / Tube Racks + Solvent Jars */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }}>
            <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--fg2)' }}>
              Stock Racks &amp; Solvent Jars
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))',
                gap: '8px',
              }}
            >
              {rackPlates.map((plateInfo) => {
                const plateId = plateInfo.plateId;
                const gridCols = plateInfo.slotCount >= 16 ? 5 : 4;
                return (
                <div
                  key={plateId}
                  style={{
                    padding: '8px',
                    borderRadius: '7px',
                    border: '1px solid var(--line)',
                    background: 'var(--soft)',
                  }}
                >
                  <div
                    className="mono"
                    style={{ fontSize: '11px', fontWeight: 700, color: 'var(--mut)', marginBottom: '6px' }}
                  >
                    {plateInfo.label}
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))`,
                      gap: '5px',
                    }}
                  >
                    {Array.from({ length: plateInfo.slotCount }, (_, slot) => {
                      const meta = slotMap.get(`${plateId}:${slot}`);
                      const isSel = selectedPlate === plateId && selectedSlot === slot;
                      const isMeasured = meta?.savedZ != null;
                      return (
                        <button
                          key={slot}
                          type="button"
                          disabled={cmdBusy && clickMovesArm}
                          onClick={() => handleTap(plateId, slot)}
                          title={
                            meta
                              ? `plate${plateId} pos ${slot}: ${meta.fullName}${
                                  meta.savedZ != null ? ` · Measured Z=${meta.savedZ}` : ''
                                }`
                              : `plate${plateId} pos ${slot} (empty)`
                          }
                          style={{
                            padding: '5px 2px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            textAlign: 'center',
                            minHeight: '42px',
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '1px',
                            border: isSel
                              ? '2px solid var(--acc)'
                              : isMeasured
                              ? '1.5px solid var(--ok)'
                              : meta
                              ? '1px solid color-mix(in srgb, var(--acc) 45%, var(--line))'
                              : '1px solid var(--line)',
                            background: isSel
                              ? 'color-mix(in srgb, var(--acc) 15%, var(--panel))'
                              : isMeasured
                              ? 'color-mix(in srgb, var(--ok) 12%, var(--panel))'
                              : meta
                              ? 'var(--panel)'
                              : 'transparent',
                            color: 'var(--fg)',
                          }}
                        >
                          <span className="mono" style={{ fontSize: '10.5px', fontWeight: 700 }}>
                            {slot}
                            {isMeasured ? (
                              <Check size={9} style={{ color: 'var(--ok)', marginLeft: '2px', verticalAlign: 'middle' }} />
                            ) : null}
                          </span>
                          <span
                            style={{
                              fontSize: '9.5px',
                              color: meta ? 'var(--fg2)' : 'var(--mut)',
                              maxWidth: '100%',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {meta ? meta.shortName : '—'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                );
              })}
            </div>

            {/* Solvent Jars */}
            {jarPlates.length > 0 && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 135px), 1fr))',
                gap: '8px',
              }}
            >
              {jarPlates.map((plateInfo) => {
                const plateId = plateInfo.plateId;
                return (
                <div
                  key={plateId}
                  style={{
                    padding: '8px',
                    borderRadius: '7px',
                    border: '1px solid var(--line)',
                    background: 'var(--soft)',
                  }}
                >
                  <div
                    className="mono"
                    style={{ fontSize: '11px', fontWeight: 700, color: 'var(--mut)', marginBottom: '6px' }}
                  >
                    {plateInfo.label}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(4, Math.max(1, plateInfo.slotCount))}, 1fr)`, gap: '6px' }}>
                    {Array.from({ length: plateInfo.slotCount }, (_, slot) => {
                      const meta = slotMap.get(`${plateId}:${slot}`);
                      const isSel = selectedPlate === plateId && selectedSlot === slot;
                      const isMeasured = meta?.savedZ != null;
                      return (
                        <button
                          key={slot}
                          type="button"
                          disabled={cmdBusy && clickMovesArm}
                          onClick={() => handleTap(plateId, slot)}
                          title={
                            meta
                              ? `plate${plateId} pos ${slot}: ${meta.fullName}${
                                  meta.savedZ != null ? ` · Measured Z=${meta.savedZ}` : ''
                                }`
                              : `plate${plateId} jar ${slot}`
                          }
                          style={{
                            padding: '6px 4px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            textAlign: 'center',
                            border: isSel
                              ? '2px solid var(--acc)'
                              : isMeasured
                              ? '1.5px solid var(--ok)'
                              : meta
                              ? '1px solid color-mix(in srgb, var(--acc) 45%, var(--line))'
                              : '1px solid var(--line)',
                            background: isSel
                              ? 'color-mix(in srgb, var(--acc) 15%, var(--panel))'
                              : isMeasured
                              ? 'color-mix(in srgb, var(--ok) 12%, var(--panel))'
                              : meta
                              ? 'var(--panel)'
                              : 'transparent',
                            color: 'var(--fg)',
                            fontSize: '11px',
                          }}
                        >
                          <div className="mono" style={{ fontWeight: 700 }}>
                            Jar {slot}
                            {isMeasured ? (
                              <Check size={10} style={{ color: 'var(--ok)', marginLeft: '3px', verticalAlign: 'middle' }} />
                            ) : null}
                          </div>
                          <div style={{ fontSize: '10px', color: meta ? 'var(--fg2)' : 'var(--mut)' }}>
                            {meta ? meta.shortName : 'Empty'}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
                );
              })}
            </div>
            )}
          </div>

          {/* Right: Reaction Vial / Well Plate Picker */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--fg2)' }}>
                {activeVialInfo
                  ? `Reaction ${activeVialInfo.kindLabel} (0–${activeVialInfo.maxSlot})`
                  : 'Reaction Vials (0–53)'}
              </span>
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                {vialLikePlates.map((p) => (
                  <button
                    key={p.plateId}
                    type="button"
                    className={activeVialPlate === p.plateId ? 'btn sm pri' : 'btn sm'}
                    onClick={() => setActiveVialPlate(p.plateId)}
                    style={{ fontSize: '11px', padding: '2px 8px' }}
                  >
                    plate{p.plateId}
                  </button>
                ))}
              </div>
            </div>

            <div
              style={{
                padding: '8px',
                borderRadius: '7px',
                border: '1px solid var(--line)',
                background: 'var(--soft)',
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: `repeat(${activeVialCols}, minmax(0, 1fr))`,
                  gap: '4px',
                }}
              >
                {Array.from({ length: activeVialCount }, (_, idx) => {
                  const row = Math.floor(idx / activeVialCols);
                  const col = (idx % activeVialCols) + 1;
                  const well = `${WELL_ROW_LETTERS[row] || `R${row + 1}`}${col}`;
                  const isSel = selectedPlate === activeVialPlate && selectedSlot === idx;
                  return (
                    <button
                      key={idx}
                      type="button"
                      disabled={cmdBusy && clickMovesArm}
                      onClick={() => handleTap(activeVialPlate, idx)}
                      title={`plate${activeVialPlate}, slot ${idx} (${well})`}
                      className="mono robot-vial-cell"
                      style={{
                        height: activeVialCount > 60 ? '24px' : '28px',
                        padding: 0,
                        borderRadius: '5px',
                        fontSize: activeVialCount > 60 ? '9px' : '10px',
                        cursor: 'pointer',
                        touchAction: 'manipulation',
                        border: isSel ? '2px solid var(--acc)' : '1px solid var(--line)',
                        background: isSel
                          ? 'color-mix(in srgb, var(--acc) 18%, var(--panel))'
                          : 'var(--panel)',
                        color: isSel ? 'var(--acc)' : 'var(--fg)',
                        fontWeight: isSel ? 700 : 500,
                      }}
                    >
                      {well}
                    </button>
                  );
                })}
              </div>
              <div style={{ fontSize: '11px', color: 'var(--mut)', marginTop: '6px' }}>
                Selected:{' '}
                <strong className="mono" style={{ color: 'var(--fg)' }}>
                  plate{selectedPlate}, pos {selectedSlot}
                </strong>{' '}
                · Green border = Z height measured &amp; saved
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
